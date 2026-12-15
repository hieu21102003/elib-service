import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { afterAll, describe, expect, it } from 'vitest';
import type { QpdfRunner } from '../src/previews/qpdf.js';
import { LocalDiskStorage } from '../src/storage/local-disk.js';
import { extractPdfToc } from '../src/toc/extractor.js';
import {
  OcrNotAvailableError,
  parseTesseractTsv,
  type OcrPageRunner,
} from '../src/toc/ocr-engine.js';
import type { TextRun } from '../src/toc/types.js';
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
});
