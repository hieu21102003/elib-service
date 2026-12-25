import http from 'node:http';
import https from 'node:https';
import { DOCX_MIME, PDF_MIME } from './docx-to-pdf.js';

/**
 * HTTP client gọi sidecar GPU `elib-ocr` (tools/pdf-ocr, endpoint POST /ocr-pdf)
 * cùng helper chọn đường dẫn PDF hiệu dụng dùng chung cho /view, /preview,
 * code_check và trích xuất mục lục.
 */

export interface PdfOcrRequest {
  inputRelPath: string;
  outputRelPath: string;
  dpi?: number;
  force?: boolean;
  cleanDotLeaders?: boolean;
  minExistingChars?: number;
}

export interface PdfOcrResponse {
  written: boolean;
  total_pages: number;
  ocr_pages: number;
  skipped_pages: number;
  total_lines: number;
  elapsed_s: number;
  ms_per_page?: number;
  device_used?: string;
  recognizer?: string;
  vietocr_model?: string | null;
  peak_vram_mb?: number | null;
  input_bytes?: number;
  output_bytes?: number;
}

export type PdfOcrRunner = (
  baseUrl: string,
  req: PdfOcrRequest,
  timeoutMs: number
) => Promise<PdfOcrResponse>;

export class PdfOcrServiceUnavailableError extends Error {
  constructor(message = 'Dịch vụ OCR GPU (elib-ocr) không khả dụng') {
    super(message);
    this.name = 'PdfOcrServiceUnavailableError';
  }
}

export class PdfOcrTimeoutError extends Error {
  constructor(message = 'Hết thời gian chờ dịch vụ OCR GPU (elib-ocr)') {
    super(message);
    this.name = 'PdfOcrTimeoutError';
  }
}

export interface PdfSourceFields {
  mime_type: string;
  storage_path: string;
  rendered_pdf_path?: string | null;
  render_status?: string | null;
  searchable_pdf_path?: string | null;
  ocr_status?: string | null;
}

/**
 * Chọn đường dẫn PDF hiệu dụng (chưa từng đụng vào storage_path gốc):
 * - DOCX tiêu chuẩn đã render LibreOffice -> rendered_pdf_path.
 * - PDF scan đã qua OCR tạo Searchable PDF -> searchable_pdf_path.
 * - Mặc định -> storage_path.
 */
export function resolveEffectivePdfPath(row: PdfSourceFields): {
  pdfPath: string;
  isDerivedPdf: boolean;
} {
  if (
    row.mime_type === DOCX_MIME &&
    Boolean(row.rendered_pdf_path) &&
    (row.render_status === 'ready' || row.render_status === undefined)
  ) {
    return { pdfPath: row.rendered_pdf_path!, isDerivedPdf: true };
  }
  if (
    row.mime_type === PDF_MIME &&
    Boolean(row.searchable_pdf_path) &&
    row.ocr_status === 'ready'
  ) {
    return { pdfPath: row.searchable_pdf_path!, isDerivedPdf: true };
  }
  return { pdfPath: row.storage_path, isDerivedPdf: false };
}

function postJsonLongTimeout(
  endpoint: string,
  payloadJson: string,
  timeoutMs: number
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      reject(new PdfOcrServiceUnavailableError(`URL dịch vụ OCR không hợp lệ: ${detail}`));
      return;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const payloadBuf = Buffer.from(payloadJson, 'utf8');
    let settled = false;
    let timedOut = false;

    const clientReq = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payloadBuf.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          if (settled || timedOut) return;
          settled = true;
          reject(
            new PdfOcrServiceUnavailableError(
              `Lỗi đọc phản hồi từ dịch vụ OCR: ${err.message}`
            )
          );
        });
      }
    );

    clientReq.on('socket', (socket) => {
      // Giữ kết nối TCP sống cho các file PDF scan dài hơn 5 phút.
      socket.setKeepAlive(true, 30_000);
    });

    clientReq.on('timeout', () => {
      if (settled) return;
      timedOut = true;
      settled = true;
      clientReq.destroy();
      reject(new PdfOcrTimeoutError(`Hết thời gian chờ OCR sau ${timeoutMs}ms`));
    });

    clientReq.on('error', (err) => {
      if (settled || timedOut) return;
      settled = true;
      reject(
        new PdfOcrServiceUnavailableError(`Không kết nối được tới dịch vụ OCR: ${err.message}`)
      );
    });

    clientReq.write(payloadBuf);
    clientReq.end();
  });
}

/**
 * Gọi sidecar `elib-ocr` qua HTTP nội bộ (cùng mount STORAGE_ROOT, chỉ truyền
 * đường dẫn tương đối thay vì stream toàn bộ bytes qua HTTP).
 * Dùng node:http/https thay vì fetch() (Undici) để không bị giới hạn cứng
 * headersTimeout = 5 phút khi OCR các file PDF dày > 100 trang.
 */
export async function callPdfOcrService(
  baseUrl: string,
  req: PdfOcrRequest,
  timeoutMs: number
): Promise<PdfOcrResponse> {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/ocr-pdf`;
  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 1_800_000;

  const payloadJson = JSON.stringify({
    input_rel_path: req.inputRelPath,
    output_rel_path: req.outputRelPath,
    ...(req.dpi !== undefined ? { dpi: req.dpi } : {}),
    ...(req.force !== undefined ? { force: req.force } : {}),
    ...(req.cleanDotLeaders !== undefined ? { clean_dot_leaders: req.cleanDotLeaders } : {}),
    ...(req.minExistingChars !== undefined ? { min_existing_chars: req.minExistingChars } : {}),
  });

  const { status, bodyText } = await postJsonLongTimeout(endpoint, payloadJson, effectiveTimeout);

  if (status < 200 || status >= 300) {
    let errMsg = `elib-ocr trả mã HTTP ${status}`;
    if (bodyText) {
      try {
        const parsed = JSON.parse(bodyText) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          errMsg = parsed.error.trim().slice(0, 500);
        }
      } catch {
        errMsg = `${errMsg}: ${bodyText.slice(0, 200)}`;
      }
    }
    if (status >= 502 && status <= 504) {
      throw new PdfOcrServiceUnavailableError(errMsg);
    }
    throw new Error(errMsg);
  }

  const data = JSON.parse(bodyText) as Partial<PdfOcrResponse>;
  return {
    written: Boolean(data.written),
    total_pages: Number(data.total_pages ?? 0),
    ocr_pages: Number(data.ocr_pages ?? 0),
    skipped_pages: Number(data.skipped_pages ?? 0),
    total_lines: Number(data.total_lines ?? 0),
    elapsed_s: Number(data.elapsed_s ?? 0),
    ms_per_page: data.ms_per_page,
    device_used: data.device_used,
    recognizer: data.recognizer,
    vietocr_model: data.vietocr_model,
    peak_vram_mb: data.peak_vram_mb,
    input_bytes: data.input_bytes,
    output_bytes: data.output_bytes,
  };
}
