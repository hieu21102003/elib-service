import type pg from 'pg';
import type { AppConfig } from '../config.js';
import type { LocalDiskStorage } from '../storage/local-disk.js';
import { PDF_MIME } from './docx-to-pdf.js';
import { callPdfOcrService, type PdfOcrRunner } from './pdf-ocr-client.js';

/**
 * Job nền OCR PDF scan thành Searchable PDF qua sidecar GPU `elib-ocr`:
 * dùng cột `document_files.ocr_status` làm hàng đợi (`FOR UPDATE OF df SKIP LOCKED`),
 * chạy tuần tự 1 file mỗi tick để giữ VRAM ổn định trên RTX 3050 4GB.
 *
 * - Khi PDF đã có đủ chữ (`written: false` hoặc `ocr_pages === 0`): đặt `ocr_status = 'not_needed'`,
 *   KHÔNG ghi thêm file dư thừa.
 * - Khi OCR thành công (`written: true`): lưu `searchable_pdf_path`, đặt `ocr_status = 'ready'`,
 *   rồi xếp hàng lại `preview` / `code_check` / `toc` (tuyệt đối không chạm `manual_override`).
 * - Khi OCR lỗi: đặt `ocr_status = 'failed'`, KHÔNG đánh failed các job downstream vì bản PDF
 *   gốc vẫn đọc/xem/tải bình thường.
 */

export interface PdfOcrFileRow {
  id: string;
  document_id: string;
  version: number;
  storage_path: string;
  mime_type: string;
  file_size: string | number;
  ocr_status: string | null;
}

export type PdfOcrLogFn = (message: string) => void;
export type PdfOcrOutcome = 'ready' | 'not_needed' | 'failed';

function truncateError(err: unknown, rootPath?: string): string {
  let message = err instanceof Error ? err.message : String(err);
  if (rootPath) {
    message = message.split(rootPath).join('<storage>');
  }
  return message.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

async function markOcrFailed(
  pool: pg.Pool,
  fileId: string,
  reason: string
): Promise<void> {
  await pool.query(
    `UPDATE document_files
     SET ocr_status = 'failed',
         ocr_error = $2,
         ocr_locked_at = NULL
     WHERE id = $1`,
    [fileId, reason]
  );
}

async function markOcrNotNeeded(pool: pg.Pool, fileId: string): Promise<void> {
  await pool.query(
    `UPDATE document_files
     SET ocr_status = 'not_needed',
         searchable_pdf_path = NULL,
         ocr_error = NULL,
         ocr_locked_at = NULL
     WHERE id = $1`,
    [fileId]
  );
}

/**
 * Xử lý MỘT file PDF scan qua sidecar `elib-ocr` và cập nhật trạng thái trong DB.
 * Không bao giờ ném lỗi ra ngoài — mọi lỗi đều thành `'failed'`.
 */
export async function processPdfOcrFile(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  row: PdfOcrFileRow,
  cfg: AppConfig,
  log: PdfOcrLogFn = () => undefined,
  opts?: { runner?: PdfOcrRunner }
): Promise<PdfOcrOutcome> {
  try {
    if (row.mime_type !== PDF_MIME) {
      await markOcrFailed(pool, row.id, 'Định dạng không phải PDF — không OCR được');
      return 'failed';
    }

    if (!cfg.pdfOcrServiceUrl) {
      await markOcrFailed(pool, row.id, 'Chưa cấu hình PDF_OCR_SERVICE_URL');
      return 'failed';
    }

    const maxBytes = cfg.pdfOcrMaxFileMb * 1024 * 1024;
    const fileSize = Number(row.file_size);
    if (Number.isFinite(fileSize) && fileSize > maxBytes) {
      await markOcrFailed(
        pool,
        row.id,
        `File PDF vượt quá giới hạn xử lý OCR (${cfg.pdfOcrMaxFileMb} MB)`
      );
      return 'failed';
    }

    const searchableRelPath = storage.buildSearchablePdfPath(
      row.document_id,
      row.version,
      row.id
    );
    const runner = opts?.runner ?? callPdfOcrService;
    const res = await runner(
      cfg.pdfOcrServiceUrl,
      {
        inputRelPath: row.storage_path,
        outputRelPath: searchableRelPath,
        dpi: cfg.pdfOcrDpi,
        cleanDotLeaders: true,
      },
      cfg.pdfOcrTimeoutMs
    );

    if (!res.written || res.ocr_pages === 0) {
      await markOcrNotNeeded(pool, row.id);
      log(
        `ocr not_needed: file=${row.id} doc=${row.document_id} v=${row.version} total=${res.total_pages}p`
      );
      return 'not_needed';
    }

    const exists = await storage.exists(searchableRelPath);
    if (!exists) {
      throw new Error('Dịch vụ OCR báo thành công nhưng không tìm thấy file searchable PDF trên đĩa');
    }

    await pool.query(
      `UPDATE document_files
       SET searchable_pdf_path = $2,
           ocr_status = 'ready',
           ocr_error = NULL,
           ocr_locked_at = NULL,
           preview_status = CASE WHEN preview_status IN ('ready', 'failed') THEN 'pending' ELSE preview_status END,
           preview_error = CASE WHEN preview_status IN ('ready', 'failed') THEN NULL ELSE preview_error END,
           code_check_status = CASE WHEN code_check_status IN ('not_found', 'failed') THEN 'pending' ELSE code_check_status END,
           code_check_error = CASE WHEN code_check_status IN ('not_found', 'failed') THEN NULL ELSE code_check_error END
       WHERE id = $1`,
      [row.id, searchableRelPath]
    );

    // Xếp hàng trích xuất lại mục lục tự động (không bao giờ chạm manual_override / manual_payload).
    await pool.query(
      `UPDATE document_file_tocs
       SET job_status = 'pending',
           locked_at = NULL,
           updated_at = now()
       WHERE file_id = $1
         AND manual_override = false
         AND job_status IN ('done', 'failed')`,
      [row.id]
    );

    log(
      `ocr ready: file=${row.id} doc=${row.document_id} v=${row.version} ` +
        `pages=${res.ocr_pages}/${res.total_pages} lines=${res.total_lines} ` +
        `device=${res.device_used ?? 'unknown'} vram=${res.peak_vram_mb ?? 'n/a'}MB elapsed=${res.elapsed_s}s`
    );
    return 'ready';
  } catch (err) {
    const cleanErr = truncateError(err, storage.root);
    await markOcrFailed(pool, row.id, cleanErr).catch(() => undefined);
    log(`ocr failed: file=${row.id} error=${cleanErr}`);
    return 'failed';
  }
}

/** Nhả các job 'processing' quá hạn về lại 'pending'. */
export async function releaseStalePdfOcrJobs(
  pool: pg.Pool,
  staleMinutes: number
): Promise<number> {
  const res = await pool.query(
    `UPDATE document_files
     SET ocr_status = 'pending', ocr_locked_at = NULL
     WHERE ocr_status = 'processing'
       AND ocr_locked_at IS NOT NULL
       AND ocr_locked_at < now() - ($1::int * interval '1 minute')`,
    [staleMinutes]
  );
  return res.rowCount ?? 0;
}

/**
 * Nhận một việc OCR PDF 'pending' nguyên tử (pending -> processing).
 */
export async function claimNextPdfOcrJob(pool: pg.Pool): Promise<PdfOcrFileRow | null> {
  const res = await pool.query(
    `UPDATE document_files
     SET ocr_status = 'processing', ocr_locked_at = now()
     WHERE id = (
       SELECT df.id FROM document_files df
       WHERE df.ocr_status = 'pending' AND df.mime_type = $1
       ORDER BY df.created_at ASC
       FOR UPDATE OF df SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, document_id, version, storage_path, mime_type, file_size, ocr_status`,
    [PDF_MIME]
  );
  return (res.rows[0] as PdfOcrFileRow | undefined) ?? null;
}

/** Chạy một lượt: nhả job treo, rồi xử lý tối đa `batchSize` file đang chờ. */
export async function runPdfOcrJobOnce(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  cfg: AppConfig,
  log: PdfOcrLogFn = () => undefined,
  batchSize = 1,
  opts?: { runner?: PdfOcrRunner }
): Promise<number> {
  await releaseStalePdfOcrJobs(pool, cfg.pdfOcrLockStaleMinutes).catch((err) => {
    log(`ocr: nhả job quá hạn lỗi: ${truncateError(err)}`);
    return 0;
  });

  let processed = 0;
  for (let i = 0; i < batchSize; i++) {
    const row = await claimNextPdfOcrJob(pool);
    if (!row) break;
    await processPdfOcrFile(pool, storage, row, cfg, log, opts);
    processed++;
  }
  return processed;
}

export interface PdfOcrJobHandle {
  stop: () => void;
}

/**
 * Khởi động vòng lặp poll OCR PDF scan (mỗi tick xử lý tối đa 1 file để bảo vệ GPU VRAM).
 */
export function startPdfOcrJob(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  cfg: AppConfig,
  log: PdfOcrLogFn = () => undefined
): PdfOcrJobHandle {
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    runPdfOcrJobOnce(pool, storage, cfg, log, 1)
      .catch((err) => log(`ocr job tick lỗi: ${truncateError(err)}`))
      .finally(() => {
        running = false;
      });
  }, cfg.pdfOcrJobIntervalMs);
  timer.unref?.();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
