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

/**
 * Gọi sidecar `elib-ocr` qua HTTP nội bộ (cùng mount STORAGE_ROOT, chỉ truyền
 * đường dẫn tương đối thay vì stream toàn bộ bytes qua HTTP).
 */
export async function callPdfOcrService(
  baseUrl: string,
  req: PdfOcrRequest,
  timeoutMs: number
): Promise<PdfOcrResponse> {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/ocr-pdf`;
  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 600_000;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_rel_path: req.inputRelPath,
        output_rel_path: req.outputRelPath,
        ...(req.dpi !== undefined ? { dpi: req.dpi } : {}),
        ...(req.force !== undefined ? { force: req.force } : {}),
        ...(req.cleanDotLeaders !== undefined ? { clean_dot_leaders: req.cleanDotLeaders } : {}),
        ...(req.minExistingChars !== undefined ? { min_existing_chars: req.minExistingChars } : {}),
      }),
      signal: AbortSignal.timeout(effectiveTimeout),
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError')
    ) {
      throw new PdfOcrTimeoutError(`Hết thời gian chờ OCR sau ${effectiveTimeout}ms`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new PdfOcrServiceUnavailableError(`Không kết nối được tới dịch vụ OCR: ${detail}`);
  }

  let bodyText = '';
  try {
    bodyText = await response.text();
  } catch {
    bodyText = '';
  }

  if (!response.ok) {
    let errMsg = `elib-ocr trả mã HTTP ${response.status}`;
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
    if (response.status >= 502 && response.status <= 504) {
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
