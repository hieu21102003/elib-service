import type pg from 'pg';
import type { AppConfig } from '../config.js';
import type { LocalDiskStorage } from '../storage/local-disk.js';
import {
  convertDocxToPdf,
  DOCX_MIME,
  type LibreOfficeRunner,
} from './docx-to-pdf.js';

/**
 * Job nền chuyển đổi file DOCX tiêu chuẩn sang PDF full-text bằng LibreOffice:
 * dùng cột `document_files.render_status` làm hàng đợi (`FOR UPDATE OF df SKIP LOCKED`),
 * chạy tuần tự 1 file mỗi tick để tránh tranh chấp CPU/RAM.
 *
 * Sau khi chuyển đổi thành công (`render_status = 'ready'`, `rendered_pdf_path` có giá trị),
 * các job `preview`, `code_check` và `toc` tự động nhận file PDF đã render để xử lý tiếp.
 * Nếu chuyển đổi lỗi (`render_status = 'failed'`), các job chờ đang `'pending'` cũng được
 * đánh `'failed'` để không treo vô hạn (không bao giờ chạm `manual_override`/`manual_payload`).
 */

export interface DocxRenderFileRow {
  id: string;
  document_id: string;
  version: number;
  storage_path: string;
  mime_type: string;
  file_size: string | number;
  render_status: string | null;
}

export type DocxRenderLogFn = (message: string) => void;
export type DocxRenderOutcome = 'ready' | 'failed';

function truncateError(err: unknown, rootPath?: string): string {
  let message = err instanceof Error ? err.message : String(err);
  if (rootPath) {
    message = message.split(rootPath).join('<storage>');
  }
  return message.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Hết thời gian chuyển đổi DOCX (${label}, ${ms}ms)`)),
          ms
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function markRenderFailed(
  pool: pg.Pool,
  fileId: string,
  reason: string
): Promise<void> {
  await pool.query(
    `UPDATE document_files
     SET render_status = 'failed',
         render_error = $2,
         render_locked_at = NULL,
         preview_status = CASE WHEN preview_status = 'pending' THEN 'failed' ELSE preview_status END,
         preview_error = CASE WHEN preview_status = 'pending' THEN $2 ELSE preview_error END,
         code_check_status = CASE WHEN code_check_status = 'pending' THEN 'failed' ELSE code_check_status END,
         code_check_error = CASE WHEN code_check_status = 'pending' THEN $2 ELSE code_check_error END,
         code_checked_at = CASE WHEN code_check_status = 'pending' THEN now() ELSE code_checked_at END
     WHERE id = $1`,
    [fileId, reason]
  );

  await pool.query(
    `UPDATE document_file_tocs
     SET job_status = 'failed',
         auto_status = 'failed',
         auto_strategy = 'failed',
         last_error = $2,
         locked_at = NULL,
         updated_at = now()
     WHERE file_id = $1 AND job_status = 'pending'`,
    [fileId, reason]
  );
}

/**
 * Xử lý MỘT file DOCX tiêu chuẩn: chuyển đổi sang PDF qua LibreOffice, lưu vào
 * `rendered/{doc_id}/v{version}/{file_id}.pdf` và cập nhật DB.
 * Không bao giờ ném lỗi ra ngoài — mọi lỗi đều thành `'failed'`.
 */
export async function processDocxRenderFile(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  row: DocxRenderFileRow,
  cfg: AppConfig,
  log: DocxRenderLogFn = () => undefined,
  opts?: { runner?: LibreOfficeRunner }
): Promise<DocxRenderOutcome> {
  try {
    if (row.mime_type !== DOCX_MIME) {
      await markRenderFailed(pool, row.id, 'Định dạng không phải DOCX — không chuyển đổi được');
      return 'failed';
    }

    const maxBytes = cfg.docxRenderMaxFileMb * 1024 * 1024;
    const fileSize = Number(row.file_size);
    if (Number.isFinite(fileSize) && fileSize > maxBytes) {
      throw new Error(
        `File DOCX vượt quá giới hạn xử lý chuyển đổi (${cfg.docxRenderMaxFileMb} MB)`
      );
    }

    const inputAbsPath = storage.resolvePath(row.storage_path);
    const renderedRelPath = storage.buildRenderedPdfPath(row.document_id, row.version, row.id);
    const deadline = Date.now() + cfg.docxRenderTimeoutMs;
    const remainingMs = () => Math.max(1, deadline - Date.now());

    await withTimeout(
      convertDocxToPdf(inputAbsPath, storage, renderedRelPath, {
        libreofficePath: cfg.libreofficePath,
        timeoutMs: remainingMs(),
        runner: opts?.runner,
      }),
      cfg.docxRenderTimeoutMs,
      `file ${row.id}`
    );

    await pool.query(
      `UPDATE document_files
       SET rendered_pdf_path = $2,
           render_status = 'ready',
           render_error = NULL,
           render_locked_at = NULL
       WHERE id = $1`,
      [row.id, renderedRelPath]
    );
    log(`docx render ready: file=${row.id}`);
    return 'ready';
  } catch (err) {
    const cleanErr = truncateError(err, storage.root);
    await markRenderFailed(pool, row.id, cleanErr).catch(() => undefined);
    log(`docx render failed: file=${row.id} error=${cleanErr}`);
    return 'failed';
  }
}

/** Nhả các job chuyển đổi DOCX `'processing'` quá hạn về `'pending'`. */
export async function releaseStaleDocxRenderJobs(
  pool: pg.Pool,
  staleMinutes: number
): Promise<number> {
  const res = await pool.query(
    `UPDATE document_files
     SET render_status = 'pending', render_locked_at = NULL
     WHERE render_status = 'processing'
       AND render_locked_at IS NOT NULL
       AND render_locked_at < now() - ($1::int * interval '1 minute')`,
    [staleMinutes]
  );
  return res.rowCount ?? 0;
}

/**
 * Nhận một việc chuyển đổi DOCX `'pending'` một cách nguyên tử (`pending -> processing`).
 * Chỉ nhận file thuộc tài liệu đã gắn tiêu chuẩn (`d.standard_id IS NOT NULL`).
 */
export async function claimNextDocxRenderJob(
  pool: pg.Pool
): Promise<DocxRenderFileRow | null> {
  const res = await pool.query(
    `UPDATE document_files
     SET render_status = 'processing', render_locked_at = now()
     WHERE id = (
       SELECT df.id FROM document_files df
       JOIN documents d ON d.id = df.document_id
       WHERE df.render_status = 'pending' AND d.standard_id IS NOT NULL
       ORDER BY df.created_at ASC
       FOR UPDATE OF df SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, document_id, version, storage_path, mime_type, file_size, render_status`
  );
  return (res.rows[0] as DocxRenderFileRow | undefined) ?? null;
}

/** Chạy một lượt: nhả job quá hạn, rồi xử lý tối đa `batchSize` file đang chờ. */
export async function runDocxRenderJobOnce(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  cfg: AppConfig,
  log: DocxRenderLogFn = () => undefined,
  batchSize = 1,
  opts?: { runner?: LibreOfficeRunner }
): Promise<number> {
  await releaseStaleDocxRenderJobs(pool, cfg.docxRenderLockStaleMinutes).catch((err) => {
    log(`docx-render: nhả job quá hạn lỗi: ${truncateError(err)}`);
    return 0;
  });

  let processed = 0;
  for (let i = 0; i < batchSize; i++) {
    const row = await claimNextDocxRenderJob(pool);
    if (!row) break;
    await processDocxRenderFile(pool, storage, row, cfg, log, opts);
    processed++;
  }
  return processed;
}

export interface DocxRenderJobHandle {
  stop: () => void;
}

/** Khởi động vòng lặp poll chuyển đổi DOCX sang PDF trong tiến trình. */
export function startDocxRenderJob(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  cfg: AppConfig,
  log: DocxRenderLogFn = () => undefined
): DocxRenderJobHandle {
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    runDocxRenderJobOnce(pool, storage, cfg, log, 1)
      .catch((err) => log(`docx-render job tick lỗi: ${truncateError(err)}`))
      .finally(() => {
        running = false;
      });
  }, cfg.docxRenderJobIntervalMs);
  timer.unref?.();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
