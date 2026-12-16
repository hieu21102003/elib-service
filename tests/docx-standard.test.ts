import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { LocalDiskStorage } from '../src/storage/local-disk.js';
import type { CurrentUser, DocumentAccessRow, UserRole } from '../src/auth/session.js';
import { visibleInList } from '../src/documents/visibility.js';
import {
  convertDocxToPdf,
  DOCX_MIME,
  LibreOfficeNotAvailableError,
  LibreOfficeTimeoutError,
  PDF_MIME,
  type LibreOfficeRunner,
} from '../src/files/docx-to-pdf.js';
import {
  claimNextDocxRenderJob,
  processDocxRenderFile,
  releaseStaleDocxRenderJobs,
  runDocxRenderJobOnce,
} from '../src/files/docx-render-job.js';
import { claimNextPreviewJob, runPreviewJobOnce } from '../src/previews/job.js';
import { extractPdfTextWithPdfjs } from '../src/previews/pdf-text.js';
import {
  claimNextCodeCheckJob,
  processCodeCheckFile,
  runCodeCheckJobOnce,
} from '../src/standards/code-check-job.js';
import { claimNextTocJob, runTocJobOnce } from '../src/toc/job.js';
import { buildPageLines } from '../src/toc/line-builder.js';
import { detectPrintedTocPages, extractPrintedToc } from '../src/toc/sources/printed-toc.js';
import type { PageProfile, TextRun } from '../src/toc/types.js';

const ADMIN_ID = 'd1111111-1111-4111-8111-111111111111';
const INT_EDITOR_ID = 'd2222222-2222-4222-8222-222222222222';
const INT_VIEWER_ID = 'd3333333-3333-4333-8333-333333333333';

function makeUser(role: UserRole, id: string, userType: CurrentUser['userType']): CurrentUser {
  return {
    id,
    username: null,
    email: `${role}-${id.slice(0, 4)}@congty.vn`,
    role,
    displayName: null,
    userType,
    status: 'active',
    mustChangePassword: false,
  };
}

const USERS = {
  admin: makeUser('admin', ADMIN_ID, 'internal'),
  intEditor: makeUser('editor', INT_EDITOR_ID, 'internal'),
  intViewer: makeUser('viewer', INT_VIEWER_ID, 'internal'),
};

const hashToken = (raw: string) => createHash('sha256').update(raw).digest('hex');

function makeFakeDocxBytes(marker = 'sample'): Buffer {
  const name = Buffer.from('word/document.xml', 'utf8');
  const data = Buffer.from(`<w:document>${marker}</w:document>`, 'utf8');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, name, data]);
}

function buildMultipart(
  fields: Record<string, string>,
  fileBuf: Buffer,
  filename: string,
  mime: string
) {
  const boundary = '----elib-docx-test-boundary';
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8')
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
      'utf8'
    ),
    fileBuf,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  );
  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function buildStandardRenderedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontReg = await doc.embedFont(StandardFonts.Helvetica);

  // Page 1: Cover + standard code
  const p1 = doc.addPage([595, 842]);
  p1.drawText('TCVN 14552-1:2025', { x: 80, y: 740, size: 18, font: fontBold });
  p1.drawText('Railway applications - Concrete sleepers', { x: 80, y: 700, size: 12, font: fontReg });

  // Pages 2..7: Body clauses (6 pages so total = 8 pages with TOC at end -> preview = 2 pages)
  const sections = [
    { page: 2, heading: '1 Scope', body: 'This standard specifies requirements for railway sleepers.' },
    { page: 3, heading: '2 Normative references', body: 'Referenced documents are indispensable for application.' },
    { page: 4, heading: '3 Terms and definitions', body: 'Definitions used throughout this railway standard.' },
    { page: 5, heading: '4 Design requirements', body: 'General structural design criteria and load factors.' },
    { page: 6, heading: '5 Testing methods', body: 'Laboratory and field verification test procedures.' },
    { page: 7, heading: '6 Marking and inspection', body: 'Product marking rules and batch acceptance checks.' },
  ];
  for (const sec of sections) {
    const p = doc.addPage([595, 842]);
    p.drawText(sec.heading, { x: 60, y: 760, size: 14, font: fontBold });
    p.drawText(sec.body, { x: 60, y: 725, size: 11, font: fontReg });
    p.drawText(String(sec.page - 1), { x: 290, y: 40, size: 10, font: fontReg });
  }

  // Page 8: Table of contents placed at the bottom/end of the DOCX
  const p8 = doc.addPage([595, 842]);
  p8.drawText('MUC LUC', { x: 60, y: 770, size: 15, font: fontBold });
  const tocLines = [
    '1 Scope ................................................ 1',
    '2 Normative references ................................. 2',
    '3 Terms and definitions ................................ 3',
    '4 Design requirements .................................. 4',
    '5 Testing methods ...................................... 5',
    '6 Marking and inspection ............................... 6',
  ];
  tocLines.forEach((line, idx) => {
    p8.drawText(line, { x: 60, y: 735 - idx * 20, size: 11, font: fontReg });
  });

  return Buffer.from(await doc.save());
}

type Row = Record<string, unknown>;

class FakeDocxPool {
  tokens = new Map<string, CurrentUser>();
  documents = new Map<string, Row>();
  files = new Map<string, Row>();
  tocs = new Map<string, Row>();
  standards = new Map<string, Row>();

  addUser(user: CurrentUser): string {
    const raw = `token-${user.id}`;
    this.tokens.set(hashToken(raw), user);
    return raw;
  }

  reset(): void {
    this.documents.clear();
    this.files.clear();
    this.tocs.clear();
    this.standards.clear();
  }

  private filesOf(docId: string): Row[] {
    return [...this.files.values()]
      .filter((f) => f.document_id === docId)
      .sort((a, b) => {
        const byVersion = Number(b.version) - Number(a.version);
        if (byVersion !== 0) return byVersion;
        return String(b.created_at).localeCompare(String(a.created_at));
      });
  }

  private currentFileOf(doc: Row): Row | null {
    const files = this.filesOf(String(doc.id));
    return files.find((f) => f.id === doc.current_file_id) ?? files[0] ?? null;
  }

  private userFromVisParams(params: unknown[]): CurrentUser | null {
    const [uid, role, userType] = params;
    if (!uid) return null;
    return {
      id: String(uid),
      username: null,
      email: 'u@congty.vn',
      role: role as UserRole,
      displayName: null,
      userType: (userType as CurrentUser['userType']) ?? null,
      status: 'active',
      mustChangePassword: false,
    };
  }

  private buildPublicTocRow(doc: Row, f: Row | null): Row {
    const toc = f ? this.tocs.get(String(f.id)) : undefined;
    return {
      doc_id: doc.id,
      status: doc.status,
      visibility: doc.visibility,
      standard_id: doc.standard_id ?? null,
      current_file_id: doc.current_file_id ?? null,
      created_by: doc.created_by,
      file_id: f?.id ?? null,
      version: f?.version ?? null,
      version_label: f?.version_label ?? null,
      uploaded_by: f?.uploaded_by ?? null,
      uploaded_at: f?.uploaded_at ?? null,
      mime_type: f?.mime_type ?? null,
      render_status: f?.render_status ?? null,
      rendered_pdf_path: f?.rendered_pdf_path ?? null,
      page_count: f?.page_count ?? null,
      preview_pages: f?.preview_pages ?? null,
      toc_file_id: toc?.file_id ?? null,
      job_status: toc?.job_status ?? null,
      auto_status: toc?.auto_status ?? null,
      auto_strategy: toc?.auto_strategy ?? null,
      auto_flags: (toc?.auto_flags as string[] | undefined) ?? [],
      auto_payload: toc?.auto_payload ?? null,
      algorithm_version: toc?.algorithm_version ?? null,
      manual_override: toc?.manual_override ?? null,
      manual_payload: toc?.manual_payload ?? null,
    };
  }

  private buildAdminTocRow(f: Row): Row {
    const doc = this.documents.get(String(f.document_id))!;
    const std = doc.standard_id ? this.standards.get(String(doc.standard_id)) : undefined;
    const toc = this.tocs.get(String(f.id));
    return {
      file_id: f.id,
      document_id: f.document_id,
      standard_id: doc.standard_id ?? null,
      current_file_id: doc.current_file_id ?? null,
      document_title: doc.title,
      is_current_version: doc.current_file_id === f.id,
      standard_code_display: std?.code_display ?? null,
      version: f.version,
      version_label: f.version_label ?? null,
      uploaded_by: f.uploaded_by ?? null,
      uploaded_at: f.uploaded_at ?? null,
      original_filename: f.original_filename,
      mime_type: f.mime_type,
      render_status: f.render_status ?? null,
      rendered_pdf_path: f.rendered_pdf_path ?? null,
      page_count: f.page_count ?? null,
      toc_file_id: toc?.file_id ?? null,
      job_status: toc?.job_status ?? null,
      attempts: toc?.attempts ?? 0,
      locked_at: toc?.locked_at ?? null,
      last_error: toc?.last_error ?? null,
      auto_status: toc?.auto_status ?? null,
      auto_strategy: toc?.auto_strategy ?? null,
      auto_flags: (toc?.auto_flags as string[] | undefined) ?? [],
      auto_payload: toc?.auto_payload ?? null,
      algorithm_version: toc?.algorithm_version ?? null,
      extracted_at: toc?.extracted_at ?? null,
      manual_override: toc?.manual_override ?? false,
      manual_payload: toc?.manual_payload ?? null,
      manual_updated_by: toc?.manual_updated_by ?? null,
      manual_updated_at: toc?.manual_updated_at ?? null,
    };
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount?: number }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };

    if (s.includes('FROM sessions')) {
      const user = this.tokens.get(String(params[0]));
      return {
        rows: user
          ? [
              {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role,
                display_name: user.displayName,
                status: user.status,
                user_type: user.userType,
                must_change_password: user.mustChangePassword,
              },
            ]
          : [],
      };
    }

    if (s.includes('SELECT id FROM categories WHERE id')) return { rows: [] };

    if (s.includes('WHERE f.checksum_sha256 = $1')) {
      const file = [...this.files.values()].find((f) => f.checksum_sha256 === params[0]);
      if (!file) return { rows: [] };
      const doc = this.documents.get(String(file.document_id));
      return {
        rows: [{ document_id: file.document_id, title: doc?.title ?? '', file_id: file.id }],
      };
    }

    if (s.includes('FROM standards') && s.includes('ANY($1)')) {
      const candidates = params[0] as string[];
      const primary = String(params[1]);
      const all = [...this.standards.values()];
      const found =
        all.find((r) => r.normalized_code === primary) ??
        all.find((r) => candidates.includes(String(r.normalized_code))) ??
        all.find((r) => candidates.includes(String(r.code_key_raw)));
      return { rows: found ? [{ ...found }] : [] };
    }

    if (s.includes('INSERT INTO standards')) {
      const [
        org, number, part, year, amendment, suffix, normalized_code, base_key,
        code_key_raw, code_display, title_vi, title_en, detail_level,
        parse_confidence, is_amendment, amendment_year, is_draft, needs_review,
      ] = params;
      if ([...this.standards.values()].some((r) => r.normalized_code === normalized_code)) {
        return { rows: [] };
      }
      const now = new Date();
      const row: Row = {
        id: randomUUID(),
        org, number, part, year, amendment, suffix, normalized_code, base_key,
        code_key_raw, code_display, title_vi, title_en, status: 'Unknown',
        detail_level, parse_confidence: parse_confidence === null ? null : String(parse_confidence),
        is_amendment, amendment_year, is_draft, needs_review,
        created_at: now, updated_at: now,
      };
      this.standards.set(String(row.id), row);
      return { rows: [{ ...row }] };
    }

    if (s.includes('UPDATE standards') && s.includes('COALESCE(title_vi')) {
      const row = this.standards.get(String(params[0]));
      if (!row) return { rows: [] };
      row.title_vi = row.title_vi ?? params[1];
      row.title_en = row.title_en ?? params[2];
      row.updated_at = new Date();
      return { rows: [{ ...row }] };
    }

    if (s.includes('FROM documents WHERE standard_id = $1')) {
      const doc = [...this.documents.values()]
        .filter((d) => d.standard_id === params[0])
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
      return { rows: doc ? [{ ...doc }] : [] };
    }

    if (s.includes('MAX(version)')) {
      const files = this.filesOf(String(params[0]));
      return { rows: [{ next_version: (files[0] ? Number(files[0].version) : 0) + 1 }] };
    }

    if (s.includes('SELECT id FROM documents WHERE slug')) {
      const doc = [...this.documents.values()].find((d) => d.slug === params[0]);
      return { rows: doc ? [{ id: doc.id }] : [] };
    }

    if (s.includes('INSERT INTO documents')) {
      const [
        id, title, slug, description, category_id, doc_type, language,
        visibility, status, standard_id, created_by,
      ] = params;
      const now = new Date();
      const row: Row = {
        id, title, slug, description, category_id, doc_type, language,
        visibility, status, price: null, standard_id, current_file_id: null,
        created_by, created_at: now, updated_at: now,
      };
      this.documents.set(String(id), row);
      return { rows: [{ ...row }] };
    }

    if (s.includes('INSERT INTO document_files')) {
      const [
        id, document_id, version, storage_path, original_filename, mime_type,
        file_size, checksum_sha256, preview_status, version_label, uploaded_by,
        code_check_status, render_status,
      ] = params;
      const now = new Date();
      const row: Row = {
        id, document_id, version, storage_path, original_filename, mime_type,
        file_size, checksum_sha256, page_count: null, preview_status,
        preview_path: null, preview_pages: null, preview_locked_at: null, preview_error: null,
        version_label, uploaded_by, uploaded_at: now,
        code_check_status, code_check_locked_at: null, code_checked_at: null, code_check_error: null,
        rendered_pdf_path: null, render_status: render_status ?? null,
        render_locked_at: null, render_error: null, created_at: now,
      };
      this.files.set(String(id), row);
      return { rows: [{ ...row }] };
    }

    if (s.includes('UPDATE documents SET current_file_id = $1, updated_at = now() WHERE id = $2')) {
      const doc = this.documents.get(String(params[1]));
      if (!doc) return { rows: [] };
      doc.current_file_id = params[0];
      doc.updated_at = new Date();
      return { rows: [{ ...doc }] };
    }

    if (s.includes('UPDATE documents SET current_file_id = $1 WHERE id = $2')) {
      const doc = this.documents.get(String(params[1]));
      if (doc) doc.current_file_id = params[0];
      return { rows: [] };
    }

    if (s.includes('INSERT INTO tags') || s.includes('INSERT INTO document_tags')) {
      return { rows: [{ id: randomUUID() }] };
    }

    // Download
    if (s.includes('FROM documents d JOIN document_files f ON f.document_id = d.id WHERE d.id = $1 AND f.id = $2')) {
      const doc = this.documents.get(String(params[0]));
      const f = this.files.get(String(params[1]));
      if (!doc || !f || f.document_id !== doc.id) return { rows: [] };
      return {
        rows: [
          {
            doc_id: doc.id,
            status: doc.status,
            visibility: doc.visibility,
            created_by: doc.created_by,
            file_id: f.id,
            storage_path: f.storage_path,
            original_filename: f.original_filename,
            mime_type: f.mime_type,
            file_size: String(f.file_size),
          },
        ],
      };
    }

    // Preview & view loadDocumentWithLatestFile
    if (s.includes('f.preview_path, f.preview_pages, f.preview_status') && s.includes('WHERE d.id = $1')) {
      const doc = this.documents.get(String(params[0]));
      if (!doc) return { rows: [] };
      const f = this.currentFileOf(doc);
      return {
        rows: [
          {
            doc_id: doc.id,
            status: doc.status,
            visibility: doc.visibility,
            standard_id: doc.standard_id ?? null,
            created_by: doc.created_by,
            file_id: f?.id ?? null,
            version: f?.version ?? null,
            storage_path: f?.storage_path ?? null,
            rendered_pdf_path: f?.rendered_pdf_path ?? null,
            render_status: f?.render_status ?? null,
            original_filename: f?.original_filename ?? null,
            mime_type: f?.mime_type ?? null,
            file_size: f ? String(f.file_size) : null,
            checksum_sha256: f?.checksum_sha256 ?? null,
            page_count: f?.page_count ?? null,
            preview_path: f?.preview_path ?? null,
            preview_pages: f?.preview_pages ?? null,
            preview_status: f?.preview_status ?? null,
          },
        ],
      };
    }

    // DOCX render job SQLs
    if (s.startsWith("UPDATE document_files SET render_status = 'processing'")) {
      const candidates = [...this.files.values()]
        .filter((f) => {
          if (f.render_status !== 'pending') return false;
          const doc = this.documents.get(String(f.document_id));
          return !!doc?.standard_id;
        })
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const file = candidates[0];
      if (!file) return { rows: [] };
      file.render_status = 'processing';
      file.render_locked_at = new Date();
      return {
        rows: [
          {
            id: file.id,
            document_id: file.document_id,
            version: file.version,
            storage_path: file.storage_path,
            mime_type: file.mime_type,
            file_size: file.file_size,
            render_status: file.render_status,
          },
        ],
      };
    }

    if (s.startsWith("UPDATE document_files SET render_status = 'pending'") && !s.includes('WHERE id = $1')) {
      const staleMinutes = Number(params[0]);
      const cutoff = Date.now() - staleMinutes * 60_000;
      let count = 0;
      for (const f of this.files.values()) {
        const lockedAt = f.render_locked_at as Date | null;
        if (f.render_status === 'processing' && lockedAt && lockedAt.getTime() < cutoff) {
          f.render_status = 'pending';
          f.render_locked_at = null;
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (s.includes("SET rendered_pdf_path = $2, render_status = 'ready'")) {
      const f = this.files.get(String(params[0]));
      if (f) {
        f.rendered_pdf_path = params[1];
        f.render_status = 'ready';
        f.render_error = null;
        f.render_locked_at = null;
      }
      return { rows: [], rowCount: f ? 1 : 0 };
    }

    if (s.includes("SET render_status = 'failed'")) {
      const f = this.files.get(String(params[0]));
      const reason = params[1];
      if (f) {
        f.render_status = 'failed';
        f.render_error = reason;
        f.render_locked_at = null;
        if (f.preview_status === 'pending') {
          f.preview_status = 'failed';
          f.preview_error = reason;
        }
        if (f.code_check_status === 'pending') {
          f.code_check_status = 'failed';
          f.code_check_error = reason;
          f.code_checked_at = new Date();
        }
      }
      return { rows: [], rowCount: f ? 1 : 0 };
    }

    if (s.includes("SET render_status = 'pending'") && s.includes('WHERE id = $1')) {
      const f = this.files.get(String(params[0]));
      if (f) {
        f.render_status = 'pending';
        f.render_error = null;
        f.render_locked_at = null;
        if (f.preview_status === 'failed') {
          f.preview_status = 'pending';
          f.preview_error = null;
        }
        if (f.code_check_status === 'failed') {
          f.code_check_status = 'pending';
          f.code_check_error = null;
        }
      }
      return { rows: [], rowCount: f ? 1 : 0 };
    }

    // Preview job SQLs
    if (s.startsWith("UPDATE document_files SET preview_status = 'processing'")) {
      const pending = [...this.files.values()]
        .filter((f) => f.preview_status === 'pending' && (f.render_status == null || f.render_status === 'ready'))
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const row = pending[0];
      if (!row) return { rows: [], rowCount: 0 };
      row.preview_status = 'processing';
      row.preview_locked_at = new Date();
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (s.startsWith("UPDATE document_files SET preview_status = 'pending'")) {
      return { rows: [], rowCount: 0 };
    }

    if (s.includes("SET page_count = $2, preview_pages = $3, preview_path = $4, preview_status = 'ready'")) {
      const f = this.files.get(String(params[0]));
      if (f) {
        f.page_count = params[1];
        f.preview_pages = params[2];
        f.preview_path = params[3];
        f.preview_status = 'ready';
        f.preview_error = null;
        f.preview_locked_at = null;
      }
      return { rows: [], rowCount: 1 };
    }

    if (s.includes("SET preview_status = 'failed'")) {
      const f = this.files.get(String(params[0]));
      if (f) {
        f.preview_status = 'failed';
        f.preview_error = params[1];
        f.preview_locked_at = null;
      }
      return { rows: [], rowCount: 1 };
    }

    // Code check job SQLs
    if (s.includes("SET code_check_status = 'processing'")) {
      const candidates = [...this.files.values()]
        .filter((f) => {
          if (f.code_check_status !== 'pending') return false;
          if (f.render_status != null && f.render_status !== 'ready') return false;
          const doc = this.documents.get(String(f.document_id));
          return !!doc?.standard_id;
        })
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const file = candidates[0];
      if (!file) return { rows: [] };
      file.code_check_status = 'processing';
      file.code_check_locked_at = new Date();
      return {
        rows: [
          {
            id: file.id,
            document_id: file.document_id,
            storage_path: file.storage_path,
            rendered_pdf_path: file.rendered_pdf_path ?? null,
            render_status: file.render_status ?? null,
            mime_type: file.mime_type,
            file_size: file.file_size,
          },
        ],
      };
    }

    if (s.includes("SET code_check_status = 'pending'")) {
      return { rows: [], rowCount: 0 };
    }

    if (s.includes('SELECT s.normalized_code, s.code_key_raw')) {
      const doc = this.documents.get(String(params[0]));
      const std = doc?.standard_id ? this.standards.get(String(doc.standard_id)) : undefined;
      if (!std) return { rows: [] };
      return {
        rows: [
          {
            normalized_code: std.normalized_code,
            code_key_raw: std.code_key_raw,
            base_key: std.base_key,
            code_display: std.code_display,
          },
        ],
      };
    }

    if (s.includes('SET code_check_status = $2')) {
      const file = this.files.get(String(params[0]));
      if (file) {
        file.code_check_status = params[1];
        file.code_check_error = params[2];
        file.code_checked_at = new Date();
        file.code_check_locked_at = null;
      }
      return { rows: [] };
    }

    // TOC SQLs
    if (s.includes('UPDATE document_files SET page_count = $2 WHERE id = $1 AND page_count IS NULL')) {
      const f = this.files.get(String(params[0]));
      if (f && f.page_count === null) f.page_count = params[1];
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO document_file_tocs (file_id, job_status) VALUES')) {
      const fileId = String(params[0]);
      if (!this.tocs.has(fileId)) {
        this.tocs.set(fileId, {
          file_id: fileId,
          job_status: 'pending',
          locked_at: null,
          attempts: 0,
          last_error: null,
          auto_status: null,
          auto_strategy: null,
          auto_flags: [],
          auto_payload: null,
          algorithm_version: null,
          extracted_at: null,
          manual_override: false,
          manual_payload: null,
          manual_updated_by: null,
          manual_updated_at: null,
        });
      }
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO document_file_tocs (file_id, job_status, locked_at, last_error')) {
      const [fileId, jobStatus, lastError, autoStatus, autoStrategy, autoFlags, autoPayloadJson, algoVer] =
        params;
      const existing = this.tocs.get(String(fileId));
      this.tocs.set(String(fileId), {
        file_id: String(fileId),
        job_status: jobStatus,
        locked_at: null,
        attempts: existing?.attempts ?? 0,
        last_error: lastError,
        auto_status: autoStatus,
        auto_strategy: autoStrategy,
        auto_flags: autoFlags ?? [],
        auto_payload: autoPayloadJson ? JSON.parse(String(autoPayloadJson)) : null,
        algorithm_version: algoVer,
        extracted_at: new Date(),
        manual_override: existing?.manual_override ?? false,
        manual_payload: existing?.manual_payload ?? null,
        manual_updated_by: existing?.manual_updated_by ?? null,
        manual_updated_at: existing?.manual_updated_at ?? null,
      });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO document_file_tocs (file_id, job_status, attempts, locked_at')) {
      const fileId = String(params[0]);
      const existing = this.tocs.get(fileId);
      this.tocs.set(fileId, {
        file_id: fileId,
        job_status: 'pending',
        locked_at: null,
        attempts: 0,
        last_error: null,
        auto_status: existing?.auto_status ?? null,
        auto_strategy: existing?.auto_strategy ?? null,
        auto_flags: existing?.auto_flags ?? [],
        auto_payload: existing?.auto_payload ?? null,
        algorithm_version: existing?.algorithm_version ?? null,
        extracted_at: existing?.extracted_at ?? null,
        manual_override: existing?.manual_override ?? false,
        manual_payload: existing?.manual_payload ?? null,
        manual_updated_by: existing?.manual_updated_by ?? null,
        manual_updated_at: existing?.manual_updated_at ?? null,
      });
      return { rows: [] };
    }

    if (s.includes("UPDATE document_file_tocs SET job_status = 'failed'") && s.includes("AND job_status = 'pending'")) {
      const toc = this.tocs.get(String(params[0]));
      if (toc && toc.job_status === 'pending') {
        toc.job_status = 'failed';
        toc.auto_status = 'failed';
        toc.auto_strategy = 'failed';
        toc.last_error = params[1];
        toc.locked_at = null;
      }
      return { rows: [], rowCount: toc ? 1 : 0 };
    }

    if (s.startsWith("UPDATE document_file_tocs SET job_status = 'failed'") ||
        s.startsWith("UPDATE document_file_tocs SET job_status = 'pending'")) {
      return { rows: [], rowCount: 0 };
    }

    if (s.startsWith("UPDATE document_file_tocs t SET job_status = 'processing'")) {
      const candidates = [...this.tocs.values()]
        .filter((t) => {
          if (t.job_status !== 'pending') return false;
          const f = this.files.get(String(t.file_id));
          if (!f) return false;
          return f.render_status == null || f.render_status === 'ready';
        })
        .sort((a, b) => {
          const fa = this.files.get(String(a.file_id))!;
          const fb = this.files.get(String(b.file_id))!;
          return String(fa.created_at).localeCompare(String(fb.created_at));
        });
      const toc = candidates[0];
      if (!toc) return { rows: [] };
      toc.job_status = 'processing';
      toc.locked_at = new Date();
      toc.attempts = Number(toc.attempts ?? 0) + 1;
      const f = this.files.get(String(toc.file_id))!;
      const doc = this.documents.get(String(f.document_id))!;
      return {
        rows: [
          {
            file_id: f.id,
            document_id: f.document_id,
            version: f.version,
            storage_path: f.storage_path,
            rendered_pdf_path: f.rendered_pdf_path ?? null,
            render_status: f.render_status ?? null,
            mime_type: f.mime_type,
            file_size: f.file_size,
            page_count: f.page_count,
            attempts: toc.attempts,
            standard_id: doc.standard_id ?? null,
          },
        ],
      };
    }

    if (s.includes('t.file_id AS toc_file_id') && s.includes('LEFT JOIN LATERAL')) {
      const doc = this.documents.get(String(params[0]));
      if (!doc) return { rows: [] };
      return { rows: [this.buildPublicTocRow(doc, this.currentFileOf(doc))] };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total FROM document_files df')) {
      const rows = [...this.files.values()].filter(
        (f) => f.mime_type === params[0] || (f.mime_type === params[1] && f.render_status != null)
      );
      return { rows: [{ total: rows.length }] };
    }

    if (s.includes('d.title AS document_title') && s.includes('ORDER BY df.uploaded_at DESC')) {
      const rows = [...this.files.values()]
        .filter((f) => f.mime_type === params[0] || (f.mime_type === params[1] && f.render_status != null))
        .map((f) => this.buildAdminTocRow(f));
      return { rows };
    }

    if (s.includes('t.auto_payload') && s.includes('WHERE df.id = $1')) {
      const f = this.files.get(String(params[0]));
      return { rows: f ? [this.buildAdminTocRow(f)] : [] };
    }

    if (s.includes('FROM document_files df') && s.includes('WHERE df.document_id = $1')) {
      return {
        rows: this.filesOf(String(params[0])).map((f) => {
          const toc = this.tocs.get(String(f.id));
          return {
            ...f,
            toc_job_status: toc?.job_status ?? null,
            toc_auto_status: toc?.auto_status ?? null,
            toc_manual_override: toc?.manual_override ?? false,
            toc_algorithm_version: toc?.algorithm_version ?? null,
          };
        }),
      };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS total FROM documents d')) {
      const user = this.userFromVisParams(params);
      const total = [...this.documents.values()].filter((d) =>
        visibleInList(user, d as unknown as DocumentAccessRow)
      ).length;
      return { rows: [{ total }] };
    }

    if (s.includes('FROM documents d') && s.includes('LEFT JOIN document_file_tocs toc')) {
      const user = this.userFromVisParams(params);
      const docs = [...this.documents.values()].filter((d) =>
        visibleInList(user, d as unknown as DocumentAccessRow)
      );
      return {
        rows: docs.map((doc) => {
          const f = this.currentFileOf(doc);
          const toc = f ? this.tocs.get(String(f.id)) : undefined;
          return {
            ...doc,
            file_id: f?.id ?? null,
            file_document_id: f?.document_id ?? null,
            file_version: f?.version ?? null,
            original_filename: f?.original_filename ?? null,
            mime_type: f?.mime_type ?? null,
            file_size: f ? String(f.file_size) : null,
            page_count: f?.page_count ?? null,
            preview_pages: f?.preview_pages ?? null,
            preview_status: f?.preview_status ?? null,
            version_label: f?.version_label ?? null,
            uploaded_by: f?.uploaded_by ?? null,
            uploaded_at: f?.uploaded_at ?? null,
            code_check_status: f?.code_check_status ?? null,
            code_checked_at: f?.code_checked_at ?? null,
            render_status: f?.render_status ?? null,
            file_created_at: f?.created_at ?? null,
            toc_job_status: toc?.job_status ?? null,
            toc_auto_status: toc?.auto_status ?? null,
            toc_manual_override: toc?.manual_override ?? false,
            toc_algorithm_version: toc?.algorithm_version ?? null,
            category_ref_id: null,
            category_name: null,
            tag_names: [],
          };
        }),
      };
    }

    throw new Error(`FakeDocxPool: SQL không hỗ trợ: ${s.slice(0, 140)}`);
  }

  async connect() {
    return { query: this.query.bind(this), release: () => undefined };
  }

  asPool(): pg.Pool {
    return this as unknown as pg.Pool;
  }
}

describe('convertDocxToPdf (unit)', () => {
  let root: string;
  let storage: LocalDiskStorage;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'elib-lo-unit-'));
    storage = new LocalDiskStorage(root);
  });

  afterAll(async () => {
    // Dọn nếu còn sót
  });

  it('truyền đúng tham số LibreOffice (--headless, -env:UserInstallation, --convert-to pdf:writer_pdf_Export) và lưu PDF hợp lệ', async () => {
    const inputPath = path.join(root, 'input.docx');
    await writeFile(inputPath, makeFakeDocxBytes());
    const renderedPdf = await buildStandardRenderedPdf();

    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let seenProfileDir = '';
    let seenOutDir = '';

    const runner: LibreOfficeRunner = async (_bin, args, _timeoutMs, env) => {
      capturedArgs = args;
      capturedEnv = env;
      const outDirIdx = args.indexOf('--outdir');
      seenOutDir = args[outDirIdx + 1];
      const profileArg = args.find((a) => a.startsWith('-env:UserInstallation=')) ?? '';
      seenProfileDir = profileArg.replace('-env:UserInstallation=', '');
      await writeFile(path.join(seenOutDir, 'input.pdf'), renderedPdf);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };

    const destRel = storage.buildRenderedPdfPath('doc-1', 1, 'file-1');
    await convertDocxToPdf(inputPath, storage, destRel, { timeoutMs: 10_000, runner });

    expect(capturedArgs).toContain('--headless');
    expect(capturedArgs).toContain('--convert-to');
    expect(capturedArgs).toContain('pdf:writer_pdf_Export');
    expect(seenProfileDir).toMatch(/^file:\/\//);
    expect(capturedEnv?.HOME).toBeTruthy();
    expect(await storage.exists(destRel)).toBe(true);

    // Thư mục tạm trong os.tmpdir() đã được dọn sạch
    const outExists = await readdir(seenOutDir).catch(() => null);
    expect(outExists).toBeNull();

    await rm(root, { recursive: true, force: true });
  });

  it('ENOENT -> LibreOfficeNotAvailableError; timeout -> LibreOfficeTimeoutError; exitCode != 0 -> ẩn đường dẫn', async () => {
    const inputPath = path.join(root, 'sample.docx');
    await writeFile(inputPath, makeFakeDocxBytes());
    const destRel = storage.buildRenderedPdfPath('doc-1', 1, 'file-1');

    const enoentRunner: LibreOfficeRunner = async () => {
      throw new LibreOfficeNotAvailableError();
    };
    await expect(
      convertDocxToPdf(inputPath, storage, destRel, { timeoutMs: 5000, runner: enoentRunner })
    ).rejects.toBeInstanceOf(LibreOfficeNotAvailableError);

    const timeoutRunner: LibreOfficeRunner = async () => {
      throw new LibreOfficeTimeoutError();
    };
    await expect(
      convertDocxToPdf(inputPath, storage, destRel, { timeoutMs: 5000, runner: timeoutRunner })
    ).rejects.toBeInstanceOf(LibreOfficeTimeoutError);

    const failRunner: LibreOfficeRunner = async (_bin, args) => {
      const outDir = args[args.indexOf('--outdir') + 1];
      return {
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: `Error reading ${inputPath} into ${outDir}`,
      };
    };
    await expect(
      convertDocxToPdf(inputPath, storage, destRel, { timeoutMs: 5000, runner: failRunner })
    ).rejects.toThrow(/<path>/);

    await rm(root, { recursive: true, force: true });
  });
});

describe('docx-render-job & luồng chuẩn DOCX end-to-end (FakePool + storage thật)', () => {
  let root: string;
  let storage: LocalDiskStorage;
  let pool: FakeDocxPool;
  let cfg: AppConfig;
  let app: Awaited<ReturnType<typeof createApp>>;
  let renderedPdfBytes: Buffer;
  const cookies: Record<keyof typeof USERS, string> = {} as Record<keyof typeof USERS, string>;

  const createMockRunner = (pdfBytes: Buffer): LibreOfficeRunner => {
    return async (_bin, args) => {
      const outDir = args[args.indexOf('--outdir') + 1];
      const inputPath = args[args.length - 1];
      const outName = `${path.parse(inputPath).name}.pdf`;
      await writeFile(path.join(outDir, outName), pdfBytes);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'elib-docx-e2e-'));
    storage = new LocalDiskStorage(root);
    pool = new FakeDocxPool();
    cfg = { ...loadConfig(), logLevel: 'silent', previewMaxFileMb: 50, tocMaxFileMb: 50 };
    for (const [k, u] of Object.entries(USERS)) {
      cookies[k as keyof typeof USERS] = `elib_session=${pool.addUser(u)}`;
    }
    renderedPdfBytes = await buildStandardRenderedPdf();
    app = await createApp({ pool: pool.asPool(), storage, config: cfg });
  });

  afterAll(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  beforeEach(() => {
    pool.reset();
  });

  it('unit job: stale lock được nhả lại; lỗi render đánh failed xuống preview/code_check/toc và giữ nguyên manual_override', async () => {
    const docId = randomUUID();
    const fileId = randomUUID();
    const rel = storage.buildOriginalPath(docId, 1, fileId, 'docx');
    const docxBytes = makeFakeDocxBytes('stale-and-fail');
    await storage.saveBytes(docxBytes, rel);

    pool.documents.set(docId, {
      id: docId,
      title: 'TCVN Test',
      slug: 'tcvn-test',
      visibility: 'internal',
      status: 'published',
      standard_id: randomUUID(),
      current_file_id: fileId,
      created_by: ADMIN_ID,
      created_at: new Date(),
      updated_at: new Date(),
    });
    pool.files.set(fileId, {
      id: fileId,
      document_id: docId,
      version: 1,
      storage_path: rel,
      original_filename: 'std.docx',
      mime_type: DOCX_MIME,
      file_size: docxBytes.length,
      page_count: null,
      preview_status: 'pending',
      code_check_status: 'pending',
      render_status: 'processing',
      render_locked_at: new Date(Date.now() - 30 * 60_000),
      rendered_pdf_path: null,
      created_at: new Date(),
    });
    pool.tocs.set(fileId, {
      file_id: fileId,
      job_status: 'pending',
      manual_override: true,
      manual_payload: { schemaVersion: 1, updatedFromAlgorithmVersion: null, note: 'tay', nodes: [] },
    });

    const released = await releaseStaleDocxRenderJobs(pool.asPool(), 15);
    expect(released).toBe(1);
    expect(pool.files.get(fileId)?.render_status).toBe('pending');

    const claimed = await claimNextDocxRenderJob(pool.asPool());
    expect(claimed?.id).toBe(fileId);

    const failRunner: LibreOfficeRunner = async () => ({
      exitCode: 2,
      signal: null,
      stdout: '',
      stderr: 'soffice crash',
    });
    const outcome = await processDocxRenderFile(pool.asPool(), storage, claimed!, cfg, () => undefined, {
      runner: failRunner,
    });
    expect(outcome).toBe('failed');

    const savedFile = pool.files.get(fileId)!;
    expect(savedFile.render_status).toBe('failed');
    expect(savedFile.preview_status).toBe('failed');
    expect(savedFile.code_check_status).toBe('failed');
    const savedToc = pool.tocs.get(fileId)!;
    expect(savedToc.job_status).toBe('failed');
    expect(savedToc.manual_override).toBe(true);
    expect((savedToc.manual_payload as { note: string }).note).toBe('tay');
  });

  it('end-to-end DOCX tiêu chuẩn: upload -> chặn job sau trước khi render -> render -> preview, view, download, code_check, toc & admin', async () => {
    const docxBytes = makeFakeDocxBytes('tcvn-14552-1-2025');
    const stdMp = buildMultipart(
      {
        title: 'TCVN 14552-1:2025',
        standard_code: 'TCVN 14552-1:2025',
        standard_title_vi: 'Tà vẹt bê tông',
        status: 'published',
      },
      docxBytes,
      'tcvn-14552-1-2025.docx',
      DOCX_MIME
    );

    const upRes = await app.inject({
      method: 'POST',
      url: '/api/documents',
      headers: { cookie: cookies.intViewer, 'content-type': stdMp.contentType },
      payload: stdMp.payload,
    });
    expect(upRes.statusCode).toBe(201);
    const upBody = upRes.json();
    const docId = upBody.document.id as string;
    const fileId = upBody.file.id as string;
    expect(upBody.file.mime_type).toBe(DOCX_MIME);
    expect(upBody.file.render_status).toBe('pending');
    expect(upBody.file.preview_status).toBe('pending');
    expect(upBody.file.code_check_status).toBe('pending');
    expect(upBody.file.rendered_pdf_path).toBeUndefined();

    // Upload tài liệu thường bằng .docx (không standard_code): không render
    const regularMp = buildMultipart(
      { title: 'Tài liệu Word thường', status: 'published' },
      makeFakeDocxBytes('regular-docx'),
      'thuong.docx',
      DOCX_MIME
    );
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/documents',
      headers: { cookie: cookies.intEditor, 'content-type': regularMp.contentType },
      payload: regularMp.payload,
    });
    expect(regRes.statusCode).toBe(201);
    expect(regRes.json().file.render_status).toBeNull();
    expect(regRes.json().file.preview_status).toBe('unsupported');
    expect(pool.tocs.has(regRes.json().file.id)).toBe(false);

    // File tiêu chuẩn không phải PDF/DOCX (.txt) -> 400 STANDARD_FILE_MUST_BE_PDF
    const txtMp = buildMultipart(
      { title: 'Sai định dạng', standard_code: 'TCVN 14552-1:2025', status: 'published' },
      Buffer.from('plain text'),
      'note.txt',
      'text/plain'
    );
    const txtRes = await app.inject({
      method: 'POST',
      url: '/api/documents',
      headers: { cookie: cookies.intViewer, 'content-type': txtMp.contentType },
      payload: txtMp.payload,
    });
    expect(txtRes.statusCode).toBe(400);
    expect(txtRes.json().error.code).toBe('STANDARD_FILE_MUST_BE_PDF');

    // Trước khi render xong: các job sau chưa claim được
    expect(await claimNextPreviewJob(pool.asPool())).toBeNull();
    expect(await claimNextCodeCheckJob(pool.asPool())).toBeNull();
    expect(await claimNextTocJob(pool.asPool())).toBeNull();

    // Trước khi render xong: /preview -> 404 PREVIEW_NOT_READY, /view -> 404 VIEW_NOT_READY, /toc -> processing, /download -> DOCX gốc
    const preViewBefore = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/preview`,
      headers: { cookie: cookies.intViewer },
    });
    expect(preViewBefore.statusCode).toBe(404);
    expect(preViewBefore.json().error.code).toBe('PREVIEW_NOT_READY');

    const fullViewBefore = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/view`,
      headers: { cookie: cookies.intViewer },
    });
    expect(fullViewBefore.statusCode).toBe(404);
    expect(fullViewBefore.json().error.code).toBe('VIEW_NOT_READY');

    const tocBefore = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/toc`,
      headers: { cookie: cookies.intViewer },
    });
    expect(tocBefore.statusCode).toBe(200);
    expect(tocBefore.json().state).toBe('processing');

    const dlBefore = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/files/${fileId}/download`,
      headers: { cookie: cookies.intViewer },
    });
    expect(dlBefore.statusCode).toBe(200);
    expect(dlBefore.headers['content-type']).toBe(DOCX_MIME);
    expect(Buffer.compare(dlBefore.rawPayload, docxBytes)).toBe(0);

    // Chạy render job -> chuyển sang ready
    const renderedCount = await runDocxRenderJobOnce(
      pool.asPool(),
      storage,
      cfg,
      () => undefined,
      1,
      { runner: createMockRunner(renderedPdfBytes) }
    );
    expect(renderedCount).toBe(1);
    expect(pool.files.get(fileId)?.render_status).toBe('ready');

    // Chạy tiếp preview, code_check, toc jobs
    expect(await runPreviewJobOnce(pool.asPool(), storage, cfg)).toBe(1);
    expect(await runCodeCheckJobOnce(pool.asPool(), storage, cfg)).toBe(1);
    expect(await runTocJobOnce(pool.asPool(), storage, cfg)).toBe(1);

    // Kiểm tra code_check_status = 'found'
    expect(pool.files.get(fileId)?.code_check_status).toBe('found');

    // /preview trả 200 application/pdf (2 trang đầu)
    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/preview`,
      headers: { cookie: cookies.intViewer },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.headers['content-type']).toContain(PDF_MIME);
    const previewDoc = await PDFDocument.load(previewRes.rawPayload);
    expect(previewDoc.getPageCount()).toBe(2);

    // /view trả 200 application/pdf đúng bytes PDF đã render và đúng Content-Length của PDF (khác size .docx)
    const viewRes = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/view`,
      headers: { cookie: cookies.intViewer },
    });
    expect(viewRes.statusCode).toBe(200);
    expect(viewRes.headers['content-type']).toContain(PDF_MIME);
    expect(viewRes.headers['content-disposition']).toContain('tcvn-14552-1-2025.pdf');
    expect(Number(viewRes.headers['content-length'])).toBe(renderedPdfBytes.length);
    expect(Number(viewRes.headers['content-length'])).not.toBe(docxBytes.length);
    expect(Buffer.compare(viewRes.rawPayload, renderedPdfBytes)).toBe(0);

    // /download vẫn trả nguyên bản .docx gốc
    const dlAfter = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/files/${fileId}/download`,
      headers: { cookie: cookies.intViewer },
    });
    expect(dlAfter.statusCode).toBe(200);
    expect(dlAfter.headers['content-type']).toBe(DOCX_MIME);
    expect(dlAfter.headers['content-disposition']).toContain('tcvn-14552-1-2025.docx');
    expect(Buffer.compare(dlAfter.rawPayload, docxBytes)).toBe(0);

    // /toc trả về cây mục lục đúng trang
    const tocRes = await app.inject({
      method: 'GET',
      url: `/api/documents/${docId}/toc`,
      headers: { cookie: cookies.intViewer },
    });
    expect(tocRes.statusCode).toBe(200);
    const tocJson = tocRes.json();
    expect(tocJson.state).toBe('ready');
    expect(tocJson.displayable).toBe(true);
    expect(tocJson.file.render_status).toBe('ready');
    expect(tocJson.nodes.length).toBeGreaterThanOrEqual(6);
    const scopeNode = tocJson.nodes.find((n: { title: string }) => n.title.includes('Scope'));
    expect(scopeNode?.page_pdf).toBe(2);

    // /api/standards/:code/files & /api/documents trả render_status, không lộ rendered_pdf_path
    const stdFilesRes = await app.inject({
      method: 'GET',
      url: '/api/standards/TCVN%2014552-1:2025/files',
      headers: { cookie: cookies.intViewer },
    });
    expect(stdFilesRes.statusCode).toBe(200);
    expect(stdFilesRes.json().current_file.render_status).toBe('ready');
    expect(stdFilesRes.json().current_file.rendered_pdf_path).toBeUndefined();

    // /api/admin/tocs liệt kê cả DOCX tiêu chuẩn (không liệt kê DOCX thường)
    const adminTocsRes = await app.inject({
      method: 'GET',
      url: '/api/admin/tocs',
      headers: { cookie: cookies.admin },
    });
    expect(adminTocsRes.statusCode).toBe(200);
    const adminIds = adminTocsRes.json().data.map((r: { file_id: string }) => r.file_id);
    expect(adminIds).toContain(fileId);
    expect(adminIds).not.toContain(regRes.json().file.id);

    // /reextract từ chối DOCX thường (400 TOC_UNSUPPORTED_FORMAT)
    const reextractReg = await app.inject({
      method: 'POST',
      url: `/api/admin/files/${regRes.json().file.id}/toc/reextract`,
      headers: { cookie: cookies.admin },
    });
    expect(reextractReg.statusCode).toBe(400);
    expect(reextractReg.json().error.code).toBe('TOC_UNSUPPORTED_FORMAT');

    // Nếu DOCX tiêu chuẩn bị render_status = 'failed', /reextract reset render_status về 'pending' để thử lại
    pool.files.get(fileId)!.render_status = 'failed';
    const reextractStd = await app.inject({
      method: 'POST',
      url: `/api/admin/files/${fileId}/toc/reextract`,
      headers: { cookie: cookies.admin },
    });
    expect(reextractStd.statusCode).toBe(200);
    expect(pool.files.get(fileId)?.render_status).toBe('pending');
  });

  it('code-check fallback qua pdfjs-dist giải mã được PDF và trích xuất chữ qua extractPdfTextWithPdfjs', async () => {
    const pdfjsText = await extractPdfTextWithPdfjs(renderedPdfBytes, 2);
    expect(pdfjsText).toContain('TCVN 14552-1:2025');

    const docId = randomUUID();
    const fileId = randomUUID();
    const docxPath = storage.buildOriginalPath(docId, 1, fileId, 'docx');
    const renderedPath = storage.buildRenderedPdfPath(docId, 1, fileId);
    await storage.saveBytes(makeFakeDocxBytes('cid-test'), docxPath);
    await storage.saveBytes(renderedPdfBytes, renderedPath);
    pool.files.set(fileId, {
      id: fileId,
      document_id: docId,
      storage_path: docxPath,
      rendered_pdf_path: renderedPath,
      render_status: 'ready',
      mime_type: DOCX_MIME,
      file_size: 100,
      code_check_status: 'pending',
    });

    const outcome = await processCodeCheckFile(
      pool.asPool(),
      storage,
      {
        id: fileId,
        document_id: docId,
        storage_path: docxPath,
        rendered_pdf_path: renderedPath,
        render_status: 'ready',
        mime_type: DOCX_MIME,
        file_size: 100,
      },
      {
        normalized_code: 'TCVN14552-1:2025',
        code_key_raw: 'TCVN14552-1:2025',
        base_key: 'TCVN14552-1',
        code_display: 'TCVN 14552-1:2025',
      },
      cfg
    );
    expect(outcome).toBe('found');
    expect(pool.files.get(fileId)?.code_check_status).toBe('found');
  });
});

describe('detectPrintedTocPages — Mục lục dài ở cuối tài liệu (DOCX gõ lại)', () => {
  function makePage(pageNumber: number, linesText: string[]): PageProfile {
    const runs: TextRun[] = linesText.map((text, idx) => ({
      text,
      x: 60,
      xEnd: 500,
      y: 760 - idx * 20,
      width: 440,
      height: 12,
      fontSize: idx === 0 && text === 'MỤC LỤC' ? 14 : 11,
      fontName: 'TimesNewRoman',
      isBold: idx === 0,
    }));
    const { lines, isMultiColumn } = buildPageLines({
      pageNumber,
      pageWidth: 595,
      pageHeight: 842,
      runs,
    });
    return {
      pageNumber,
      width: 595,
      height: 842,
      charCount: linesText.join('').length,
      nonSpaceCharCount: linesText.join('').replace(/\s+/g, '').length,
      quality: 'good',
      qualityScore: 0.98,
      needsOcr: false,
      reasons: [],
      hasImageOps: false,
      isMultiColumn,
      lines,
    };
  }

  it('tìm đủ 8 trang MỤC LỤC ở cuối tài liệu 30 trang (trang 23..30) và ánh xạ đúng số trang thân bài', () => {
    const pages: PageProfile[] = [];
    // Trang 1: Bìa, Trang 2..22: Thân bài (tương ứng trang in 1..21, offset = +1)
    pages.push(makePage(1, ['TCVN 9999:2025', 'Tiêu chuẩn thử nghiệm mục lục cuối sách']));
    for (let p = 2; p <= 22; p++) {
      const num = p - 1;
      pages.push(
        makePage(p, [
          `${num} Chương nội dung số ${num}`,
          `Quy định chi tiết và yêu cầu kỹ thuật của mục ${num}.`,
        ])
      );
    }
    // Trang 23..30 (8 trang cuối): MỤC LỤC (21 mục, trang 23 có 1 mục + heading, các trang 24..29 mỗi trang 3 mục, trang 30 có 2 mục)
    pages.push(
      makePage(23, [
        'MỤC LỤC',
        '1 Chương nội dung số 1 ........................................ 1',
      ])
    );
    let sec = 2;
    for (let p = 24; p <= 30; p++) {
      const count = p === 30 ? 2 : 3;
      const lines: string[] = [];
      for (let k = 0; k < count && sec <= 21; k++) {
        lines.push(`${sec} Chương nội dung số ${sec} ........................................ ${sec}`);
        sec++;
      }
      pages.push(makePage(p, lines));
    }

    const tocPages = detectPrintedTocPages(pages);
    expect(tocPages).toEqual([23, 24, 25, 26, 27, 28, 29, 30]);

    const res = extractPrintedToc(pages, tocPages);
    expect(res.isUsable).toBe(true);
    expect(res.offset.primaryOffset).toBe(1);
    expect(res.nodes.length).toBeGreaterThanOrEqual(21);
    const first = res.nodes.find((n) => n.title.startsWith('1 Chương'));
    const last = res.nodes.find((n) => n.title.startsWith('21 Chương'));
    expect(first?.page_pdf).toBe(2);
    expect(last?.page_pdf).toBe(22);
  });
});
