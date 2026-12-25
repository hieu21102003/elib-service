import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { DOCX_MIME, PDF_MIME } from '../src/files/docx-to-pdf.js';
import {
  callPdfOcrService,
  PdfOcrTimeoutError,
  resolveEffectivePdfPath,
  type PdfOcrRunner,
} from '../src/files/pdf-ocr-client.js';
import {
  processPdfOcrFile,
  runPdfOcrJobOnce,
  type PdfOcrFileRow,
} from '../src/files/pdf-ocr-job.js';
import { LocalDiskStorage } from '../src/storage/local-disk.js';

const tempDirs: string[] = [];

async function makeTempStorage(): Promise<LocalDiskStorage> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elib-pdf-ocr-job-test-'));
  tempDirs.push(dir);
  return new LocalDiskStorage(dir);
}

afterAll(async () => {
  for (const d of tempDirs) {
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeConfig(storageRoot: string, overrides: Record<string, string> = {}) {
  return loadConfig({
    STORAGE_ROOT: storageRoot,
    PDF_OCR_SERVICE_URL: 'http://elib-ocr:8100',
    PDF_OCR_JOB_ENABLED: 'true',
    ...overrides,
  });
}

function makeMockPool(handler: (sql: string, params?: unknown[]) => { rows?: unknown[]; rowCount?: number }) {
  const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    const res = handler(sql, params);
    return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows?.length ?? 0) };
  });
  return { pool: { query } as unknown as pg.Pool, queries };
}

describe('resolveEffectivePdfPath', () => {
  it('prefers rendered_pdf_path for ready DOCX', () => {
    expect(
      resolveEffectivePdfPath({
        mime_type: DOCX_MIME,
        storage_path: 'originals/d1/v1/f1.docx',
        rendered_pdf_path: 'rendered/d1/v1/f1.pdf',
        render_status: 'ready',
      })
    ).toEqual({ pdfPath: 'rendered/d1/v1/f1.pdf', isDerivedPdf: true });
  });

  it('prefers searchable_pdf_path for ready PDF OCR', () => {
    expect(
      resolveEffectivePdfPath({
        mime_type: PDF_MIME,
        storage_path: 'originals/d1/v1/f1.pdf',
        searchable_pdf_path: 'searchable/d1/v1/f1.pdf',
        ocr_status: 'ready',
      })
    ).toEqual({ pdfPath: 'searchable/d1/v1/f1.pdf', isDerivedPdf: true });
  });

  it('falls back to storage_path when OCR is pending, failed, or not_needed', () => {
    for (const status of ['pending', 'processing', 'failed', 'not_needed', null]) {
      expect(
        resolveEffectivePdfPath({
          mime_type: PDF_MIME,
          storage_path: 'originals/d1/v1/f1.pdf',
          searchable_pdf_path: 'searchable/d1/v1/f1.pdf',
          ocr_status: status,
        })
      ).toEqual({ pdfPath: 'originals/d1/v1/f1.pdf', isDerivedPdf: false });
    }
  });
});

describe('processPdfOcrFile', () => {
  const baseRow: PdfOcrFileRow = {
    id: '11111111-1111-4111-8111-111111111111',
    document_id: '22222222-2222-4222-8222-222222222222',
    version: 1,
    storage_path: 'originals/22222222-2222-4222-8222-222222222222/v1/11111111-1111-4111-8111-111111111111.pdf',
    mime_type: PDF_MIME,
    file_size: 1024,
    ocr_status: 'processing',
  };

  it('marks ready, stores searchable_pdf_path, and requeues preview/code_check/toc (respecting manual_override)', async () => {
    const storage = await makeTempStorage();
    const cfg = makeConfig(storage.root);
    const searchableRel = storage.buildSearchablePdfPath(baseRow.document_id, baseRow.version, baseRow.id);
    const { pool, queries } = makeMockPool(() => ({ rowCount: 1 }));

    const runner: PdfOcrRunner = async (_url, req) => {
      expect(req.inputRelPath).toBe(baseRow.storage_path);
      expect(req.outputRelPath).toBe(searchableRel);
      await storage.saveBytes(Buffer.from('%PDF-1.4 searchable'), req.outputRelPath);
      return {
        written: true,
        total_pages: 5,
        ocr_pages: 5,
        skipped_pages: 0,
        total_lines: 120,
        elapsed_s: 2.3,
        device_used: 'cuda:0',
        peak_vram_mb: 310.5,
      };
    };

    const outcome = await processPdfOcrFile(pool, storage, baseRow, cfg, () => undefined, { runner });
    expect(outcome).toBe('ready');

    const updateFile = queries.find((q) => q.sql.includes('UPDATE document_files SET searchable_pdf_path'));
    expect(updateFile).toBeDefined();
    expect(updateFile?.params?.[0]).toBe(baseRow.id);
    expect(updateFile?.params?.[1]).toBe(searchableRel);
    expect(updateFile?.sql).toContain("preview_status = CASE WHEN preview_status IN ('ready', 'failed') THEN 'pending'");
    expect(updateFile?.sql).toContain("code_check_status = CASE WHEN code_check_status IN ('not_found', 'failed') THEN 'pending'");

    const requeueToc = queries.find((q) => q.sql.includes('UPDATE document_file_tocs'));
    expect(requeueToc).toBeDefined();
    expect(requeueToc?.sql).toContain('manual_override = false');
    expect(requeueToc?.sql).toContain("job_status IN ('done', 'failed')");
  });

  it('marks not_needed when sidecar skips writing because PDF already has text', async () => {
    const storage = await makeTempStorage();
    const cfg = makeConfig(storage.root);
    const { pool, queries } = makeMockPool(() => ({ rowCount: 1 }));

    const runner: PdfOcrRunner = async () => ({
      written: false,
      total_pages: 10,
      ocr_pages: 0,
      skipped_pages: 10,
      total_lines: 0,
      elapsed_s: 0.2,
    });

    const outcome = await processPdfOcrFile(pool, storage, baseRow, cfg, () => undefined, { runner });
    expect(outcome).toBe('not_needed');

    const update = queries.find((q) => q.sql.includes("ocr_status = 'not_needed'"));
    expect(update).toBeDefined();
    expect(queries.some((q) => q.sql.includes('UPDATE document_file_tocs'))).toBe(false);
  });

  it('marks only ocr_status failed on service error without failing preview/code_check/toc', async () => {
    const storage = await makeTempStorage();
    const cfg = makeConfig(storage.root);
    const { pool, queries } = makeMockPool(() => ({ rowCount: 1 }));

    const runner: PdfOcrRunner = async () => {
      throw new Error(`OCR connection refused at ${storage.root}/secret`);
    };

    const outcome = await processPdfOcrFile(pool, storage, baseRow, cfg, () => undefined, { runner });
    expect(outcome).toBe('failed');

    const failUpdate = queries.find((q) => q.sql.includes("ocr_status = 'failed'"));
    expect(failUpdate).toBeDefined();
    expect(String(failUpdate?.params?.[1])).toContain('<storage>');
    expect(String(failUpdate?.params?.[1])).not.toContain(storage.root);
    expect(queries.some((q) => q.sql.includes('preview_status'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('UPDATE document_file_tocs'))).toBe(false);
  });

  it('runPdfOcrJobOnce releases stale jobs and claims pending PDF sequentially', async () => {
    const storage = await makeTempStorage();
    const cfg = makeConfig(storage.root);
    const searchableRel = storage.buildSearchablePdfPath(baseRow.document_id, baseRow.version, baseRow.id);
    let claimed = false;

    const { pool, queries } = makeMockPool((sql) => {
      if (sql.includes("WHERE ocr_status = 'processing'")) return { rowCount: 0 };
      if (sql.includes('FOR UPDATE OF df SKIP LOCKED')) {
        if (claimed) return { rows: [] };
        claimed = true;
        return { rows: [{ ...baseRow, ocr_status: 'processing' }] };
      }
      return { rowCount: 1 };
    });

    const runner: PdfOcrRunner = async (_url, req) => {
      await storage.saveBytes(Buffer.from('%PDF-1.4 searchable'), req.outputRelPath);
      return {
        written: true,
        total_pages: 1,
        ocr_pages: 1,
        skipped_pages: 0,
        total_lines: 5,
        elapsed_s: 0.5,
      };
    };

    const processed = await runPdfOcrJobOnce(pool, storage, cfg, () => undefined, 2, { runner });
    expect(processed).toBe(1);
    expect(queries.some((q) => q.sql.includes('FOR UPDATE OF df SKIP LOCKED'))).toBe(true);
    expect(await storage.exists(searchableRel)).toBe(true);
  });
});

describe('GET /api/documents/:id/view searchable PDF preference', () => {
  it('streams searchable_pdf_path when ocr_status is ready, otherwise original storage_path', async () => {
    const storage = await makeTempStorage();
    const docId = '33333333-3333-4333-8333-333333333333';
    const fileId = '44444444-4444-4444-8444-444444444444';
    const adminId = '55555555-5555-4555-8555-555555555555';
    const origRel = storage.buildOriginalPath(docId, 1, fileId, 'pdf');
    const searchRel = storage.buildSearchablePdfPath(docId, 1, fileId);
    const origAbs = storage.resolvePath(origRel);
    const searchAbs = storage.resolvePath(searchRel);
    await storage.saveBytes(Buffer.from('%PDF-ORIG%'), origRel);
    await storage.saveBytes(Buffer.from('%PDF-SEARCHABLE-TEXT%'), searchRel);
    // Sanity check files exist
    await writeFile(origAbs, Buffer.from('%PDF-ORIG%'));
    await writeFile(searchAbs, Buffer.from('%PDF-SEARCHABLE-TEXT%'));

    let currentOcrStatus: string = 'ready';
    const { pool } = makeMockPool((sql) => {
      if (sql.includes('FROM sessions') || sql.includes('FROM users')) {
        return {
          rows: [
            {
              id: adminId,
              email: 'admin@test.local',
              display_name: 'Admin',
              role: 'admin',
              user_type: 'internal',
              status: 'active',
              must_change_password: false,
            },
          ],
        };
      }
      if (sql.includes('FROM documents d')) {
        return {
          rows: [
            {
              doc_id: docId,
              status: 'published',
              visibility: 'public',
              standard_id: null,
              created_by: adminId,
              file_id: fileId,
              version: 1,
              storage_path: origRel,
              rendered_pdf_path: null,
              render_status: null,
              searchable_pdf_path: searchRel,
              ocr_status: currentOcrStatus,
              original_filename: 'scan.pdf',
              mime_type: PDF_MIME,
              file_size: String(Buffer.byteLength('%PDF-ORIG%')),
              checksum_sha256: 'abc',
              page_count: 1,
              preview_path: null,
              preview_pages: null,
              preview_status: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const cfg = makeConfig(storage.root);
    const app = await createApp({ pool, storage, config: cfg });
    try {
      const readyRes = await app.inject({
        method: 'GET',
        url: `/api/documents/${docId}/view`,
        cookies: { elib_session: 'dummy-token' },
      });
      expect(readyRes.statusCode).toBe(200);
      expect(readyRes.body).toBe('%PDF-SEARCHABLE-TEXT%');

      currentOcrStatus = 'pending';
      const pendingRes = await app.inject({
        method: 'GET',
        url: `/api/documents/${docId}/view`,
        cookies: { elib_session: 'dummy-token' },
      });
      expect(pendingRes.statusCode).toBe(200);
      expect(pendingRes.body).toBe('%PDF-ORIG%');
    } finally {
      await app.close();
    }
  });
});

describe('callPdfOcrService', () => {
  it('posts expected JSON payload, parses 200 response, maps non-2xx errors, and enforces timeoutMs', async () => {
    let lastBody: Record<string, unknown> | null = null;
    let mode: 'ok' | 'slow' | 'error' = 'ok';
    let slowTimer: NodeJS.Timeout | null = null;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (chunks.length > 0) {
          lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        }
        if (mode === 'slow') {
          slowTimer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ written: true, total_pages: 1, ocr_pages: 1, skipped_pages: 0, total_lines: 1, elapsed_s: 0.2 }));
            }
          }, 250);
          return;
        }
        if (mode === 'error') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'boom' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            written: true,
            total_pages: 154,
            ocr_pages: 154,
            skipped_pages: 0,
            total_lines: 4200,
            elapsed_s: 360.5,
            peak_vram_mb: 320.2,
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const ok = await callPdfOcrService(
        baseUrl,
        {
          inputRelPath: 'originals/d1/v1/f1.pdf',
          outputRelPath: 'searchable/d1/v1/f1.pdf',
          dpi: 220,
          cleanDotLeaders: true,
        },
        5000
      );
      expect(lastBody).toEqual({
        input_rel_path: 'originals/d1/v1/f1.pdf',
        output_rel_path: 'searchable/d1/v1/f1.pdf',
        dpi: 220,
        clean_dot_leaders: true,
      });
      expect(ok.written).toBe(true);
      expect(ok.ocr_pages).toBe(154);
      expect(ok.peak_vram_mb).toBe(320.2);

      mode = 'slow';
      await expect(
        callPdfOcrService(
          baseUrl,
          {
            inputRelPath: 'originals/d1/v1/f1.pdf',
            outputRelPath: 'searchable/d1/v1/f1.pdf',
          },
          50
        )
      ).rejects.toBeInstanceOf(PdfOcrTimeoutError);

      mode = 'error';
      await expect(
        callPdfOcrService(
          baseUrl,
          {
            inputRelPath: 'originals/d1/v1/f1.pdf',
            outputRelPath: 'searchable/d1/v1/f1.pdf',
          },
          5000
        )
      ).rejects.toThrow('boom');
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
