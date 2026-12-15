import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { afterAll, describe, expect, it } from 'vitest';
import type { QpdfRunner } from '../src/previews/qpdf.js';
import { LocalDiskStorage } from '../src/storage/local-disk.js';
import { combineTocSources } from '../src/toc/combiner.js';
import { extractPdfToc } from '../src/toc/extractor.js';
import { buildPageLines } from '../src/toc/line-builder.js';
import { isGarbledTocTitle } from '../src/toc/normalize.js';
import {
  normalizeOcrLineText,
  OcrNotAvailableError,
  parseTesseractTsv,
  type OcrPageRunOptions,
  type OcrPageRunner,
} from '../src/toc/ocr-engine.js';
import {
  cleanPgmDotLeadersBuffer,
  encodePgmP5,
  parsePgmP5,
} from '../src/toc/pgm-dot-cleaner.js';
import { evaluateOutline } from '../src/toc/sources/outline.js';
import { extractPrintedToc } from '../src/toc/sources/printed-toc.js';
import type { PageProfile, PrintedTocResult, TextRun } from '../src/toc/types.js';
import { TOC_ALGORITHM_VERSION } from '../src/toc/version.js';
import { makeRc4EncryptedPdf } from './helpers/encrypted-pdf.js';

// PNG trắng 1x1 hợp lệ để tạo PDF thuần ảnh có image operator và 0 ký tự text
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elib-toc-ocr-test-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const d of tempDirs) {
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function buildImageOnlyPdf(
  pageCount: number,
  opts: { junkOutlines?: boolean } = {}
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(TINY_PNG_BYTES);
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([595, 842]);
    p.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  }

  if (opts.junkOutlines && pageCount > 0) {
    const ctx = doc.context;
    const pages = doc.getPages();
    const outlineDict = ctx.obj({ Type: 'Outlines', Count: pageCount });
    const outlineRef = ctx.register(outlineDict);
    const itemRefs = pages.map((page, idx) => {
      const label = `9143_2022_${String(idx + 1).padStart(3, '0')}.jpg`;
      const itemDict = ctx.obj({
        Title: PDFString.of(label),
        Parent: outlineRef,
        Dest: [page.ref, PDFName.of('XYZ'), 0, 842, 0],
      });
      return ctx.register(itemDict);
    });
    for (let i = 0; i < itemRefs.length; i++) {
      const item = ctx.lookup(itemRefs[i]) as PDFDict;
      if (i > 0) item.set(PDFName.of('Prev'), itemRefs[i - 1]);
      if (i + 1 < itemRefs.length) item.set(PDFName.of('Next'), itemRefs[i + 1]);
    }
    outlineDict.set(PDFName.of('First'), itemRefs[0]);
    outlineDict.set(PDFName.of('Last'), itemRefs[itemRefs.length - 1]);
    doc.catalog.set(PDFName.of('Outlines'), outlineRef);
  }

  return await doc.save();
}

function makeOcrRun(
  text: string,
  x: number,
  y: number,
  fontSize = 11,
  opts: { width?: number } = {}
): TextRun {
  const width = opts.width ?? Math.max(8, text.length * fontSize * 0.52);
  return {
    text,
    x,
    xEnd: x + width,
    y,
    width,
    height: fontSize,
    fontSize,
    fontName: 'OCR',
    isBold: false,
    isItalic: false,
  };
}

function makeTocLineRuns(title: string, pageToken: string, y: number): TextRun[] {
  return [
    makeOcrRun(title, 70, y, 11),
    makeOcrRun('................................', 310, y, 11, { width: 170 }),
    makeOcrRun(pageToken, 505, y, 11, { width: 18 }),
  ];
}

describe('parseTesseractTsv & OCR fallback cho mục lục PDF scan', () => {
  it('1. parseTesseractTsv: quy đổi tọa độ PDF, NFC tiếng Việt, gom dòng nghiêng, giữ chấm dẫn', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t1653\t2338\t-1\t',
      // Tiêu đề "Mục lục" dạng NFD
      '5\t1\t1\t1\t1\t1\t700\t200\t120\t36\t92\tMu\u0323c',
      '5\t1\t1\t1\t1\t2\t840\t202\t110\t36\t91\tlu\u0323c',
      // Dòng nghiêng nhẹ cùng line 1:2:1 nhưng chênh top từ 340 -> 352; chấm dẫn conf=8 phải được giữ
      '5\t1\t1\t2\t1\t1\t200\t340\t40\t28\t95\t1.',
      '5\t1\t1\t2\t1\t2\t260\t343\t180\t28\t90\tPhạm',
      '5\t1\t1\t2\t1\t3\t460\t346\t80\t28\t90\tvi',
      '5\t1\t1\t2\t1\t4\t600\t349\t500\t22\t8\t............',
      '5\t1\t1\t2\t1\t5\t1450\t352\t30\t28\t93\t3',
      // Rác độ tin cậy thấp không chứa chữ/số/chấm dẫn -> bị loại
      '5\t1\t1\t3\t1\t1\t100\t500\t10\t10\t5\t~',
    ].join('\n');

    const runs = parseTesseractTsv(tsv, 595, 842, 200);
    expect(runs.map((r) => r.text)).toEqual([
      'Mục',
      'lục',
      '1.',
      'Phạm',
      'vi',
      '............',
      '3',
    ]);
    // Các word trên dòng 1:2:1 được chuẩn hóa về cùng y dù trang scan nghiêng
    const line2Runs = runs.slice(2);
    expect(new Set(line2Runs.map((r) => r.y)).size).toBe(1);
    // Word cuối "3" giữ đúng phía phải trang
    expect(line2Runs[line2Runs.length - 1].x).toBeGreaterThan(500);
  });

  it('2. PDF scan 25 trang + bookmark rác .jpg (kiểu TCVN9143_2022): targeted OCR chỉ đọc trang đầu + trang neo', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'tcvn9143-scan.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(25, { junkOutlines: true }));

    const tocEntries = [
      { title: '1. Phạm vi áp dụng', printed: 3, pdf: 4 },
      { title: '2. Tài liệu viện dẫn', printed: 5, pdf: 6 },
      { title: '3. Quy định chung', printed: 8, pdf: 9 },
      { title: '4. Phân loại nền đất', printed: 11, pdf: 12 },
      { title: '5. Tính toán thấm', printed: 14, pdf: 15 },
      { title: '6. Bố trí tường cừ', printed: 17, pdf: 18 },
      { title: '7. Kiểm tra ổn định', printed: 20, pdf: 21 },
      { title: '8. Phụ lục A Tham khảo', printed: 23, pdf: 24 },
    ];

    const pageRuns = new Map<number, TextRun[]>();
    pageRuns.set(1, [
      makeOcrRun('TIÊU CHUẨN QUỐC GIA', 180, 680, 14),
      makeOcrRun('TCVN 9143:2022', 210, 640, 16),
      makeOcrRun('Công trình thủy lợi – Tính toán thấm dưới đáy và vai công trình', 90, 560, 12),
    ]);
    pageRuns.set(2, [
      makeOcrRun('Mục lục', 70, 740, 14),
      ...tocEntries.flatMap((e, idx) => makeTocLineRuns(e.title, String(e.printed), 690 - idx * 24)),
      makeOcrRun('1', 510, 42, 10),
    ]);
    pageRuns.set(3, [
      makeOcrRun('Lời nói đầu', 230, 720, 13),
      makeOcrRun('TCVN 9143:2022 thay thế tiêu chuẩn cũ về tính toán thấm.', 70, 660, 11),
      makeOcrRun('2', 510, 42, 10),
    ]);
    for (const e of tocEntries) {
      pageRuns.set(e.pdf, [
        makeOcrRun(e.title, 70, 730, 12),
        makeOcrRun('Nội dung quy định kỹ thuật cho hạng mục này được trình bày chi tiết.', 70, 690, 11),
        makeOcrRun(String(e.printed), 510, 42, 10),
      ]);
    }

    const ocrCalledPages: number[] = [];
    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => {
      ocrCalledPages.push(pageNumber);
      return {
        pageNumber,
        runs: pageRuns.get(pageNumber) ?? [
          makeOcrRun('Đoạn văn bản kỹ thuật thông thường không chứa tiêu đề mục.', 70, 650, 11),
        ],
        durationMs: 5,
      };
    };

    // Không bật OCR -> phải trả needs_ocr
    const withoutOcr = await extractPdfToc(pdfPath);
    expect(withoutOcr.status).toBe('needs_ocr');
    expect(withoutOcr.nodes).toEqual([]);

    // Bật OCR fallback -> trả ok + printed_toc + flag ocr_fallback, không OCR toàn bộ 25 trang
    const res = await extractPdfToc(pdfPath, {
      ocr: {
        enabled: true,
        frontScanPages: 10,
        maxBodyPages: 60,
        runner,
      },
    });

    expect(res.algorithmVersion).toBe(TOC_ALGORITHM_VERSION);
    expect(res.status).toBe('ok');
    expect(res.strategy).toBe('printed_toc');
    expect(res.flags).toContain('ocr_fallback');
    expect(res.offset?.primaryOffset).toBe(1);
    expect(res.nodes.length).toBe(tocEntries.length);
    expect(res.nodes[0]).toMatchObject({ title: '1. Phạm vi áp dụng', page_pdf: 4 });
    expect(res.nodes[tocEntries.length - 1]).toMatchObject({
      title: '8. Phụ lục A Tham khảo',
      page_pdf: 24,
    });
    expect(res.stats.ocrPagesProcessed).toBeLessThan(12);
    expect(ocrCalledPages.length).toBeLessThan(12);
    // Dừng sớm ở đầu sách: chỉ quét 1, 2, 3 ở Pha 1 chứ không quét tới trang 10
    expect(ocrCalledPages.slice(0, 3)).toEqual([1, 2, 3]);
  });

  it('3. PDF scan có Mục lục in nhưng offset không xác minh được: không trả ok giả', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'unverified-offset.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(20));

    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => {
      if (pageNumber === 2) {
        return {
          pageNumber,
          runs: [
            makeOcrRun('Mục lục', 70, 740, 14),
            ...makeTocLineRuns('1. Giới thiệu chung', '3', 680),
            ...makeTocLineRuns('2. Yêu cầu kỹ thuật', '8', 650),
            ...makeTocLineRuns('3. Nghiệm thu công trình', '15', 620),
          ],
          durationMs: 5,
        };
      }
      return {
        pageNumber,
        runs: [
          makeOcrRun('Đoạn văn bản hoàn toàn không khớp bất kỳ tiêu đề nào trong mục lục.', 70, 680, 11),
        ],
        durationMs: 5,
      };
    };

    const res = await extractPdfToc(pdfPath, {
      ocr: {
        enabled: true,
        frontScanPages: 5,
        maxBodyPages: 10, // ép không chạy full-body Pha 3 để kiểm tra unverified printed TOC
        runner,
      },
    });

    expect(res.status).not.toBe('ok');
    expect(['needs_ocr', 'partial', 'failed']).toContain(res.status);
    expect(res.nodes).toEqual([]);
  });

  it('4. PDF scan không có Mục lục in (<= maxBodyPages): rơi vào Pha 3 body_headings', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'scan-body-only.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(8));

    const bodyPages = new Map<number, TextRun[]>([
      [1, [makeOcrRun('TIÊU CHUẨN KỸ THUẬT', 180, 720, 15)]],
      [2, [makeOcrRun('1 Phạm vi áp dụng', 70, 720, 13), makeOcrRun('Tiêu chuẩn này áp dụng cho thiết kế.', 70, 680, 11)]],
      [4, [makeOcrRun('2 Tài liệu viện dẫn', 70, 720, 13), makeOcrRun('Các tài liệu viện dẫn cần thiết.', 70, 680, 11)]],
      [6, [makeOcrRun('3 Thuật ngữ và định nghĩa', 70, 720, 13), makeOcrRun('Áp dụng các định nghĩa sau đây.', 70, 680, 11)]],
      [8, [makeOcrRun('4 Yêu cầu kỹ thuật', 70, 720, 13), makeOcrRun('Kết cấu công trình phải bền vững.', 70, 680, 11)]],
    ]);

    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => ({
      pageNumber,
      runs: bodyPages.get(pageNumber) ?? [
        makeOcrRun('Đoạn mô tả tiếp theo của phần thuyết minh kỹ thuật.', 70, 680, 11),
      ],
      durationMs: 4,
    });

    const res = await extractPdfToc(pdfPath, {
      ocr: { enabled: true, frontScanPages: 4, maxBodyPages: 10, runner },
    });

    expect(res.status).toBe('ok');
    expect(res.strategy).toBe('body_headings');
    expect(res.flags).toContain('ocr_fallback');
    expect(res.stats.ocrPagesProcessed).toBe(8);
    expect(res.nodes.map((n) => n.title)).toEqual([
      '1 Phạm vi áp dụng',
      '2 Tài liệu viện dẫn',
      '3 Thuật ngữ và định nghĩa',
      '4 Yêu cầu kỹ thuật',
    ]);
  });

  it('5. PDF scan không có Mục lục in và > maxBodyPages: dừng không OCR toàn văn, trả needs_ocr', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'scan-large-no-toc.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(12));

    const calledPages: number[] = [];
    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => {
      calledPages.push(pageNumber);
      return {
        pageNumber,
        runs: [makeOcrRun('Văn bản kỹ thuật không có trang mục lục in ở đầu hay cuối.', 70, 680, 11)],
        durationMs: 3,
      };
    };

    const res = await extractPdfToc(pdfPath, {
      ocr: { enabled: true, frontScanPages: 4, maxBodyPages: 5, runner },
    });

    expect(res.status).toBe('needs_ocr');
    expect(res.nodes).toEqual([]);
    // Chỉ quét tối đa 4 trang đầu + 4 trang cuối, KHÔNG OCR toàn bộ 12 trang
    expect(calledPages.length).toBeLessThanOrEqual(8);
  });

  it('6. Thiếu binary pdftoppm/tesseract (OcrNotAvailableError): trả needs_ocr + cờ ocr_unavailable, không ném lỗi', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'scan-no-bin.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(5));

    const missingBinRunner: OcrPageRunner = async () => {
      throw new OcrNotAvailableError('Không tìm thấy binary OCR "tesseract"');
    };

    const res = await extractPdfToc(pdfPath, {
      ocr: { enabled: true, runner: missingBinRunner },
    });

    expect(res.status).toBe('needs_ocr');
    expect(res.flags).toContain('ocr_unavailable');
    expect(res.nodes).toEqual([]);
  });

  it('7. PDF scan mã hóa RC4 (user password rỗng): OCR đọc file đã giải mã và dọn sạch file tạm', async () => {
    const dir = await makeTempDir();
    const storageRoot = path.join(dir, 'storage');
    const storage = new LocalDiskStorage(storageRoot);
    const encPath = path.join(dir, 'encrypted-scan.pdf');
    const decSourcePath = path.join(dir, 'decrypted-source.pdf');

    const realScanBytes = await buildImageOnlyPdf(10);
    await writeFile(decSourcePath, realScanBytes);
    await writeFile(encPath, makeRc4EncryptedPdf({ pageCount: 10, userPassword: '' }));

    const qpdfRunner: QpdfRunner = async (_bin, args) => {
      const outPath = args[args.length - 1];
      await writeFile(outPath, await readFile(decSourcePath));
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };

    const observedPaths = new Set<string>();
    const runner: OcrPageRunner = async (workingPath, pageNumber) => {
      observedPaths.add(workingPath);
      if (pageNumber === 2) {
        return {
          pageNumber,
          runs: [
            makeOcrRun('Mục lục', 70, 740, 14),
            ...makeTocLineRuns('1. Phạm vi áp dụng', '3', 680),
            ...makeTocLineRuns('2. Tài liệu viện dẫn', '5', 650),
            ...makeTocLineRuns('3. Yêu cầu kỹ thuật', '7', 620),
          ],
          durationMs: 4,
        };
      }
      if (pageNumber === 4) {
        return {
          pageNumber,
          runs: [
            makeOcrRun('1. Phạm vi áp dụng', 70, 720, 12),
            makeOcrRun('Tiêu chuẩn này áp dụng cho các công trình thủy lợi.', 70, 680, 11),
          ],
          durationMs: 4,
        };
      }
      if (pageNumber === 6) {
        return {
          pageNumber,
          runs: [
            makeOcrRun('2. Tài liệu viện dẫn', 70, 720, 12),
            makeOcrRun('Các tài liệu viện dẫn dưới đây cần thiết cho áp dụng tiêu chuẩn.', 70, 680, 11),
          ],
          durationMs: 4,
        };
      }
      if (pageNumber === 8) {
        return {
          pageNumber,
          runs: [
            makeOcrRun('3. Yêu cầu kỹ thuật', 70, 720, 12),
            makeOcrRun('Kết cấu và nền móng phải đáp ứng yêu cầu ổn định thấm.', 70, 680, 11),
          ],
          durationMs: 4,
        };
      }
      return { pageNumber, runs: [makeOcrRun('Nội dung văn bản tiêu chuẩn.', 70, 700, 11)], durationMs: 4 };
    };

    const res = await extractPdfToc(encPath, {
      qpdfRunner,
      createTempPath: () => storage.createTempPath(),
      discardTemp: (p) => storage.discardTemp(p),
      ocr: { enabled: true, frontScanPages: 5, runner },
    });

    expect(res.status).toBe('ok');
    expect(res.strategy).toBe('printed_toc');
    expect(res.flags).toContain('ocr_fallback');
    expect(res.offset?.primaryOffset).toBe(1);
    expect(observedPaths.size).toBe(1);
    const [usedPath] = [...observedPaths];
    expect(usedPath).not.toBe(path.resolve(encPath));
    expect(usedPath.startsWith(path.join(storageRoot, 'tmp'))).toBe(true);
    expect(await readdir(path.join(storageRoot, 'tmp'))).toEqual([]);
  });

  it('8. parseTesseractTsv lọc sạch ảo giác chấm dẫn thực tế và giữ nguyên chữ + số trang', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t2066\t2922\t-1\t',
      // Dòng 2: dẫn................-. -> tách giữ "dẫn", loại rác chấm dẫn ghép và số hỗn loạn
      '5\t1\t1\t1\t1\t1\t200\t400\t40\t32\t95\t2.',
      '5\t1\t1\t1\t1\t2\t255\t400\t120\t32\t92\tTài',
      '5\t1\t1\t1\t1\t3\t390\t400\t100\t32\t91\tliệu',
      '5\t1\t1\t1\t1\t4\t505\t400\t110\t32\t91\tviện',
      '5\t1\t1\t1\t1\t5\t630\t400\t350\t32\t45\tdẫn................-.',
      '5\t1\t1\t1\t1\t6\t1000\t400\t450\t32\t40\tcsvvvvsirrrrrrtrrrrrrrrrrrrrrr',
      '5\t1\t1\t1\t1\t7\t1480\t400\t300\t32\t25\ts:s:s<<;s¿3:s4i326522524256',
      '5\t1\t1\t1\t1\t8\t1820\t400\t30\t32\t93\t7',
      // Dòng 9 & 10: trình...................Ossettttztr -> giữ "trình", loại Ossettttztr & ssscseeierirrrrr
      '5\t1\t1\t2\t1\t1\t200\t520\t40\t32\t94\t9.',
      '5\t1\t1\t2\t1\t2\t255\t520\t180\t32\t92\tTính',
      '5\t1\t1\t2\t1\t3\t450\t520\t160\t32\t91\ttoán',
      '5\t1\t1\t2\t1\t4\t625\t520\t160\t32\t91\tthấm',
      '5\t1\t1\t2\t1\t5\t800\t520\t600\t32\t38\ttrình...................Ossettttztr',
      '5\t1\t1\t2\t1\t6\t1420\t520\t320\t32\t35\tssscseeierirrrrrrrrrrrerreeece',
      '5\t1\t1\t2\t1\t7\t1820\t520\t45\t32\t92\t11',
    ].join('\n');

    const runs = parseTesseractTsv(tsv, 595, 842, 250);
    const texts = runs.map((r) => r.text);
    expect(texts).toEqual(['2.', 'Tài', 'liệu', 'viện', 'dẫn', '7', '9.', 'Tính', 'toán', 'thấm', 'trình', '11']);
  });

  it('9. extractPrintedToc không gộp nhầm mục 7 vào mục 8 và cắt sạch chấm dẫn lẫn rác ở mục 9', () => {
    const mkGoodProfile = (pageNumber: number, runs: TextRun[]): PageProfile => {
      const { lines, isMultiColumn } = buildPageLines({
        pageNumber,
        pageWidth: 595,
        pageHeight: 842,
        runs,
      });
      const text = lines.map((l) => l.text).join('\n');
      return {
        pageNumber,
        width: 595,
        height: 842,
        charCount: text.length,
        nonSpaceCharCount: text.replace(/\s+/g, '').length,
        quality: 'good',
        qualityScore: 1,
        needsOcr: false,
        reasons: [],
        hasImageOps: true,
        isMultiColumn,
        lines,
      };
    };

    const tocPage = mkGoodProfile(2, [
      makeOcrRun('Mục lục', 70, 760, 14),
      ...makeTocLineRuns('1. Phạm vi áp dụng', '3', 710),
      ...makeTocLineRuns('2. Tài liệu viện dẫn', '7', 685),
      // Mục 7 mất số trang đứng ngay trên mục 8 có số trang -> không được gộp mục 7 vào mục 8
      makeOcrRun('7. Yêu cầu về trường hợp tính toán', 70, 660, 11),
      makeOcrRun('-----', 310, 660, 11),
      makeOcrRun('8. Đường viền và miền thấm dưới đáy công trình', 70, 635, 11),
      makeOcrRun('.............................', 330, 635, 11, { width: 150 }),
      makeOcrRun('8', 505, 635, 11, { width: 18 }),
      // Mục 9 dính chấm dẫn + rác trước số trang
      makeOcrRun('9. Tính toán thấm dưới đáy công trình...................---- sssc', 70, 610, 11, { width: 410 }),
      makeOcrRun('11', 505, 610, 11, { width: 20 }),
    ]);

    const bodyPages = [
      mkGoodProfile(1, [makeOcrRun('TIÊU CHUẨN QUỐC GIA TCVN 9143:2022', 120, 700, 14)]),
      tocPage,
      mkGoodProfile(3, [makeOcrRun('Lời nói đầu', 220, 720, 13), makeOcrRun('Tiêu chuẩn thay thế TCVN 9143:2012.', 70, 670, 11)]),
      mkGoodProfile(4, [makeOcrRun('1. Phạm vi áp dụng', 70, 720, 12), makeOcrRun('Tiêu chuẩn này quy định tính toán thấm.', 70, 680, 11)]),
      mkGoodProfile(8, [makeOcrRun('2. Tài liệu viện dẫn', 70, 720, 12), makeOcrRun('Các tài liệu viện dẫn cần thiết.', 70, 680, 11)]),
      mkGoodProfile(9, [makeOcrRun('8. Đường viền và miền thấm dưới đáy công trình', 70, 720, 12), makeOcrRun('Miền thấm được giới hạn.', 70, 680, 11)]),
      mkGoodProfile(12, [makeOcrRun('9. Tính toán thấm dưới đáy công trình', 70, 720, 12), makeOcrRun('Nội dung tính toán thấm.', 70, 680, 11)]),
    ];
    for (let pn = 5; pn <= 7; pn++) {
      bodyPages.splice(pn - 1, 0, mkGoodProfile(pn, [makeOcrRun('Nội dung quy định kỹ thuật của tiêu chuẩn.', 70, 700, 11)]));
    }
    for (let pn = 10; pn <= 11; pn++) {
      bodyPages.splice(pn - 1, 0, mkGoodProfile(pn, [makeOcrRun('Nội dung quy định kỹ thuật của tiêu chuẩn.', 70, 700, 11)]));
    }

    const printed = extractPrintedToc(bodyPages, [2]);
    expect(printed.isUsable).toBe(true);
    expect(printed.nodes.map((n) => [n.title, n.page_pdf])).toEqual([
      ['1. Phạm vi áp dụng', 4],
      ['2. Tài liệu viện dẫn', 8],
      ['8. Đường viền và miền thấm dưới đáy công trình', 9],
      ['9. Tính toán thấm dưới đáy công trình', 12],
    ]);
  });

  it('10. Chốt bảo vệ OCR: chặn status ok khi tiêu đề dính rác hoặc hổng dãy số mục cấp 1', () => {
    expect(isGarbledTocTitle('2. Tài liệu viện dẫn csvvvvsirrrrrtrrrrr')).toBe(true);
    expect(isGarbledTocTitle('10. Tính toán thấm HỢIT,VÀ cOng trình')).toBe(true);
    expect(isGarbledTocTitle('9. Tính toán thấm dưới đáy công trình')).toBe(false);

    const dummyPages: PageProfile[] = Array.from({ length: 30 }, (_, i) => ({
      pageNumber: i + 1,
      width: 595,
      height: 842,
      charCount: i < 5 ? 100 : 0,
      nonSpaceCharCount: i < 5 ? 80 : 0,
      quality: i < 5 ? 'good' : 'image_only',
      qualityScore: i < 5 ? 1 : 0,
      needsOcr: i >= 5,
      reasons: [],
      hasImageOps: true,
      isMultiColumn: false,
      lines: [],
    }));
    const emptyOutline = evaluateOutline([], dummyPages.length, dummyPages);
    const strongOffset: PrintedTocResult['offset'] = {
      primaryOffset: 1,
      confidence: 0.9,
      anchorsTested: 4,
      anchorsMatched: 4,
      anchorsConsistent: 4,
      piecewiseOffsets: [],
      romanOffset: null,
      romanConfidence: 0,
      samples: [],
    };

    // Case A: 2/5 tiêu đề dính rác -> hạ từ ok về partial + flag ocr_garbled_titles
    const mixedGarbledPrinted: PrintedTocResult = {
      tocPages: [2],
      rawEntriesCount: 5,
      nodes: [
        { title: '1. Phạm vi áp dụng', level: 1, page_pdf: 4, sort: 1, source: 'printed_toc', confidence: 0.9 },
        { title: '2. Tài liệu viện dẫn csvvvvsirrrrr', level: 1, page_pdf: 8, sort: 2, source: 'printed_toc', confidence: 0.9 },
        { title: '3. Thuật ngữ và định nghĩa', level: 1, page_pdf: 9, sort: 3, source: 'printed_toc', confidence: 0.9 },
        { title: '4. Ký hiệu ssscseeierirrrrr', level: 1, page_pdf: 10, sort: 4, source: 'printed_toc', confidence: 0.9 },
        { title: '5. Yêu cầu chung', level: 1, page_pdf: 11, sort: 5, source: 'printed_toc', confidence: 0.9 },
      ],
      offset: strongOffset,
      suspiciousNodes: [],
      isUsable: true,
    };
    const resMixed = combineTocSources({
      pages: dummyPages,
      outlineEval: emptyOutline,
      printedToc: mixedGarbledPrinted,
      bodyHeadings: null,
      ocrFallbackUsed: true,
      ocrTargetedPrintedToc: true,
    });
    expect(resMixed.status).toBe('partial');
    expect(resMixed.flags).toContain('ocr_garbled_titles');

    // Case B: >= 70% tiêu đề rác -> ép về needs_ocr + nodes rỗng
    const mostlyGarbledPrinted: PrintedTocResult = {
      ...mixedGarbledPrinted,
      nodes: [
        { title: '2. Tài liệu csvvvvsirrrrr', level: 1, page_pdf: 8, sort: 1, source: 'printed_toc', confidence: 0.9 },
        { title: '7. Yêu cầu ---- ssscseeierirrrrr', level: 1, page_pdf: 9, sort: 2, source: 'printed_toc', confidence: 0.9 },
        { title: '10. Tính toán Ossettttztr', level: 1, page_pdf: 26, sort: 3, source: 'printed_toc', confidence: 0.9 },
      ],
    };
    const resMostly = combineTocSources({
      pages: dummyPages,
      outlineEval: emptyOutline,
      printedToc: mostlyGarbledPrinted,
      bodyHeadings: null,
      ocrFallbackUsed: true,
      ocrTargetedPrintedToc: true,
    });
    expect(resMostly.status).toBe('needs_ocr');
    expect(resMostly.nodes).toEqual([]);
    expect(resMostly.flags).toContain('ocr_garbled_titles');

    // Case C: tiêu đề sạch nhưng hổng dãy số cấp 1 [2, 7, 9, 10] (4/9 < 60%) -> partial + ocr_incomplete_toc_sequence
    const gappedPrinted: PrintedTocResult = {
      tocPages: [2],
      rawEntriesCount: 4,
      nodes: [
        { title: '2. Tài liệu viện dẫn', level: 1, page_pdf: 8, sort: 1, source: 'printed_toc', confidence: 0.9 },
        { title: '7. Trường hợp tính toán', level: 1, page_pdf: 9, sort: 2, source: 'printed_toc', confidence: 0.9 },
        { title: '9. Tính toán thấm dưới đáy công trình', level: 1, page_pdf: 12, sort: 3, source: 'printed_toc', confidence: 0.9 },
        { title: '10. Đường viền thấm ở vai công trình', level: 1, page_pdf: 26, sort: 4, source: 'printed_toc', confidence: 0.9 },
      ],
      offset: strongOffset,
      suspiciousNodes: [],
      isUsable: true,
    };
    const resGapped = combineTocSources({
      pages: dummyPages,
      outlineEval: emptyOutline,
      printedToc: gappedPrinted,
      bodyHeadings: null,
      ocrFallbackUsed: true,
      ocrTargetedPrintedToc: true,
    });
    expect(resGapped.status).toBe('partial');
    expect(resGapped.flags).toContain('ocr_incomplete_toc_sequence');

    // Case D: đúng case ảnh thực tế mất 1..5, chỉ còn [6, 8] + Phụ lục A, C, D -> partial + ocr_incomplete_toc_sequence
    const missingHeadPrinted: PrintedTocResult = {
      tocPages: [2],
      rawEntriesCount: 5,
      nodes: [
        { title: '6. Yêu cầu đối với tài liệu khảo sát', level: 1, page_pdf: 7, sort: 1, source: 'printed_toc', confidence: 0.9 },
        { title: '8. Đường viền và miền thấm dưới đáy công trình', level: 1, page_pdf: 8, sort: 2, source: 'printed_toc', confidence: 0.9 },
        { title: 'Phụ lục A Tính toán thấm dưới đáy công trình', level: 1, page_pdf: 25, sort: 3, source: 'printed_toc', confidence: 0.9 },
        { title: 'Phụ lục C Tính toán thấm vòng quanh trụ biên', level: 1, page_pdf: 45, sort: 4, source: 'printed_toc', confidence: 0.9 },
        { title: 'Phụ lục D Kiểm tra độ bền thấm chung', level: 1, page_pdf: 47, sort: 5, source: 'printed_toc', confidence: 0.9 },
      ],
      offset: strongOffset,
      suspiciousNodes: [],
      isUsable: true,
    };
    const resMissingHead = combineTocSources({
      pages: dummyPages,
      outlineEval: emptyOutline,
      printedToc: missingHeadPrinted,
      bodyHeadings: null,
      ocrFallbackUsed: true,
      ocrTargetedPrintedToc: true,
    });
    expect(resMissingHead.status).toBe('partial');
    expect(resMissingHead.flags).toContain('ocr_incomplete_toc_sequence');
  });

  it('11. cleanPgmDotLeadersBuffer xóa sạch dãy chấm dẫn (kể cả nghiêng & dính) nhưng bảo vệ 100% chữ, dấu tiếng Việt và số trang', () => {
    const W = 600;
    const H = 180;
    const pixels = new Uint8Array(W * H).fill(255);

    const fillRect = (x0: number, y0: number, rw: number, rh: number, val = 0) => {
      for (let yy = y0; yy < y0 + rh; yy++) {
        for (let xx = x0; xx < x0 + rw; xx++) {
          pixels[yy * W + xx] = val;
        }
      }
    };
    const allWhite = (x0: number, y0: number, rw: number, rh: number): boolean => {
      for (let yy = y0; yy < y0 + rh; yy++) {
        for (let xx = x0; xx < x0 + rw; xx++) {
          if (pixels[yy * W + xx] !== 255) return false;
        }
      }
      return true;
    };

    // Dòng 1 (y ~ 40..66): "1." + chữ có dấu nặng dưới & dấu sắc trên + dãy 12 chấm nghiêng + số "41"
    fillRect(20, 40, 8, 26, 20); // số '1'
    fillRect(32, 62, 4, 4, 20); // dấu chấm đơn sau '1.'
    fillRect(52, 46, 16, 20, 20); // thân chữ 'a'
    fillRect(58, 69, 4, 4, 20); // dấu nặng phía dưới chữ 'a' (cách 3px)
    fillRect(80, 46, 16, 20, 20); // thân chữ 'á'
    fillRect(86, 39, 5, 4, 20); // dấu sắc phía trên chữ 'á' (cách 3px)

    const chain1Dots: Array<{ x: number; y: number }> = [];
    for (let k = 0; k < 12; k++) {
      const dx = 130 + k * 16;
      const dy = 60 + Math.floor(k / 3);
      chain1Dots.push({ x: dx, y: dy });
      fillRect(dx, dy, 4, 4, 40);
    }

    // Số trang "41" ở mép phải
    fillRect(520, 40, 12, 26, 20);
    fillRect(540, 40, 8, 26, 20);

    // Dòng 2 (y ~ 110..136): thân chữ + 4 đoạn chấm dính ngang (18x4px cách nhau 10px) + số "60"
    fillRect(20, 110, 40, 26, 20);
    const chain2Bars: Array<{ x: number; y: number }> = [];
    for (let k = 0; k < 4; k++) {
      const dx = 140 + k * 28;
      const dy = 130;
      chain2Bars.push({ x: dx, y: dy });
      fillRect(dx, dy, 18, 4, 30);
    }
    fillRect(520, 110, 24, 26, 20);

    const rawPgm = encodePgmP5(W, H, pixels);
    const res = cleanPgmDotLeadersBuffer(rawPgm, 250);

    expect(res.erasedChains).toBe(2);
    expect(res.erasedBlobs).toBe(16);

    const parsed = parsePgmP5(res.buffer)!;
    expect(parsed).not.toBeNull();

    const checkRectDark = (x0: number, y0: number, rw: number, rh: number, maxVal = 50) => {
      for (let yy = y0; yy < y0 + rh; yy++) {
        for (let xx = x0; xx < x0 + rw; xx++) {
          expect(parsed.pixels[yy * W + xx]).toBeLessThanOrEqual(maxVal);
        }
      }
    };
    const checkRectWhite = (x0: number, y0: number, rw: number, rh: number) => {
      for (let yy = y0; yy < y0 + rh; yy++) {
        for (let xx = x0; xx < x0 + rw; xx++) {
          expect(parsed.pixels[yy * W + xx]).toBe(255);
        }
      }
    };

    // Bảo vệ 100% chữ, dấu chấm đơn, dấu nặng, dấu sắc, và số trang
    expect(allWhite(58, 69, 4, 4)).toBe(false);
    checkRectDark(20, 40, 8, 26);
    checkRectDark(32, 62, 4, 4);
    checkRectDark(52, 46, 16, 20);
    checkRectDark(58, 69, 4, 4);
    checkRectDark(80, 46, 16, 20);
    checkRectDark(86, 39, 5, 4);
    checkRectDark(520, 40, 12, 26);
    checkRectDark(540, 40, 8, 26);
    checkRectDark(20, 110, 40, 26);
    checkRectDark(520, 110, 24, 26);

    // Cả 2 dãy chấm dẫn bị xóa sạch về trắng 255
    for (const d of chain1Dots) {
      checkRectWhite(d.x, d.y, 4, 4);
    }
    for (const b of chain2Bars) {
      checkRectWhite(b.x, b.y, 18, 4);
    }
  });

  it('12. normalizeOcrLineText sửa Phụ Iục và dấu phẩy thay chấm ở số hiệu điều khoản nhưng giữ nguyên số đo vật lý', () => {
    expect(normalizeOcrLineText('Phụ Iục A')).toBe('Phụ lục A');
    expect(normalizeOcrLineText('PHỤ 1ỤC B')).toBe('PHỤ LỤC B');
    expect(normalizeOcrLineText('3,1. Đường viền thấm')).toBe('3.1. Đường viền thấm');
    expect(normalizeOcrLineText('A,2 Tính toán ổn định')).toBe('A.2 Tính toán ổn định');
    expect(normalizeOcrLineText('8 . Đường viền dưới đáy công trình')).toBe(
      '8. Đường viền dưới đáy công trình'
    );
    expect(normalizeOcrLineText('3,5 MPa là cường độ tối thiểu')).toBe('3,5 MPa là cường độ tối thiểu');
    expect(normalizeOcrLineText('12,4 kN tác dụng lên bản đáy')).toBe('12,4 kN tác dụng lên bản đáy');
  });

  it('13. TCVN scan 61 trang có Mục lục in hổng dãy [6,8,A,C,D]: leo thang Pha 3 OCR song song dựng body_headings đầy đủ', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'tcvn9143-61p.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(61, { junkOutlines: true }));

    const pageRuns = new Map<number, TextRun[]>();
    pageRuns.set(1, [
      makeOcrRun('TIÊU CHUẨN QUỐC GIA', 180, 680, 14),
      makeOcrRun('TCVN 9143:2022', 210, 640, 16),
    ]);
    // Trang 2: Mục lục in thiếu mất mục 1..5, 7, 9..12, B, E
    pageRuns.set(2, [
      makeOcrRun('Mục lục', 70, 750, 14),
      ...makeTocLineRuns('6. Yêu cầu đối với tài liệu khảo sát', '6', 710),
      ...makeTocLineRuns('8. Đường viền và miền thấm dưới đáy công trình', '7', 685),
      ...makeTocLineRuns('Phụ lục A Tính toán thấm dưới đáy công trình', '24', 660),
      ...makeTocLineRuns('Phụ lục C Tính toán thấm vòng quanh trụ biên', '41', 635),
      ...makeTocLineRuns('Phụ lục D Kiểm tra độ bền thấm chung', '46', 610),
      makeOcrRun('Dòng phụ lục sót không chấm dẫn để kiểm tra chống lọt mục lục', 70, 580, 11),
      makeOcrRun('1', 510, 42, 10),
    ]);
    pageRuns.set(3, [
      makeOcrRun('Lời nói đầu', 230, 720, 12),
      makeOcrRun('TCVN 9143:2022 quy định tính toán thấm cho công trình thủy lợi.', 70, 680, 11),
    ]);

    pageRuns.set(4, [
      makeOcrRun('1. Phạm vi áp dụng', 70, 740, 11),
      makeOcrRun('Tiêu chuẩn này áp dụng để tính toán thấm dưới đáy công trình.', 70, 715, 11),
      makeOcrRun('2. Tài liệu viện dẫn', 70, 675, 11),
      makeOcrRun('Các tài liệu viện dẫn dưới đây rất cần thiết cho tiêu chuẩn.', 70, 650, 11),
    ]);
    pageRuns.set(5, [
      makeOcrRun('3. Thuật ngữ và định nghĩa', 70, 740, 11),
      makeOcrRun('Trong tiêu chuẩn này sử dụng các thuật ngữ và định nghĩa sau đây.', 70, 715, 11),
      makeOcrRun('3,1. Đường viền thấm', 70, 680, 11),
      makeOcrRun('Đường ranh giới giữa phần đất nền thấm nước và kết cấu chắn.', 70, 655, 11),
    ]);
    pageRuns.set(6, [
      makeOcrRun('4. Ký hiệu và chữ viết tắt', 70, 740, 11),
      makeOcrRun('Các ký hiệu sử dụng trong tính toán thấm công trình thủy lợi.', 70, 715, 11),
      makeOcrRun('5. Yêu cầu chung', 70, 675, 11),
      makeOcrRun('Công trình thủy lợi trên nền không phải là đá phải kiểm tra thấm.', 70, 650, 11),
    ]);
    pageRuns.set(7, [
      makeOcrRun('6. Yêu cầu đối với tài liệu khảo sát', 70, 740, 11),
      makeOcrRun('Tài liệu khảo sát địa hình địa chất phải bảo đảm độ tin cậy.', 70, 715, 11),
      makeOcrRun('7. Yêu cầu về trường hợp tính toán', 70, 675, 11),
      makeOcrRun('Cần xét đủ tổ hợp mực nước thượng lưu và hạ lưu bất lợi nhất.', 70, 650, 11),
    ]);
    pageRuns.set(8, [
      makeOcrRun('8. Đường viền và miền thấm dưới đáy công trình', 70, 740, 11),
      makeOcrRun('Miền thấm dưới đáy công trình được giới hạn theo điều kiện biên.', 70, 715, 11),
      makeOcrRun('8,1. Nguyên tắc chọn đường viền', 70, 680, 11),
      makeOcrRun('Đường viền thấm gồm đoạn nằm ngang và đoạn thẳng đứng cừ chắn.', 70, 655, 11),
      // Đoạn văn đánh số 8.1.2 tràn lề phải nối chữ thường kết thúc bằng dấu chấm -> phải bị loại
      makeOcrRun(
        '8.1.2 Khi tính toán thấm dưới đáy công trình cần xem xét đầy đủ',
        70,
        615,
        11,
        { width: 455 }
      ),
      makeOcrRun('các điều kiện địa chất công trình tại vị trí xây dựng.', 70, 597, 11),
    ]);
    pageRuns.set(12, [
      makeOcrRun('9. Tính toán thấm dưới đáy công trình', 70, 740, 11),
      makeOcrRun('Xác định cột áp thấm và gradien thủy lực tại đường viền thấm.', 70, 715, 11),
    ]);
    pageRuns.set(15, [
      makeOcrRun('Khi phân loại đất nền dưới đáy công trình gồm các nhóm:', 70, 750, 11),
      // Danh sách đánh số liền khít trong mục 9 -> phải bị loại hết
      makeOcrRun('1. Đất cát', 70, 725, 11),
      makeOcrRun('2. Đất sét', 70, 705, 11),
      makeOcrRun('3. Đất pha', 70, 685, 11),
      makeOcrRun('10. Đường viền thấm ở vai công trình', 70, 640, 11),
      makeOcrRun('Đường viền thấm vòng quanh vai công trình tiếp giáp bờ dốc.', 70, 615, 11),
    ]);
    pageRuns.set(20, [
      makeOcrRun('11. Tính toán thấm ở vai công trình', 70, 740, 11),
      makeOcrRun('Áp dụng phương pháp phân mảnh hoặc phần tử hữu hạn hai chiều.', 70, 715, 11),
    ]);
    pageRuns.set(21, [
      makeOcrRun('12. Kiểm tra độ bền thấm dưới đáy và vai công trình', 70, 740, 11),
      makeOcrRun('Kiểm tra gradien thoát thấm cho phép theo loại đất nền.', 70, 715, 11),
    ]);
    pageRuns.set(25, [
      makeOcrRun('Phụ lục A', 250, 745, 11),
      makeOcrRun('(quy định)', 255, 725, 11),
      makeOcrRun('Tính toán thấm dưới đáy công trình', 180, 703, 11),
      makeOcrRun('A.1. Tính toán theo phương pháp hệ số sức kháng', 70, 665, 11),
      makeOcrRun('Chia đường viền thấm thành các đoạn thẳng đứng và nằm ngang.', 70, 640, 11),
    ]);
    // 2 trang sơ đồ/công thức chữ thưa & nhiễu phải được xem là trang hình hợp lệ, không hạ kết quả về partial
    pageRuns.set(30, [makeOcrRun('~@@#12/\\', 200, 500, 10)]);
    pageRuns.set(36, [
      makeOcrRun('Phụ Iục B Tính toán thấm dưới bản đáy', 160, 740, 11),
      makeOcrRun('Xác định lực đẩy ngược tác dụng lên bản đáy công trình.', 70, 715, 11),
    ]);
    pageRuns.set(42, [
      makeOcrRun('Phụ lục C Tính toán thấm vòng quanh trụ biên', 150, 740, 11),
      makeOcrRun('Áp dụng cho đập tràn và cống lộ thiên nhiều khoang.', 70, 715, 11),
    ]);
    pageRuns.set(47, [
      makeOcrRun('Phụ lục D Kiểm tra độ bền thấm chung', 170, 740, 11),
      makeOcrRun('So sánh gradien thủy lực tính toán với giá trị giới hạn.', 70, 715, 11),
    ]);
    pageRuns.set(50, [makeOcrRun('~@@#34/\\', 200, 500, 10)]);
    pageRuns.set(55, [
      makeOcrRun('Phụ lục E Tính toán ổn định thấm', 180, 740, 11),
      makeOcrRun('Ví dụ tính toán ổn định thấm cho đập đất trên nền cát.', 70, 715, 11),
    ]);
    pageRuns.set(60, [
      makeOcrRun('TÀI LIỆU THAM KHẢO', 200, 740, 11),
      makeOcrRun('[1] Giáo trình thủy công trình, Nhà xuất bản Xây dựng.', 70, 705, 11),
    ]);

    let inFlight = 0;
    let maxInFlight = 0;
    const callOptions = new Map<number, OcrPageRunOptions | undefined>();

    const runner: OcrPageRunner = async (_pdfPath, pageNumber, _w, _h, _timeout, runOpts) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      callOptions.set(pageNumber, runOpts);
      await new Promise((resolve) => setTimeout(resolve, 4));
      inFlight--;
      return {
        pageNumber,
        runs: pageRuns.get(pageNumber) ?? [
          makeOcrRun('Đoạn thuyết minh kỹ thuật chi tiết của tiêu chuẩn thiết kế.', 70, 680, 11),
        ],
        durationMs: 4,
      };
    };

    const res = await extractPdfToc(pdfPath, {
      ocr: {
        enabled: true,
        frontScanPages: 5,
        maxBodyPages: 150,
        concurrency: 2,
        runner,
      },
    });

    expect(res.status).toBe('ok');
    expect(res.strategy).toBe('body_headings');
    expect(res.flags).toContain('ocr_fallback');
    expect(res.flags).toContain('ocr_body_headings_fallback');
    expect(maxInFlight).toBeGreaterThan(1);
    expect(callOptions.get(15)).toEqual({ dpi: 200, cleanDotLeaders: false });

    const titles = res.nodes.map((n) => n.title);
    expect(titles).toContain('Lời nói đầu');
    for (const expectedTitle of [
      '1. Phạm vi áp dụng',
      '2. Tài liệu viện dẫn',
      '3. Thuật ngữ và định nghĩa',
      '3.1. Đường viền thấm',
      '4. Ký hiệu và chữ viết tắt',
      '5. Yêu cầu chung',
      '6. Yêu cầu đối với tài liệu khảo sát',
      '7. Yêu cầu về trường hợp tính toán',
      '8. Đường viền và miền thấm dưới đáy công trình',
      '8.1. Nguyên tắc chọn đường viền',
      '9. Tính toán thấm dưới đáy công trình',
      '10. Đường viền thấm ở vai công trình',
      '11. Tính toán thấm ở vai công trình',
      '12. Kiểm tra độ bền thấm dưới đáy và vai công trình',
      'Phụ lục A (quy định) Tính toán thấm dưới đáy công trình',
      'A.1. Tính toán theo phương pháp hệ số sức kháng',
      'Phụ lục B Tính toán thấm dưới bản đáy',
      'Phụ lục C Tính toán thấm vòng quanh trụ biên',
      'Phụ lục D Kiểm tra độ bền thấm chung',
      'Phụ lục E Tính toán ổn định thấm',
      'TÀI LIỆU THAM KHẢO',
    ]) {
      expect(titles).toContain(expectedTitle);
    }

    expect(titles).not.toContain('1. Đất cát');
    expect(titles).not.toContain('2. Đất sét');
    expect(titles).not.toContain('3. Đất pha');
    expect(titles.some((t) => t.startsWith('8.1.2'))).toBe(false);
    expect(titles.some((t) => t.includes('kiểm tra chống lọt mục lục'))).toBe(false);
  });

  it('14. preferBodyHeadings=true trên PDF scan có Mục lục in cấp 1 sạch: vẫn OCR toàn văn trả body_headings đa cấp', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'tcvn-prefer-body.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(12));

    const pageRuns = new Map<number, TextRun[]>([
      [1, [makeOcrRun('TIÊU CHUẨN QUỐC GIA', 180, 680, 14)]],
      [
        2,
        [
          makeOcrRun('Mục lục', 70, 750, 14),
          ...makeTocLineRuns('1. Phạm vi áp dụng', '3', 710),
          ...makeTocLineRuns('2. Tài liệu viện dẫn', '5', 685),
          ...makeTocLineRuns('3. Yêu cầu kỹ thuật', '7', 660),
          ...makeTocLineRuns('4. Phương pháp thử', '9', 635),
          makeOcrRun('1', 510, 42, 10),
        ],
      ],
      [
        4,
        [
          makeOcrRun('1. Phạm vi áp dụng', 70, 740, 11),
          makeOcrRun('Quy định chung về đối tượng áp dụng tiêu chuẩn kỹ thuật.', 70, 715, 11),
          makeOcrRun('1.1. Công trình thủy lợi cấp đặc biệt', 70, 680, 11),
          makeOcrRun('Áp dụng cho công trình thủy lợi đầu mối quan trọng.', 70, 655, 11),
        ],
      ],
      [
        6,
        [
          makeOcrRun('2. Tài liệu viện dẫn', 70, 740, 11),
          makeOcrRun('Danh mục các tiêu chuẩn viện dẫn có liên quan trực tiếp.', 70, 715, 11),
          makeOcrRun('2.1. Tiêu chuẩn quốc gia', 70, 680, 11),
          makeOcrRun('Bao gồm các tiêu chuẩn thiết kế hiện hành tương ứng.', 70, 655, 11),
        ],
      ],
      [
        8,
        [
          makeOcrRun('3. Yêu cầu kỹ thuật', 70, 740, 11),
          makeOcrRun('Yêu cầu chung đối với tính toán và cấu tạo kết cấu.', 70, 715, 11),
          makeOcrRun('3.1. Điều kiện ổn định', 70, 680, 11),
          makeOcrRun('Hệ số an toàn ổn định phải thỏa mãn quy định hiện hành.', 70, 655, 11),
        ],
      ],
      [
        10,
        [
          makeOcrRun('4. Phương pháp thử', 70, 740, 11),
          makeOcrRun('Trình tự thí nghiệm và đánh giá chỉ tiêu cơ lý của mẫu đất.', 70, 715, 11),
          makeOcrRun('4.1. Thí nghiệm thấm trong phòng', 70, 680, 11),
          makeOcrRun('Thực hiện theo sơ đồ cột nước không đổi hoặc thay đổi.', 70, 655, 11),
        ],
      ],
    ]);

    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => ({
      pageNumber,
      runs: pageRuns.get(pageNumber) ?? [
        makeOcrRun('Nội dung thuyết minh kỹ thuật chi tiết của tiêu chuẩn.', 70, 680, 11),
      ],
      durationMs: 3,
    });

    const res = await extractPdfToc(pdfPath, {
      ocr: {
        enabled: true,
        frontScanPages: 5,
        maxBodyPages: 30,
        concurrency: 2,
        preferBodyHeadings: true,
        runner,
      },
    });

    expect(res.status).toBe('ok');
    expect(res.strategy).toBe('body_headings');
    expect(res.stats.ocrPagesProcessed).toBe(12);
    expect(res.nodes.some((n) => n.level === 2 && n.title === '1.1. Công trình thủy lợi cấp đặc biệt')).toBe(
      true
    );
    expect(res.nodes.some((n) => n.level === 2 && n.title === '4.1. Thí nghiệm thấm trong phòng')).toBe(true);
  });

  it('15. PDF vượt maxBodyPages có Mục lục in thiếu dãy: không chạy OCR toàn văn, giữ nguyên partial printed_toc', async () => {
    const dir = await makeTempDir();
    const pdfPath = path.join(dir, 'tcvn-oversized-partial.pdf');
    await writeFile(pdfPath, await buildImageOnlyPdf(20));

    const pageRuns = new Map<number, TextRun[]>([
      [1, [makeOcrRun('TIÊU CHUẨN QUỐC GIA', 180, 680, 14)]],
      [
        2,
        [
          makeOcrRun('Mục lục', 70, 750, 14),
          ...makeTocLineRuns('6. Yêu cầu đối với tài liệu khảo sát', '6', 710),
          ...makeTocLineRuns('8. Đường viền và miền thấm dưới đáy công trình', '8', 685),
          ...makeTocLineRuns('Phụ lục A Tính toán thấm dưới đáy công trình', '12', 660),
          ...makeTocLineRuns('Phụ lục C Tính toán thấm vòng quanh trụ biên', '15', 635),
          ...makeTocLineRuns('Phụ lục D Kiểm tra độ bền thấm chung', '18', 610),
        ],
      ],
      [7, [makeOcrRun('6. Yêu cầu đối với tài liệu khảo sát', 70, 740, 11)]],
      [9, [makeOcrRun('8. Đường viền và miền thấm dưới đáy công trình', 70, 740, 11)]],
      [13, [makeOcrRun('Phụ lục A Tính toán thấm dưới đáy công trình', 70, 740, 11)]],
      [16, [makeOcrRun('Phụ lục C Tính toán thấm vòng quanh trụ biên', 70, 740, 11)]],
      [19, [makeOcrRun('Phụ lục D Kiểm tra độ bền thấm chung', 70, 740, 11)]],
    ]);

    const ocrPagesCalled: number[] = [];
    const runner: OcrPageRunner = async (_pdfPath, pageNumber) => {
      ocrPagesCalled.push(pageNumber);
      return {
        pageNumber,
        runs: pageRuns.get(pageNumber) ?? [
          makeOcrRun('Nội dung văn bản tiêu chuẩn kỹ thuật.', 70, 680, 11),
        ],
        durationMs: 3,
      };
    };

    const res = await extractPdfToc(pdfPath, {
      ocr: {
        enabled: true,
        frontScanPages: 5,
        maxBodyPages: 10,
        runner,
      },
    });

    expect(res.status).toBe('partial');
    expect(res.strategy).toBe('printed_toc');
    expect(res.flags).toContain('ocr_incomplete_toc_sequence');
    expect(ocrPagesCalled.length).toBeLessThanOrEqual(10);
    expect(res.nodes.length).toBe(5);
  });
});
