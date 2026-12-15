import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeUnicode } from './normalize.js';
import { cleanPgmDotLeadersBuffer } from './pgm-dot-cleaner.js';
import type { TextRun } from './types.js';

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_DPI = 250;
const MIN_DPI = 150;
const MAX_DPI = 300;
const DEFAULT_LANG = 'vie+eng';

const PURE_DOT_LEADER_RE = /^[.…·•_-]{2,}$/;
const SHORT_ARABIC_PAGE_RE = /^\d{1,4}$/;
const SHORT_ROMAN_PAGE_RE = /^[ivxlcdm]{1,7}$/i;
const SHORT_TOC_LABEL_RE = /^(?:\d+(?:\.\d+)*\.?|[A-Z]\.\d+(?:\.\d+)*\.?)$/;
const VIETNAMESE_CHAR_RE =
  /[àáâãèéêìíòóôõùúýăđĩũơưạ-ỹÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝĂĐĨŨƠƯẠ-Ỹ]/;
const REPEATED_FOUR_LETTERS_RE = /(\p{L})\1{3,}/iu;
const CHAOTIC_ALNUM_NOISE_RE =
  /(?:\d{8,}|[a-zA-Z]{2,}\d{3,}[a-zA-Z]{2,}|(?:[a-zA-Z][.:;<>¿!]){3,})/;
const LSTM_DOT_NOISE_CHAR_RE = /[rsvectxzmi1l.,\-_]/gi;
const GLUED_DOT_LEADER_RE = /^(.+?\p{L}[^.…-]*)(?:\.{3,}|…{2,}|-{4,})(.*)$/u;

export class OcrNotAvailableError extends Error {
  constructor(message = 'Công cụ OCR cục bộ (pdftoppm/tesseract) hoặc gói ngôn ngữ chưa sẵn sàng') {
    super(message);
    this.name = 'OcrNotAvailableError';
  }
}

export class OcrTimeoutError extends Error {
  constructor(message = 'Hết thời gian xử lý OCR trang PDF') {
    super(message);
    this.name = 'OcrTimeoutError';
  }
}

export class OcrExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrExecutionError';
  }
}

export interface OcrPageResult {
  pageNumber: number;
  runs: TextRun[];
  durationMs: number;
}

export interface OcrPageRunOptions {
  dpi?: number;
  cleanDotLeaders?: boolean;
}

export type OcrPageRunner = (
  pdfPath: string,
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  timeoutMs: number,
  runOpts?: OcrPageRunOptions
) => Promise<OcrPageResult>;

export interface CliOcrEngineOptions {
  pdfToPpmPath?: string;
  tesseractPath?: string;
  lang?: string;
  dpi?: number;
  tempParentDir?: string;
}

export interface OcrExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function clampDpi(dpi: number | undefined): number {
  if (dpi === undefined || !Number.isFinite(dpi)) return DEFAULT_DPI;
  return Math.max(MIN_DPI, Math.min(MAX_DPI, Math.round(dpi)));
}

function assertSafeAbsPath(filePath: string, label: string): void {
  if (!filePath || !path.isAbsolute(filePath) || filePath.startsWith('-')) {
    throw new OcrExecutionError(`Đường dẫn ${label} không hợp lệ để truyền cho OCR`);
  }
}

function sanitizeStderr(stderr: string, paths: string[]): string {
  let clean = stderr;
  for (const p of paths) {
    if (p) clean = clean.split(p).join('<file>');
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function appendLimited(
  chunks: Buffer[],
  totalRef: { bytes: number },
  chunk: Buffer,
  maxBytes: number
): void {
  if (totalRef.bytes >= maxBytes) return;
  const remaining = maxBytes - totalRef.bytes;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  totalRef.bytes += slice.length;
}

function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Tách phần tiêu đề (và số trang nếu dính sát) khỏi chuỗi bị Tesseract dính liền với dãy chấm dẫn
 * (vd "trình...................Ossettttztr" -> prefix "trình", "trình........12" -> prefix "trình" + "12").
 */
export function stripGluedDotLeaderNoise(
  rawText: string
): { prefix: string; trailingPage: string | null } | null {
  const norm = normalizeUnicode(rawText);
  if (!norm) return null;
  const m = GLUED_DOT_LEADER_RE.exec(norm);
  if (!m) return null;
  const prefix = m[1].replace(/[.,·•…_\s-]+$/, '').trim();
  if (!prefix) return null;
  const tail = m[2].replace(/^[.,·•…_\s-]+|[.,·•…_\s-]+$/g, '').trim();
  const trailingPage =
    SHORT_ARABIC_PAGE_RE.test(tail) || SHORT_ROMAN_PAGE_RE.test(tail) ? tail : null;
  return { prefix, trailingPage };
}

/**
 * Nhận diện token rác do Tesseract LSTM ảo giác từ dãy chấm dẫn dài hoặc độ tin cậy quá thấp.
 */
export function isOcrHallucinationToken(rawText: string, conf: number): boolean {
  const text = normalizeUnicode(rawText);
  if (!text) return true;

  if (
    PURE_DOT_LEADER_RE.test(text) ||
    SHORT_ARABIC_PAGE_RE.test(text) ||
    SHORT_ROMAN_PAGE_RE.test(text)
  ) {
    return false;
  }

  if (REPEATED_FOUR_LETTERS_RE.test(text)) return true;
  if (CHAOTIC_ALNUM_NOISE_RE.test(text)) return true;
  if (text.length >= 10 && /(?:[0-9]{4,}[a-zA-Z]|[a-zA-Z][0-9]{4,})/.test(text)) {
    return true;
  }

  const hasViet = VIETNAMESE_CHAR_RE.test(text);
  if (text.length >= 7 && !hasViet && Number.isFinite(conf) && conf >= 0 && conf < 65) {
    const noiseChars = text.match(LSTM_DOT_NOISE_CHAR_RE)?.length ?? 0;
    if (noiseChars / text.length >= 0.7) {
      return true;
    }
  }

  if (
    Number.isFinite(conf) &&
    conf >= 0 &&
    conf < 30 &&
    !hasViet &&
    !SHORT_TOC_LABEL_RE.test(text)
  ) {
    return true;
  }

  return false;
}

const OCR_MEASUREMENT_UNIT_START_RE =
  /^(?:MPa|kPa|Pa|kN|Hz|kHz|MHz|GHz|dB|°C|[NVWAKC])(?![\p{L}])/u;

/**
 * Chuẩn hóa các lỗi nhận diện OCR phổ biến trên văn bản tiêu chuẩn TCVN tiếng Việt:
 * - "Phụ Iục" / "Phụ 1ục" / "PHỤ IỤC" -> "Phụ lục" / "PHỤ LỤC"
 * - Dấu phẩy thay dấu chấm ở đầu số hiệu điều khoản ("3,1. Đường viền" -> "3.1. Đường viền",
 *   "A,2 Tính toán" -> "A.2 Tính toán"), trừ đơn vị đo ("3,5 MPa ...", "12,4 kN ...")
 * - Dấu cách lạc trước dấu chấm cuối số hiệu ("8 . Đường viền" -> "8. Đường viền")
 */
export function normalizeOcrLineText(rawText: string): string {
  let text = normalizeUnicode(rawText);
  if (!text) return '';

  text = text
    .replace(/\bPHỤ\s+[Il1]ỤC(?=\s|[.:–—-]|$)/g, 'PHỤ LỤC')
    .replace(/\b(Phụ|phụ|PHỤ)\s+[Il1]ục(?=\s|[.:–—-]|$)/g, '$1 lục')
    .replace(/\b(Phụ|phụ)\s+[Il1]Ục(?=\s|[.:–—-]|$)/g, '$1 lục');

  const decComma = /^(\d+(?:[.,]\d+)+)(\.?)\s+([\p{Lu}].*)$/u.exec(text);
  if (decComma && decComma[1].includes(',') && !OCR_MEASUREMENT_UNIT_START_RE.test(decComma[3])) {
    text = `${decComma[1].replace(/,/g, '.')}${decComma[2]} ${decComma[3]}`;
  } else {
    const annexComma = /^([A-Z]),(\d+(?:[.,]\d+)*)(\.?)\s+([\p{Lu}].*)$/u.exec(text);
    if (annexComma && !OCR_MEASUREMENT_UNIT_START_RE.test(annexComma[4])) {
      text = `${annexComma[1]}.${annexComma[2].replace(/,/g, '.')}${annexComma[3]} ${annexComma[4]}`;
    }
  }

  text = text.replace(/^(\d+(?:\.\d+)*)\s+\.(\s+[\p{Lu}].*)$/u, '$1.$2');
  text = text.replace(/^([A-Z]\.\d+(?:\.\d+)*)\s+\.(\s+[\p{Lu}].*)$/u, '$1.$2');

  return text;
}

/**
 * Chuyển kết quả Tesseract TSV sang danh sách `TextRun` hệ tọa độ PDF (bottom-up points).
 * Gom y theo line của Tesseract để tránh gãy dòng khi trang scan bị nghiêng nhẹ.
 */
export function parseTesseractTsv(
  tsv: string,
  pageWidth: number,
  pageHeight: number,
  dpi = DEFAULT_DPI
): TextRun[] {
  if (!tsv) return [];
  const effectiveDpi = clampDpi(dpi);
  const safePageW = pageWidth > 0 ? pageWidth : 595;
  const safePageH = pageHeight > 0 ? pageHeight : 842;

  let imgW = (safePageW * effectiveDpi) / 72;
  let imgH = (safePageH * effectiveDpi) / 72;

  interface ParsedWord {
    lineKey: string;
    left: number;
    top: number;
    w: number;
    h: number;
    conf: number;
    text: string;
  }

  const words: ParsedWord[] = [];
  const rawLines = tsv.split(/\r?\n/);

  for (const rawLine of rawLines) {
    if (!rawLine) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 12) continue;
    if (cols[0] === 'level') continue;

    const level = Number.parseInt(cols[0], 10);
    const left = Number.parseFloat(cols[6]);
    const top = Number.parseFloat(cols[7]);
    const w = Number.parseFloat(cols[8]);
    const h = Number.parseFloat(cols[9]);

    if (level === 1) {
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        imgW = w;
        imgH = h;
      }
      continue;
    }

    if (level !== 5) continue;

    const rawText = cols.slice(11).join('\t');
    const text = normalizeUnicode(rawText);
    if (!text) continue;

    const conf = Number.parseFloat(cols[10]);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(w) || !Number.isFinite(h)) {
      continue;
    }

    const lineKey = `${cols[2]}:${cols[3]}:${cols[4]}`;
    const glued = stripGluedDotLeaderNoise(text);
    if (glued) {
      const totalLen = Math.max(1, text.length);
      const prefixW = Math.max(1, Math.round(w * (glued.prefix.length / totalLen)));
      if (!isOcrHallucinationToken(glued.prefix, Math.max(conf, 40))) {
        words.push({ lineKey, left, top, w: prefixW, h, conf, text: glued.prefix });
      }
      if (glued.trailingPage) {
        const pageW = Math.max(1, Math.round(w * (glued.trailingPage.length / totalLen)));
        const pageLeft = left + Math.max(0, w - pageW);
        words.push({
          lineKey,
          left: pageLeft,
          top,
          w: pageW,
          h,
          conf,
          text: glued.trailingPage,
        });
      }
      continue;
    }

    if (isOcrHallucinationToken(text, conf)) {
      continue;
    }

    words.push({ lineKey, left, top, w, h, conf, text });
  }

  if (words.length === 0) return [];

  const scaleX = imgW > 0 ? safePageW / imgW : 72 / effectiveDpi;
  const scaleY = imgH > 0 ? safePageH / imgH : 72 / effectiveDpi;

  interface WordRunDraft {
    lineKey: string;
    run: TextRun;
  }

  const drafts: WordRunDraft[] = [];
  const lineGroups = new Map<string, WordRunDraft[]>();

  for (const wd of words) {
    const x = wd.left * scaleX;
    const width = Math.max(0, wd.w * scaleX);
    const xEnd = x + width;
    const height = Math.max(1, wd.h * scaleY);
    const y = safePageH - (wd.top + wd.h) * scaleY;
    const fontSize = Math.max(6, Math.min(36, height * 0.9));

    const draft: WordRunDraft = {
      lineKey: wd.lineKey,
      run: {
        text: wd.text,
        x,
        xEnd,
        y,
        width,
        height,
        fontSize,
        fontName: 'OCR',
        isBold: false,
        isItalic: false,
      },
    };
    drafts.push(draft);
    const grp = lineGroups.get(wd.lineKey);
    if (grp) grp.push(draft);
    else lineGroups.set(wd.lineKey, [draft]);
  }

  // Chuẩn hóa y cho các word cùng dòng Tesseract khi scan nghiêng nhẹ 1-3 độ
  for (const grp of lineGroups.values()) {
    if (grp.length < 2) continue;
    const ys = grp.map((d) => d.run.y);
    const hs = grp.map((d) => d.run.height);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const medH = medianNumber(hs);
    if (medH > 0 && maxY - minY <= 2.5 * medH) {
      const medY = medianNumber(ys);
      for (const d of grp) {
        d.run.y = medY;
      }
    }
  }

  return drafts.map((d) => d.run);
}

/**
 * Chạy tiến trình con (không qua shell) với timeout và giới hạn bộ đệm stdout/stderr.
 */
export async function spawnProcess(
  bin: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<OcrExecResult> {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 1;
  return await new Promise<OcrExecResult>((resolve, reject) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutSize = { bytes: 0 };
    const stderrSize = { bytes: 0 };

    const child = spawn(bin, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env } : {}),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Tiến trình có thể đã thoát ngay trước khi kill.
      }
      reject(new OcrTimeoutError());
    }, effectiveTimeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      appendLimited(stdoutChunks, stdoutSize, chunk, MAX_STDOUT_BYTES);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendLimited(stderrChunks, stderrSize, chunk, MAX_STDERR_BYTES);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new OcrNotAvailableError(`Không tìm thấy binary OCR "${bin}"`));
        return;
      }
      reject(err);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function isMissingLanguageStderr(stderr: string): boolean {
  return /Error opening data file|Failed loading language|could not initialize tesseract/i.test(stderr);
}

/**
 * Tạo phiên OCR dùng chung một thư mục tạm cho suốt quá trình xử lý 1 file PDF;
 * luôn dọn ảnh PNG từng trang ngay sau mỗi lượt và xóa sạch thư mục tạm ở `dispose()`.
 */
export function createCliOcrSession(opts: CliOcrEngineOptions = {}): {
  runPage: OcrPageRunner;
  dispose: () => Promise<void>;
} {
  const pdfToPpmBin = opts.pdfToPpmPath?.trim() || 'pdftoppm';
  const tesseractBin = opts.tesseractPath?.trim() || 'tesseract';
  const lang = opts.lang?.trim() || DEFAULT_LANG;
  const dpi = clampDpi(opts.dpi);
  const tempParent = opts.tempParentDir?.trim() || os.tmpdir();

  let tempDirPromise: Promise<string> | null = null;
  let seq = 0;

  const ensureTempDir = async (): Promise<string> => {
    if (!tempDirPromise) {
      tempDirPromise = mkdtemp(path.join(tempParent, 'elib-toc-ocr-'));
    }
    return await tempDirPromise;
  };

  const runPage: OcrPageRunner = async (
    pdfPath: string,
    pageNumber: number,
    pageWidth: number,
    pageHeight: number,
    timeoutMs: number,
    runOpts?: OcrPageRunOptions
  ): Promise<OcrPageResult> => {
    assertSafeAbsPath(pdfPath, 'pdfPath');
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw new OcrExecutionError(`Số trang OCR không hợp lệ: ${pageNumber}`);
    }

    const effectiveDpi = runOpts?.dpi !== undefined ? clampDpi(runOpts.dpi) : dpi;
    const shouldCleanDots = runOpts?.cleanDotLeaders !== false;

    const t0 = performance.now();
    const dir = await ensureTempDir();
    const outPrefix = path.join(dir, `page-${pageNumber}-${++seq}`);
    const pgmPath = `${outPrefix}.pgm`;

    try {
      const renderTimeout = Math.max(1000, Math.floor(timeoutMs * 0.45));
      const renderRes = await spawnProcess(
        pdfToPpmBin,
        [
          '-gray',
          '-r',
          String(effectiveDpi),
          '-f',
          String(pageNumber),
          '-l',
          String(pageNumber),
          '-singlefile',
          pdfPath,
          outPrefix,
        ],
        renderTimeout
      );

      if (renderRes.exitCode !== 0) {
        const detail = sanitizeStderr(renderRes.stderr, [pdfPath, dir, pgmPath]);
        throw new OcrExecutionError(
          `pdftoppm thất bại ở trang ${pageNumber} (mã ${renderRes.exitCode})${detail ? `: ${detail}` : ''}`
        );
      }

      const st = await stat(pgmPath).catch(() => null);
      if (!st || !st.isFile() || st.size === 0) {
        throw new OcrExecutionError(`pdftoppm không tạo được ảnh PGM cho trang ${pageNumber}`);
      }

      if (shouldCleanDots) {
        const rawPgm = await readFile(pgmPath);
        const cleanedPgm = cleanPgmDotLeadersBuffer(rawPgm, effectiveDpi);
        if (cleanedPgm.erasedChains > 0) {
          await writeFile(pgmPath, cleanedPgm.buffer);
        }
      }

      const elapsedRender = Math.round(performance.now() - t0);
      const remainingTimeout = Math.max(1000, Math.floor(timeoutMs - elapsedRender));
      const tesseractEnv: NodeJS.ProcessEnv = {
        ...process.env,
        OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT ?? '1',
      };
      const ocrRes = await spawnProcess(
        tesseractBin,
        [pgmPath, 'stdout', '-l', lang, '--oem', '1', '--psm', '6', 'tsv'],
        remainingTimeout,
        tesseractEnv
      );

      if (ocrRes.exitCode !== 0) {
        if (isMissingLanguageStderr(ocrRes.stderr)) {
          throw new OcrNotAvailableError(
            `Thiếu gói ngôn ngữ Tesseract "${lang}": ${sanitizeStderr(ocrRes.stderr, [pgmPath, dir])}`
          );
        }
        const detail = sanitizeStderr(ocrRes.stderr, [pdfPath, dir, pgmPath]);
        throw new OcrExecutionError(
          `tesseract thất bại ở trang ${pageNumber} (mã ${ocrRes.exitCode})${detail ? `: ${detail}` : ''}`
        );
      }

      const runs = parseTesseractTsv(ocrRes.stdout, pageWidth, pageHeight, effectiveDpi);
      return {
        pageNumber,
        runs,
        durationMs: Math.round(performance.now() - t0),
      };
    } finally {
      await rm(pgmPath, { force: true }).catch(() => undefined);
    }
  };

  const dispose = async (): Promise<void> => {
    if (!tempDirPromise) return;
    const dir = await tempDirPromise.catch(() => null);
    tempDirPromise = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  return { runPage, dispose };
}
