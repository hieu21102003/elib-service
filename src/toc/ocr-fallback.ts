import os from 'node:os';
import path from 'node:path';
import { markRepeatedHeadersFooters } from './headers-footers.js';
import { buildPageLines } from './line-builder.js';
import {
  createCliOcrSession,
  OcrExecutionError,
  OcrNotAvailableError,
  OcrTimeoutError,
  type OcrPageRunner,
} from './ocr-engine.js';
import type { LoadedPdfData } from './pdf-loader.js';
import {
  detectPrintedTocPages,
  extractPrintedToc,
  parsePrintedTocLines,
  resolveDynamicOffsets,
  selectRepresentativeAnchors,
  type ParsedTocEntry,
} from './sources/printed-toc.js';
import { assessPageTextQuality } from './text-quality.js';
import type { PageProfile, PrintedTocResult, TextRun } from './types.js';

export interface OcrFallbackOptions {
  enabled: boolean;
  pdfToPpmPath?: string;
  tesseractPath?: string;
  lang?: string;
  dpi?: number;
  frontScanPages?: number;
  maxBodyPages?: number;
  pageTimeoutMs?: number;
  deadlineMs?: number;
  runner?: OcrPageRunner;
  createTempPath?: () => Promise<string>;
  discardTemp?: (tempPath: string) => Promise<void>;
}

export interface OcrFallbackResult {
  ocrAttempted: boolean;
  ocrUnavailable: boolean;
  ocrTargetedPrintedToc: boolean;
  ocrPagesProcessed: number;
  ocrMs: number;
  tocPages: number[];
  printedToc: PrintedTocResult;
  stopReason?: string;
}

const DEFAULT_FRONT_SCAN_PAGES = 10;
const DEFAULT_MAX_BODY_PAGES = 60;
const DEFAULT_PAGE_TIMEOUT_MS = 15_000;
const DEADLINE_BUFFER_MS = 4_000;
const MAX_CANDIDATE_OFFSETS = 4;
const MAX_ANCHOR_OCR_PAGES = 16;
const STANDALONE_EDGE_ARABIC_RE = /^\s*[-–—[\]()]*\s*(\d{1,4})\s*[-–—[\]()]*\s*$/;

function emptyPrintedTocResult(failureReason: string): PrintedTocResult {
  return {
    tocPages: [],
    rawEntriesCount: 0,
    pagelessEntriesCount: 0,
    hasPageNumbers: false,
    nodes: [],
    offset: {
      primaryOffset: null,
      confidence: 0,
      anchorsTested: 0,
      anchorsMatched: 0,
      anchorsConsistent: 0,
      piecewiseOffsets: [],
      romanOffset: null,
      romanConfidence: 0,
      samples: [],
    },
    suspiciousNodes: [],
    isUsable: false,
    failureReason,
  };
}

function applyOcrRunsToPage(page: PageProfile, runs: TextRun[]): void {
  const { lines, isMultiColumn } = buildPageLines({
    pageNumber: page.pageNumber,
    pageWidth: page.width,
    pageHeight: page.height,
    runs,
  });
  const assembledPageText = lines.map((l) => l.text).join('\n');
  const nonSpaceCharCount = assembledPageText.replace(/\s+/g, '').length;
  const qualityAssessment = assessPageTextQuality(assembledPageText, page.hasImageOps);

  page.lines = lines;
  page.isMultiColumn = isMultiColumn;
  page.charCount = assembledPageText.length;
  page.nonSpaceCharCount = nonSpaceCharCount;
  page.quality = qualityAssessment.quality;
  page.qualityScore = qualityAssessment.score;
  page.needsOcr = qualityAssessment.needsOcr;
  page.reasons = qualityAssessment.reasons;
}

function refreshHeadersFooters(pages: PageProfile[]): void {
  for (const page of pages) {
    for (const line of page.lines) {
      line.isHeaderFooter = false;
      line.isLicenseOrWatermark = false;
    }
  }
  markRepeatedHeadersFooters(pages);
}

function pickEvenlySpaced<T>(items: T[], count: number): T[] {
  if (items.length <= count) return [...items];
  const picked: T[] = [];
  const seen = new Set<number>();
  const step = (items.length - 1) / Math.max(1, count - 1);
  for (let i = 0; i < count; i++) {
    const idx = Math.round(i * step);
    if (!seen.has(idx)) {
      seen.add(idx);
      picked.push(items[idx]);
    }
  }
  return picked;
}

function inferOffsetsFromEdgePageNumbers(pages: PageProfile[]): number[] {
  const counts = new Map<number, number>();
  for (const page of pages) {
    if (page.quality !== 'good') continue;
    const h = page.height > 0 ? page.height : 842;
    for (const line of page.lines) {
      const inEdgeBand = line.y >= h * 0.85 || line.y <= h * 0.15;
      if (!inEdgeBand) continue;
      const m = STANDALONE_EDGE_ARABIC_RE.exec(line.text);
      if (!m) continue;
      const printed = Number.parseInt(m[1], 10);
      if (!Number.isFinite(printed) || printed < 1 || printed > pages.length + 10) continue;
      const off = page.pageNumber - printed;
      if (off < -10 || off > 40) continue;
      counts.set(off, (counts.get(off) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return Math.abs(a[0]) - Math.abs(b[0]);
    })
    .map(([off]) => off);
}

function buildCandidateOffsets(
  entries: ParsedTocEntry[],
  pages: PageProfile[],
  tocPages: number[],
  targetAnchors: ParsedTocEntry[]
): number[] {
  const totalPages = pages.length;
  const tocPageSet = new Set(tocPages);
  const arabicEntries = entries.filter((e) => e.pageKind === 'arabic');
  const maxPrinted =
    arabicEntries.length > 0 ? Math.max(...arabicEntries.map((e) => e.printedNumeric)) : 0;
  const maxTocPage = tocPages.length > 0 ? Math.max(...tocPages) : 0;
  const tocInFront = maxTocPage > 0 && maxTocPage <= Math.ceil(totalPages * 0.5);

  const initialOffset = resolveDynamicOffsets(entries, pages, tocPages, {
    onlyCountGoodTargetPages: true,
  });
  const edgeOffsets = inferOffsetsFromEdgePageNumbers(pages);
  const commonOffsets = [0, 1, 2, 3, -1, 4, 5, 6];

  const orderedRaw: number[] = [];
  if (initialOffset.primaryOffset !== null) {
    orderedRaw.push(initialOffset.primaryOffset);
  }
  orderedRaw.push(...edgeOffsets, ...commonOffsets);

  const deduped: number[] = [];
  const seen = new Set<number>();
  for (const off of orderedRaw) {
    if (seen.has(off)) continue;
    seen.add(off);

    // Lọc offset phi vật lý: không có neo nào trỏ vào phạm vi trang hợp lệ hoặc vượt quá tổng số trang vô lý
    if (tocInFront && maxPrinted > 0 && maxPrinted + off > totalPages + 3) {
      continue;
    }
    const validTargets = targetAnchors.filter((a) => {
      const p = a.printedNumeric + off;
      return p >= 1 && p <= totalPages && !tocPageSet.has(p);
    });
    if (targetAnchors.length > 0 && validTargets.length === 0) {
      continue;
    }
    deduped.push(off);
  }
  return deduped;
}

/**
 * Thực thi OCR cục bộ theo 3 pha (Quét đầu/cuối -> Targeted Anchor -> Toàn văn khi cần)
 * trên tài liệu đã được `loadPdfDocument` đọc sẵn.
 */
export async function runTocOcrFallback(
  loaded: LoadedPdfData,
  opts: OcrFallbackOptions
): Promise<OcrFallbackResult> {
  const t0 = performance.now();
  const totalPages = loaded.totalPages;
  const frontScanPages = Math.min(
    totalPages,
    Math.max(1, opts.frontScanPages ?? DEFAULT_FRONT_SCAN_PAGES)
  );
  const maxBodyPages = Math.max(1, opts.maxBodyPages ?? DEFAULT_MAX_BODY_PAGES);
  const pageTimeoutMs = Math.max(1000, opts.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS);

  let tempParentDir: string | undefined;
  let session: ReturnType<typeof createCliOcrSession> | null = null;
  let runner: OcrPageRunner;

  if (opts.runner) {
    runner = opts.runner;
  } else {
    if (opts.createTempPath && opts.discardTemp) {
      const probeTemp = await opts.createTempPath().catch(() => null);
      if (probeTemp) {
        tempParentDir = path.dirname(probeTemp);
        await opts.discardTemp(probeTemp).catch(() => undefined);
      }
    }
    session = createCliOcrSession({
      pdfToPpmPath: opts.pdfToPpmPath,
      tesseractPath: opts.tesseractPath,
      lang: opts.lang,
      dpi: opts.dpi,
      tempParentDir: tempParentDir ?? os.tmpdir(),
    });
    runner = session.runPage;
  }

  let ocrUnavailable = false;
  let ocrPagesProcessed = 0;
  let stopped = false;
  let stopReason: string | undefined;
  const ocrAttemptedPages = new Set<number>();

  const ocrSinglePage = async (pageNum: number): Promise<'ok' | 'skipped' | 'stopped' | 'unavailable'> => {
    const page = loaded.pages[pageNum - 1];
    if (!page || ocrAttemptedPages.has(pageNum) || page.quality === 'good') {
      return 'skipped';
    }
    if (opts.deadlineMs !== undefined) {
      const remaining = opts.deadlineMs - Date.now();
      if (remaining < DEADLINE_BUFFER_MS) {
        stopped = true;
        stopReason = 'deadline_approaching';
        return 'stopped';
      }
    }
    const effectiveTimeout =
      opts.deadlineMs !== undefined
        ? Math.max(1000, Math.min(pageTimeoutMs, opts.deadlineMs - Date.now() - 1000))
        : pageTimeoutMs;

    ocrAttemptedPages.add(pageNum);
    try {
      const res = await runner(
        loaded.workingFilePath,
        pageNum,
        page.width,
        page.height,
        effectiveTimeout
      );
      applyOcrRunsToPage(page, res.runs);
      ocrPagesProcessed++;
      return 'ok';
    } catch (err) {
      if (err instanceof OcrNotAvailableError) {
        ocrUnavailable = true;
        stopReason = err.message;
        return 'unavailable';
      }
      if (err instanceof OcrTimeoutError || err instanceof OcrExecutionError) {
        return 'skipped';
      }
      throw err;
    }
  };

  try {
    let tocPages: number[] = [];

    // Pha 1: Quét nhanh các trang đầu (dừng sớm ngay sau khi hết khối Mục lục)
    for (let pn = 1; pn <= frontScanPages; pn++) {
      const status = await ocrSinglePage(pn);
      if (status === 'unavailable' || status === 'stopped') break;
      if (status === 'ok' || loaded.pages[pn - 1]?.quality === 'good') {
        refreshHeadersFooters(loaded.pages);
        tocPages = detectPrintedTocPages(loaded.pages);
        if (tocPages.length > 0 && Math.max(...tocPages) < pn) {
          break;
        }
      }
    }

    // Kiểm tra thêm tối đa 4 trang cuối nếu đầu sách chưa có Mục lục
    if (!ocrUnavailable && !stopped && tocPages.length === 0 && totalPages > frontScanPages) {
      const backStart = Math.max(frontScanPages + 1, totalPages - 3);
      for (let pn = backStart; pn <= totalPages; pn++) {
        const status = await ocrSinglePage(pn);
        if (status === 'unavailable' || status === 'stopped') break;
        if (status === 'ok' || loaded.pages[pn - 1]?.quality === 'good') {
          refreshHeadersFooters(loaded.pages);
          tocPages = detectPrintedTocPages(loaded.pages);
          if (tocPages.length > 0 && Math.max(...tocPages) < pn) {
            break;
          }
        }
      }
    }

    let printedToc: PrintedTocResult = emptyPrintedTocResult('no_printed_toc_pages');

    // Pha 2: Targeted Anchor OCR khi tìm thấy trang Mục lục in
    if (!ocrUnavailable && !stopped && tocPages.length > 0) {
      const entries = parsePrintedTocLines(loaded.pages, tocPages);
      const arabicEntries = entries.filter((e) => e.pageKind === 'arabic');
      const romanEntries = entries.filter((e) => e.pageKind === 'roman');
      const fullArabicAnchors = selectRepresentativeAnchors(arabicEntries, 18);
      const targetAnchors = pickEvenlySpaced(fullArabicAnchors, 6);
      const romanAnchors = selectRepresentativeAnchors(romanEntries, 2);

      if (entries.length >= 2 && targetAnchors.length > 0) {
        const candidateOffsets = buildCandidateOffsets(
          entries,
          loaded.pages,
          tocPages,
          targetAnchors
        );
        const tocPageSet = new Set(tocPages);
        let anchorOcrCount = 0;

        for (const candOff of candidateOffsets.slice(0, MAX_CANDIDATE_OFFSETS)) {
          if (ocrUnavailable || stopped || anchorOcrCount >= MAX_ANCHOR_OCR_PAGES) break;

          const probeCandidates = targetAnchors.filter((a) => {
            const p = a.printedNumeric + candOff;
            return p >= 1 && p <= totalPages && !tocPageSet.has(p);
          });
          const unOcrdCandidates = probeCandidates.filter((a) => {
            const p = a.printedNumeric + candOff;
            return !ocrAttemptedPages.has(p) && loaded.pages[p - 1]?.quality !== 'good';
          });
          const poolForProbe = unOcrdCandidates.length > 0 ? unOcrdCandidates : probeCandidates;
          const probeAnchors =
            poolForProbe.length <= 2
              ? poolForProbe
              : [poolForProbe[0], poolForProbe[Math.floor(poolForProbe.length / 2)]];

          const newProbePages = new Set<number>();
          for (const pa of probeAnchors) {
            if (anchorOcrCount >= MAX_ANCHOR_OCR_PAGES) break;
            const targetPdf = pa.printedNumeric + candOff;
            const st = await ocrSinglePage(targetPdf);
            if (st === 'ok') {
              anchorOcrCount++;
              newProbePages.add(targetPdf);
            }
            if (st === 'unavailable' || st === 'stopped') break;
          }

          if (ocrUnavailable || stopped) break;

          refreshHeadersFooters(loaded.pages);
          const probeOffset = resolveDynamicOffsets(entries, loaded.pages, tocPages, {
            onlyCountGoodTargetPages: true,
          });

          const matchedNewProbe = probeOffset.samples.some(
            (s) => s.kind === 'arabic' && s.offset === candOff && newProbePages.has(s.matchedPdfPage)
          );
          const confirmedCandidate =
            probeOffset.primaryOffset === candOff &&
            (matchedNewProbe ||
              probeOffset.anchorsConsistent >= 2 ||
              (newProbePages.size === 0 && probeOffset.anchorsMatched >= 1));

          if (confirmedCandidate) {
            const confirmedOffset = probeOffset.primaryOffset!;
            for (const anchor of targetAnchors) {
              if (ocrUnavailable || stopped || anchorOcrCount >= MAX_ANCHOR_OCR_PAGES) break;
              const targetPdf = anchor.printedNumeric + confirmedOffset;
              if (targetPdf < 1 || targetPdf > totalPages || tocPageSet.has(targetPdf)) continue;
              const st = await ocrSinglePage(targetPdf);
              if (st === 'ok') anchorOcrCount++;
              if (st === 'unavailable' || st === 'stopped') break;
            }

            if (!ocrUnavailable && !stopped && romanAnchors.length > 0) {
              const romanBase = Math.max(1, Math.min(...tocPages) + tocPages.length - 1);
              const upperBound = confirmedOffset > 0 ? Math.min(totalPages, confirmedOffset) : totalPages;
              for (const ra of romanAnchors) {
                if (ocrUnavailable || stopped || anchorOcrCount >= MAX_ANCHOR_OCR_PAGES) break;
                const guessedPdf =
                  probeOffset.romanOffset !== null
                    ? ra.printedNumeric + probeOffset.romanOffset
                    : romanBase + ra.printedNumeric;
                if (guessedPdf < 1 || guessedPdf > upperBound || tocPageSet.has(guessedPdf)) continue;
                const st = await ocrSinglePage(guessedPdf);
                if (st === 'ok') anchorOcrCount++;
              }
            }
            break;
          }
        }
      }

      if (!ocrUnavailable) {
        refreshHeadersFooters(loaded.pages);
        printedToc = extractPrintedToc(loaded.pages, tocPages, {
          onlyCountGoodTargetPages: true,
        });
        if (printedToc.isUsable) {
          return {
            ocrAttempted: true,
            ocrUnavailable: false,
            ocrTargetedPrintedToc: true,
            ocrPagesProcessed,
            ocrMs: Math.round(performance.now() - t0),
            tocPages,
            printedToc,
            stopReason,
          };
        }
      }
    }

    // Pha 3: Fallback toàn văn cho PDF scan KHÔNG có Mục lục in tin cậy (chỉ chạy khi <= maxBodyPages)
    if (!ocrUnavailable && !stopped) {
      if (totalPages > maxBodyPages) {
        stopReason = stopReason ?? 'exceeds_max_body_pages';
      } else {
        for (let pn = 1; pn <= totalPages; pn++) {
          const page = loaded.pages[pn - 1];
          if (!page || !page.needsOcr || ocrAttemptedPages.has(pn)) continue;
          const status = await ocrSinglePage(pn);
          if (status === 'unavailable' || status === 'stopped') break;
        }
        if (!ocrUnavailable && ocrPagesProcessed > 0) {
          refreshHeadersFooters(loaded.pages);
          const refreshedTocPages = detectPrintedTocPages(loaded.pages);
          if (refreshedTocPages.length > 0) {
            tocPages = refreshedTocPages;
            printedToc = extractPrintedToc(loaded.pages, tocPages, {
              onlyCountGoodTargetPages: false,
            });
          }
        }
      }
    }

    return {
      ocrAttempted: true,
      ocrUnavailable,
      ocrTargetedPrintedToc: false,
      ocrPagesProcessed,
      ocrMs: Math.round(performance.now() - t0),
      tocPages,
      printedToc,
      stopReason,
    };
  } finally {
    if (session) {
      await session.dispose().catch(() => undefined);
    }
  }
}
