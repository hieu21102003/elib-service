import type pg from 'pg';
import type { AppConfig } from '../config.js';
import type { LocalDiskStorage } from '../storage/local-disk.js';
import { PDF_MIME } from './docx-to-pdf.js';
import type { PdfOcrRunner } from './pdf-ocr-client.js';
import { processPdfOcrFile, type PdfOcrFileRow, type PdfOcrLogFn } from './pdf-ocr-job.js';

export interface PdfOcrBackfillArgs {
  /** Chỉ quét PDF đang bị TOC đánh `needs_ocr` (mặc định true). */
  onlyNeedsOcr: boolean;
  /** Thử lại các file `ocr_status = 'failed'`. */
  retryFailed: boolean;
  /** Chỉ xếp hàng (`ocr_status = 'pending'`) để worker nền xử lý. */
  enqueueOnly: boolean;
  /** Chỉ liệt kê, không ghi DB/file. */
  dryRun: boolean;
  /** Số file tối đa trong 1 lượt (null = không giới hạn). */
  limit: number | null;
}

export interface PdfOcrBackfillSummary {
  total: number;
  enqueued: number;
  ready: number;
  not_needed: number;
  failed: number;
  skipped: number;
}

/**
 * Hồi tố tạo Searchable PDF cho kho PDF scan đã upload trước đó.
 * Mặc định chỉ chọn PDF có `document_file_tocs.auto_status = 'needs_ocr'` (hoặc truyền
 * `--all-pdfs` để quét toàn bộ PDF chưa qua OCR).
 */
export async function runPdfOcrBackfill(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  cfg: AppConfig,
  args: PdfOcrBackfillArgs,
  log: PdfOcrLogFn = () => undefined,
  opts?: { runner?: PdfOcrRunner }
): Promise<PdfOcrBackfillSummary> {
  const summary: PdfOcrBackfillSummary = {
    total: 0,
    enqueued: 0,
    ready: 0,
    not_needed: 0,
    failed: 0,
    skipped: 0,
  };

  const stateOr = ['df.ocr_status IS NULL', "df.ocr_status = 'pending'"];
  if (args.retryFailed) {
    stateOr.push("df.ocr_status = 'failed'");
  }

  const whereParts = [`df.mime_type = '${PDF_MIME}'`, `(${stateOr.join(' OR ')})`];
  if (args.onlyNeedsOcr) {
    whereParts.push("t.auto_status = 'needs_ocr'");
  }

  const limitSql =
    args.limit !== null && Number.isFinite(args.limit) && args.limit >= 1
      ? `LIMIT ${Math.floor(args.limit)}`
      : '';

  const res = await pool.query(
    `SELECT df.id, df.document_id, df.version, df.storage_path, df.mime_type, df.file_size, df.ocr_status
     FROM document_files df
     LEFT JOIN document_file_tocs t ON t.file_id = df.id
     WHERE ${whereParts.join(' AND ')}
     ORDER BY df.created_at ASC
     ${limitSql}`
  );

  const rows = res.rows as PdfOcrFileRow[];
  summary.total = rows.length;
  log(
    `backfill:ocr — tìm thấy ${rows.length} file PDF` +
      (args.onlyNeedsOcr ? ' (only-needs-ocr)' : ' (all-pdfs)') +
      (args.retryFailed ? ' [retry-failed]' : '') +
      (args.enqueueOnly ? ' [enqueue-only]' : '') +
      (args.dryRun ? ' (dry-run: không ghi gì)' : '')
  );

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (args.dryRun) {
      log(`[dry-run ${i + 1}/${rows.length}] file=${row.id} doc=${row.document_id} v=${row.version}`);
      summary.skipped++;
      continue;
    }

    if (args.enqueueOnly) {
      await pool.query(
        `UPDATE document_files
         SET ocr_status = 'pending', ocr_locked_at = NULL, ocr_error = NULL
         WHERE id = $1`,
        [row.id]
      );
      summary.enqueued++;
      continue;
    }

    const outcome = await processPdfOcrFile(pool, storage, row, cfg, log, opts);
    summary[outcome]++;
  }

  log(
    `Hoàn tất: total=${summary.total} enqueued=${summary.enqueued} ready=${summary.ready} ` +
      `not_needed=${summary.not_needed} failed=${summary.failed} bỏ qua=${summary.skipped}`
  );
  return summary;
}
