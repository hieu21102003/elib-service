import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { CurrentUser, UserRole } from '../src/auth/session.js';
import { SESSION_COOKIE } from '../src/auth/session.js';
import { FakeLlmClient } from '../src/legal/chat.js';
import { DeterministicFakeEmbedder } from '../src/legal/embeddings.js';
import { canAccessStandardContent, type StandardAccessGrantRow } from '../src/standards/access.js';
import { parseEmbedStandardsArgs } from '../src/scripts/embed-standards.js';
import {
  parseStandardsEvalArgs,
  parseStandardsEvalYaml,
  scoreStandardsEvalRun
} from '../src/scripts/standards-eval.js';
import {
  assertPaidTierConfirmed,
  buildStandardChunkEmbedText,
  computeEmbedTextSha256,
  createStandardsGeminiEmbedderFromEnv,
  DEFAULT_STANDARDS_EMBED_DIM,
  embedStandardChunks,
  estimateStandardEmbedTokens
} from '../src/standards/rag/embed.js';
import {
  buildStandardsContextPrompt,
  chatStandards,
  createStandardsGeminiChatClientFromEnv,
  parseStandardsChatConfig,
  verifyStandardCitations
} from '../src/standards/rag/chat.js';
import {
  clearStandardDfCache,
  detectStandardOverviewIntent,
  detectStandardScopeIntent,
  retrieveStandards
} from '../src/standards/rag/retrieve.js';
import { listActivePipelineVersions } from '../src/standards/rag/pipeline-version.js';

const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const INT_ID = '44444444-4444-4444-8444-444444444444';
const EXT_GRANTED_ID = '55555555-5555-4555-8555-555555555555';
const EXT_NO_GRANT_ID = '66666666-6666-4666-8666-666666666666';
const DISABLED_ID = '77777777-7777-4777-8777-777777777777';

const hashToken = (raw: string) => createHash('sha256').update(raw).digest('hex');

function makeUser(
  role: UserRole,
  id: string,
  userType: CurrentUser['userType'],
  status: CurrentUser['status'] = 'active'
): CurrentUser {
  return {
    id,
    username: `u_${id.slice(0, 6)}`,
    email: `${id.slice(0, 4)}@congty.vn`,
    role,
    displayName: null,
    userType,
    status,
    mustChangePassword: false
  };
}

interface FakeStdRow {
  id: string;
  org: string | null;
  number: string | null;
  part: string | null;
  year: number | null;
  amendment: string | null;
  suffix: string | null;
  normalized_code: string;
  base_key: string;
  code_key_raw: string | null;
  code_display: string;
  title_vi: string | null;
  title_en: string | null;
  status: 'Active' | 'Withdrawn' | 'Unknown';
  issued_date: string | null;
  effective_date: string | null;
  ics: string | null;
  detail_level: 'stub' | 'summary' | 'full' | 'manual';
  parse_confidence: string;
  is_amendment: boolean;
  amendment_year: number | null;
  is_draft: boolean;
  needs_review: boolean;
  distribution_scope: 'internal_only' | 'restricted_external' | 'public';
  status_source: string | null;
  status_verified_at: Date | null;
  last_verified_at: Date;
  created_at: Date;
  updated_at: Date;
}

interface FakeSectionRow {
  id: string;
  standard_id: string;
  section_key: string;
  clause_no: string | null;
  title: string;
  heading_path: string;
  section_role: 'main' | 'annex' | 'commentary' | 'foreword' | 'other';
  pipeline_version: string;
}

interface FakeChunkRow {
  id: number;
  standard_id: string;
  section_id: string | null;
  chunk_key: string;
  position: number;
  chunk_type: 'text' | 'table' | 'formula' | 'figure_caption';
  section_role: 'main' | 'annex' | 'commentary' | 'foreword' | 'other';
  heading_path: string;
  content: string;
  token_count: number;
  pdf_page_start: number;
  pdf_page_end: number;
  printed_page_label: string | null;
  pipeline_version: string;
}

interface FakeEmbeddingRow {
  chunk_id: number;
  embedding_model_id: string;
  embedding_dim: number;
  embedding: number[];
  embed_text_sha256: string;
}

interface FakeRelationRow {
  id: string;
  from_id: string;
  to_id: string | null;
  to_code_raw: string;
  to_norm: string;
  relation_type: 'replaces' | 'amends' | 'corrigendum' | 'equivalent' | 'cites';
  source: string | null;
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function parseVectorLiteral(lit: string): number[] {
  return lit
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((x) => Number.parseFloat(x));
}

class StandardsRagFakePool {
  tokens = new Map<string, CurrentUser>();
  standards: FakeStdRow[] = [];
  sections: FakeSectionRow[] = [];
  chunks: FakeChunkRow[] = [];
  jobs: Array<{
    id: string;
    standard_id: string;
    pipeline_version: string;
    status: string;
    finished_at: Date;
    created_at: Date;
  }> = [];
  activePipelines = new Map<string, { standard_id: string; pipeline_version: string; job_id: string | null }>();
  embeddings: FakeEmbeddingRow[] = [];
  grants: StandardAccessGrantRow[] = [];
  relations: FakeRelationRow[] = [];
  chatLogs: Array<Record<string, unknown>> = [];
  sqlHistory: string[] = [];
  private nextChunkId = 1;
  private nextLogId = 1;

  addSessionUser(user: CurrentUser): string {
    const raw = `tok-${user.id}`;
    this.tokens.set(hashToken(raw), user);
    return raw;
  }

  addStandard(overrides: Partial<FakeStdRow> & Pick<FakeStdRow, 'normalized_code' | 'base_key' | 'code_display'>): FakeStdRow {
    const now = new Date('2026-12-09T00:00:00Z');
    const row: FakeStdRow = {
      id: randomUUID(),
      org: 'TCVN',
      number: '14575',
      part: null,
      year: 2025,
      amendment: null,
      suffix: null,
      code_key_raw: overrides.normalized_code,
      title_vi: 'Tiêu chuẩn thử nghiệm',
      title_en: null,
      status: 'Active',
      issued_date: null,
      effective_date: null,
      ics: null,
      detail_level: 'summary',
      parse_confidence: '0.95',
      is_amendment: false,
      amendment_year: null,
      is_draft: false,
      needs_review: false,
      distribution_scope: 'internal_only',
      status_source: null,
      status_verified_at: null,
      last_verified_at: now,
      created_at: now,
      updated_at: now,
      ...overrides
    };
    this.standards.push(row);
    return row;
  }

  addSectionAndChunk(input: {
    standardId: string;
    pipelineVersion: string;
    clauseNo: string | null;
    sectionTitle: string;
    headingPath: string;
    sectionRole?: 'main' | 'annex';
    chunkKey: string;
    content: string;
    pdfPageStart: number;
    pdfPageEnd?: number;
    printedPageLabel?: string | null;
    position?: number;
  }): { section: FakeSectionRow; chunk: FakeChunkRow } {
    const section: FakeSectionRow = {
      id: randomUUID(),
      standard_id: input.standardId,
      section_key: `${input.sectionRole ?? 'main'}:${input.clauseNo ?? '0'}#${this.nextChunkId}`,
      clause_no: input.clauseNo,
      title: input.sectionTitle,
      heading_path: input.headingPath,
      section_role: input.sectionRole ?? 'main',
      pipeline_version: input.pipelineVersion
    };
    this.sections.push(section);
    const chunk: FakeChunkRow = {
      id: this.nextChunkId++,
      standard_id: input.standardId,
      section_id: section.id,
      chunk_key: input.chunkKey,
      position: input.position ?? 0,
      chunk_type: 'text',
      section_role: input.sectionRole ?? 'main',
      heading_path: input.headingPath,
      content: input.content,
      token_count: Math.ceil((input.headingPath.length + input.content.length) / 3.5),
      pdf_page_start: input.pdfPageStart,
      pdf_page_end: input.pdfPageEnd ?? input.pdfPageStart,
      printed_page_label: input.printedPageLabel ?? null,
      pipeline_version: input.pipelineVersion
    };
    this.chunks.push(chunk);
    return { section, chunk };
  }

  private resolveActiveVersion(stdId: string): string | null {
    const ap = this.activePipelines.get(stdId);
    if (ap) return ap.pipeline_version;
    const autoJobs = this.jobs
      .filter(
        (j) =>
          j.standard_id === stdId &&
          j.status === 'auto_ingested' &&
          this.chunks.some((c) => c.standard_id === stdId && c.pipeline_version === j.pipeline_version)
      )
      .sort((a, b) => b.finished_at.getTime() - a.finished_at.getTime());
    return autoJobs[0]?.pipeline_version ?? null;
  }

  private userFromAccessParams(params: unknown[]): CurrentUser | null {
    const uid = params[0] as string | null;
    if (!uid) return null;
    return makeUser(
      (params[1] as UserRole | null) ?? 'viewer',
      uid,
      (params[2] as CurrentUser['userType']) ?? null,
      'active'
    );
  }

  private isStdAccessible(std: FakeStdRow, params: unknown[]): boolean {
    const user = this.userFromAccessParams(params);
    return canAccessStandardContent(
      user,
      { id: std.id, base_key: std.base_key, detail_level: std.detail_level, distribution_scope: std.distribution_scope },
      this.grants,
      [],
      {}
    );
  }

  private buildChunkViewRow(c: FakeChunkRow, s: FakeStdRow, sec?: FakeSectionRow) {
    return {
      chunk_id: c.id,
      standard_id: s.id,
      normalized_code: s.normalized_code,
      base_key: s.base_key,
      code_display: s.code_display,
      title_vi: s.title_vi,
      title_en: s.title_en,
      year: s.year,
      section_clause: sec?.clause_no ?? null,
      section_title: sec?.title ?? null,
      chunk_key: c.chunk_key,
      position: c.position,
      chunk_type: c.chunk_type,
      section_role: c.section_role,
      heading_path: c.heading_path,
      content: c.content,
      token_count: c.token_count,
      pdf_page_start: c.pdf_page_start,
      pdf_page_end: c.pdf_page_end,
      printed_page_label: c.printed_page_label,
      pipeline_version: c.pipeline_version
    };
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    this.sqlHistory.push(s);

    if (s.includes('FROM sessions')) {
      const u = this.tokens.get(String(params[0]));
      return {
        rows: u
          ? [{
              id: u.id,
              username: u.username,
              email: u.email,
              role: u.role,
              display_name: u.displayName,
              status: u.status,
              user_type: u.userType,
              must_change_password: u.mustChangePassword
            }]
          : [],
        rowCount: u ? 1 : 0
      };
    }

    if (s.includes("WHERE c.relname = 'standard_chunk_embeddings'")) {
      return { rows: [{ col_type: `vector(${DEFAULT_STANDARDS_EMBED_DIM})` }], rowCount: 1 };
    }

    if (s.includes('FROM standard_active_pipelines ap') && s.includes('fallback_pv')) {
      const rows = this.standards.map((std) => {
        const ap = this.activePipelines.get(std.id)?.pipeline_version ?? null;
        const fbJobs = this.jobs
          .filter(
            (j) =>
              j.standard_id === std.id &&
              j.status === 'auto_ingested' &&
              this.chunks.some((c) => c.standard_id === std.id && c.pipeline_version === j.pipeline_version)
          )
          .sort((a, b) => b.finished_at.getTime() - a.finished_at.getTime());
        return {
          standard_id: std.id,
          normalized_code: std.normalized_code,
          active_pv: ap,
          fallback_pv: fbJobs[0]?.pipeline_version ?? null
        };
      });
      return { rows, rowCount: rows.length };
    }

    if (s.includes('LEFT JOIN standard_chunk_embeddings e')) {
      const model = String(params[0]);
      const rows = this.chunks
        .map((c) => {
          const std = this.standards.find((x) => x.id === c.standard_id);
          if (!std || std.detail_level === 'stub') return null;
          if (this.resolveActiveVersion(std.id) !== c.pipeline_version) return null;
          const emb = this.embeddings.find((e) => e.chunk_id === c.id && e.embedding_model_id === model);
          return {
            chunk_id: c.id,
            standard_id: std.id,
            normalized_code: std.normalized_code,
            chunk_key: c.chunk_key,
            heading_path: c.heading_path,
            content: c.content,
            token_count: c.token_count,
            pipeline_version: c.pipeline_version,
            existing_sha256: emb?.embed_text_sha256 ?? null,
            existing_dim: emb?.embedding_dim ?? null
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
      return { rows, rowCount: rows.length };
    }

    if (s.startsWith('INSERT INTO standard_chunk_embeddings')) {
      const [chunkId, modelId, dim, vecStr, sha] = params;
      const vec = parseVectorLiteral(String(vecStr));
      const idx = this.embeddings.findIndex(
        (e) => e.chunk_id === Number(chunkId) && e.embedding_model_id === String(modelId)
      );
      const row: FakeEmbeddingRow = {
        chunk_id: Number(chunkId),
        embedding_model_id: String(modelId),
        embedding_dim: Number(dim),
        embedding: vec,
        embed_text_sha256: String(sha)
      };
      if (idx >= 0) this.embeddings[idx] = row;
      else this.embeddings.push(row);
      return { rows: [], rowCount: 1 };
    }

    if (s.includes('FROM standards s LEFT JOIN standard_active_pipelines ap')) {
      const rows = this.standards
        .filter((std) => this.isStdAccessible(std, params))
        .map((std) => ({
          ...std,
          active_pipeline_version: this.resolveActiveVersion(std.id)
        }));
      return { rows, rowCount: rows.length };
    }

    if (s.includes('FROM standard_relations r')) {
      const sid = String(params[0]);
      const rows = this.relations
        .filter((r) => r.from_id === sid || r.to_id === sid)
        .map((r) => {
          const isIncoming = r.to_id === sid;
          const otherId = isIncoming ? r.from_id : r.to_id;
          const other = otherId ? this.standards.find((st) => st.id === otherId) : undefined;
          return {
            id: r.id,
            direction: isIncoming ? 'incoming' : 'outgoing',
            type: r.relation_type,
            from_id: r.from_id,
            to_id: r.to_id,
            to_code_raw: r.to_code_raw,
            to_norm: r.to_norm,
            source: r.source,
            other_normalized_code: other?.normalized_code ?? null,
            other_code_display: other?.code_display ?? null,
            other_title_vi: other?.title_vi ?? null,
            other_status: other?.status ?? null,
            other_detail_level: other?.detail_level ?? null
          };
        });
      return { rows, rowCount: rows.length };
    }

    if (s.includes('AND s.id = $4::uuid AND sec.clause_no IS NOT NULL')) {
      const stdId = String(params[3]);
      const clauseUpper = String(params[4]).toUpperCase();
      const rows = this.chunks
        .filter((c) => {
          if (c.standard_id !== stdId) return false;
          const std = this.standards.find((x) => x.id === c.standard_id);
          if (!std || !this.isStdAccessible(std, params)) return false;
          if (this.resolveActiveVersion(std.id) !== c.pipeline_version) return false;
          const sec = this.sections.find((sc) => sc.id === c.section_id);
          const cno = (sec?.clause_no ?? '').toUpperCase();
          return cno === clauseUpper || cno.startsWith(`${clauseUpper}.`);
        })
        .map((c) => {
          const std = this.standards.find((x) => x.id === c.standard_id)!;
          const sec = this.sections.find((sc) => sc.id === c.section_id);
          return this.buildChunkViewRow(c, std, sec);
        });
      return { rows, rowCount: rows.length };
    }

    if (s.includes('SELECT DISTINCT sec.clause_no FROM standard_sections sec')) {
      const stdId = String(params[3]);
      const set = new Set<string>();
      for (const c of this.chunks) {
        if (c.standard_id !== stdId) continue;
        const std = this.standards.find((x) => x.id === c.standard_id);
        if (!std || !this.isStdAccessible(std, params)) continue;
        if (this.resolveActiveVersion(std.id) !== c.pipeline_version) continue;
        const sec = this.sections.find((sc) => sc.id === c.section_id);
        if (sec?.clause_no) set.add(sec.clause_no);
      }
      return { rows: [...set].map((clause_no) => ({ clause_no })), rowCount: set.size };
    }

    if (s.includes('FROM standard_chunk_embeddings e JOIN standard_chunks c')) {
      const model = String(params[3]);
      const qVec = parseVectorLiteral(String(params[4]));
      const limit = Number(params[5] ?? 30);
      const onlyStdId = s.includes('s.id = $7::uuid') ? String(params[6]) : null;
      const scored = this.embeddings
        .filter((e) => e.embedding_model_id === model)
        .map((e) => {
          const c = this.chunks.find((ch) => ch.id === e.chunk_id);
          if (!c) return null;
          const std = this.standards.find((x) => x.id === c.standard_id);
          if (!std || !this.isStdAccessible(std, params)) return null;
          if (onlyStdId && std.id !== onlyStdId) return null;
          if (this.resolveActiveVersion(std.id) !== c.pipeline_version) return null;
          const sec = this.sections.find((sc) => sc.id === c.section_id);
          const sim = cosineSimilarity(e.embedding, qVec);
          return { ...this.buildChunkViewRow(c, std, sec), score: sim };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .sort((a, b) => Number(b.score) - Number(a.score))
        .slice(0, limit);
      return { rows: scored, rowCount: scored.length };
    }

    if (s.startsWith('SELECT count(*)::int AS total FROM standard_chunks c')) {
      const cnt = this.chunks.filter((c) => {
        const std = this.standards.find((x) => x.id === c.standard_id);
        return std && this.isStdAccessible(std, params) && this.resolveActiveVersion(std.id) === c.pipeline_version;
      }).length;
      return { rows: [{ total: cnt }], rowCount: 1 };
    }

    if (s.startsWith('SELECT lexeme AS word, count(*)::int AS ndoc')) {
      // DF chỉ trên chunk active + visible, khớp mẫu số totalChunks.
      const df = new Map<string, number>();
      for (const c of this.chunks) {
        const std = this.standards.find((x) => x.id === c.standard_id);
        if (!std || !this.isStdAccessible(std, params)) continue;
        if (this.resolveActiveVersion(std.id) !== c.pipeline_version) continue;
        const words = new Set(
          `${c.heading_path}\n${c.content}`
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(Boolean)
        );
        for (const w of words) df.set(w, (df.get(w) ?? 0) + 1);
      }
      const rows = [...df.entries()].map(([word, ndoc]) => ({ word, ndoc }));
      return { rows, rowCount: rows.length };
    }

    if (s.includes('c.tsv @@ to_tsquery')) {
      const tokens = String(params[3])
        .split('|')
        .map((t) => t.trim())
        .filter(Boolean);
      const limit = Number(params[5] ?? 30);
      const onlyStdId = s.includes('s.id = $7::uuid') ? String(params[6]) : null;
      const matches = this.chunks
        .map((c) => {
          const std = this.standards.find((x) => x.id === c.standard_id);
          if (!std || !this.isStdAccessible(std, params)) return null;
          if (onlyStdId && std.id !== onlyStdId) return null;
          if (this.resolveActiveVersion(std.id) !== c.pipeline_version) return null;
          const sec = this.sections.find((sc) => sc.id === c.section_id);
          const hay = `${c.heading_path}\n${c.content}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
          const hits = tokens.filter((t) => hay.includes(t)).length;
          if (hits === 0) return null;
          return { ...this.buildChunkViewRow(c, std, sec), score: hits / tokens.length };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .sort((a, b) => Number(b.score) - Number(a.score))
        .slice(0, limit);
      return { rows: matches, rowCount: matches.length };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS cnt FROM standard_chat_logs')) {
      const uid = String(params[0]);
      const start = new Date(String(params[1])).getTime();
      const end = new Date(String(params[2])).getTime();
      const cnt = this.chatLogs.filter((l) => {
        const t = (l.created_at as Date).getTime();
        return l.user_id === uid && t >= start && t < end;
      }).length;
      return { rows: [{ cnt }], rowCount: 1 };
    }

    if (s.startsWith('INSERT INTO standard_chat_logs')) {
      const id = this.nextLogId++;
      this.chatLogs.push({
        id,
        user_id: params[0],
        question: params[1],
        answer: params[2],
        found: params[3],
        status: params[4],
        confidence: params[5],
        gate_branch: params[6],
        created_at: new Date('2026-12-09T04:00:00Z')
      });
      return { rows: [{ id }], rowCount: 1 };
    }

    throw new Error(`StandardsRagFakePool: SQL chưa hỗ trợ: ${s}`);
  }

  asPool(): pg.Pool {
    return this as unknown as pg.Pool;
  }
}

describe('Ước lượng token có trọng số (std-b-0.9.0)', () => {
  it('bảng dày chữ số/ký hiệu ước lượng nặng hơn hẳn công thức chars/2.2 cũ', () => {
    const denseTable = '| 1234,56 | 7890,12 | -3,45 |\n'.repeat(80);
    const oldEstimate = Math.ceil((denseTable.length / 2.2) * 1.1);
    expect(oldEstimate).toBeLessThan(2040);
    expect(estimateStandardEmbedTokens(denseTable)).toBeGreaterThan(2040);
  });

  it('văn bản thường không bị ước lượng quá tay', () => {
    const prose = 'nội dung kỹ thuật '.repeat(100);
    const oldEstimate = Math.ceil((prose.length / 2.2) * 1.1);
    expect(estimateStandardEmbedTokens(prose)).toBeLessThan(oldEstimate * 1.2);
  });
});

describe('Standards RAG Stage C — chính sách pipeline_version & idempotent embedding', () => {
  it('chỉ chọn đúng 1 pipeline_version hiệu lực (ưu tiên standard_active_pipelines, fallback job mới nhất)', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');

    const stdA = db.addStandard({ normalized_code: 'TCVN14575:2025', base_key: 'TCVN14575', code_display: 'TCVN 14575:2025' });
    const stdB = db.addStandard({ normalized_code: 'TCVN14577:2025', base_key: 'TCVN14577', code_display: 'TCVN 14577:2025' });

    const cOldA = db.addSectionAndChunk({
      standardId: stdA.id,
      pipelineVersion: 'std-b-0.2.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi cũ',
      headingPath: '1 Phạm vi (bản cũ 0.2.0)',
      chunkKey: 'old-a-1',
      content: 'Nội dung cũ 0.2.0 không được phép lọt vào embedding hoặc retrieval.',
      pdfPageStart: 5
    }).chunk;
    const cNewA = db.addSectionAndChunk({
      standardId: stdA.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng',
      headingPath: '1 Phạm vi áp dụng',
      chunkKey: 'new-a-1',
      content: 'Tiêu chuẩn này áp dụng cho cửa sổ bên thân xe đường sắt.',
      pdfPageStart: 5
    }).chunk;

    // Tiêu chuẩn A chốt trực tiếp ở standard_active_pipelines -> std-b-0.4.0
    db.activePipelines.set(stdA.id, { standard_id: stdA.id, pipeline_version: 'std-b-0.4.0', job_id: null });

    // Tiêu chuẩn B không có dòng active_pipelines -> fallback job auto_ingested mới nhất (0.4.0 thắng 0.2.0)
    db.addSectionAndChunk({
      standardId: stdB.id,
      pipelineVersion: 'std-b-0.2.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi',
      headingPath: '1 Phạm vi 0.2.0',
      chunkKey: 'old-b-1',
      content: 'Phạm vi cũ thiết bị mô phỏng 0.2.0.',
      pdfPageStart: 7
    });
    const cNewB = db.addSectionAndChunk({
      standardId: stdB.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng',
      headingPath: '1 Phạm vi áp dụng',
      chunkKey: 'new-b-1',
      content: 'Phạm vi áp dụng cho thiết bị mô phỏng lái tàu 0.4.0.',
      pdfPageStart: 7
    }).chunk;
    db.jobs.push(
      { id: randomUUID(), standard_id: stdB.id, pipeline_version: 'std-b-0.2.0', status: 'auto_ingested', finished_at: new Date('2026-12-08T01:00:00Z'), created_at: new Date('2026-12-08T01:00:00Z') },
      { id: randomUUID(), standard_id: stdB.id, pipeline_version: 'std-b-0.4.0', status: 'auto_ingested', finished_at: new Date('2026-12-09T01:00:00Z'), created_at: new Date('2026-12-09T01:00:00Z') }
    );

    const activeRows = await listActivePipelineVersions(db.asPool());
    expect(activeRows).toEqual([
      { standard_id: stdA.id, normalized_code: 'TCVN14575:2025', pipeline_version: 'std-b-0.4.0', source: 'active_table' },
      { standard_id: stdB.id, normalized_code: 'TCVN14577:2025', pipeline_version: 'std-b-0.4.0', source: 'job_fallback' }
    ]);

    // Dry-run trước khi gọi embed: 0 calls, 0 writes, tính đủ 2 chunk hiệu lực
    const dry = await embedStandardChunks(db.asPool(), embedder, { dryRun: true });
    expect(dry.totalActiveChunks).toBe(2);
    expect(dry.pendingCount).toBe(2);
    expect(dry.embeddedNowCount).toBe(0);
    expect(embedder.documentCalls).toBe(0);

    // Chạy embed thật (với FakeEmbedder): chỉ embed 2 chunk 0.4.0
    const run1 = await embedStandardChunks(db.asPool(), embedder, { dryRun: false, batchSize: 10 });
    expect(run1.embeddedNowCount).toBe(2);
    expect(embedder.documentCalls).toBe(1);
    expect(db.embeddings.map((e) => e.chunk_id)).toEqual([cNewA.id, cNewB.id]);
    expect(db.embeddings.some((e) => e.chunk_id === cOldA.id)).toBe(false);

    // Chạy lại lần 2 -> idempotent: 0 API calls
    const run2 = await embedStandardChunks(db.asPool(), embedder, { dryRun: false });
    expect(run2.alreadyEmbeddedCount).toBe(2);
    expect(run2.pendingCount).toBe(0);
    expect(run2.embeddedNowCount).toBe(0);
    expect(embedder.documentCalls).toBe(1);

    // Retrieval kiểm chứng chỉ trả về chunk 0.4.0
    const ret = await retrieveStandards('Phạm vi áp dụng cửa sổ TCVN 14575:2025 mục 1', {
      pool: db.asPool(),
      embedder,
      user: makeUser('viewer', INT_ID, 'internal')
    });
    expect(ret.chunks.every((c) => c.pipeline_version === 'std-b-0.4.0')).toBe(true);

    // Đổi model khác cùng dim -> vẫn embed thêm mà không xóa bản model cũ
    const embedderV2 = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-002');
    const runV2 = await embedStandardChunks(db.asPool(), embedderV2, { dryRun: false });
    expect(runV2.embeddedNowCount).toBe(2);
    expect(db.embeddings).toHaveLength(4);
  });

  it('chặn gọi Gemini API trực tiếp khi chưa xác nhận gói trả phí và từ chối thiếu DB', () => {
    expect(() => assertPaidTierConfirmed({})).toThrow(/gói trả phí/i);
    expect(() => assertPaidTierConfirmed({ GEMINI_PAID_TIER_CONFIRMED: 'false' })).toThrow(/gói trả phí/i);
    expect(() => assertPaidTierConfirmed({ GEMINI_PAID_TIER_CONFIRMED: 'true' })).not.toThrow();

    expect(() =>
      createStandardsGeminiEmbedderFromEnv({ GEMINI_API_KEY: 'secret-free-key' })
    ).toThrow(/gói trả phí/i);
    expect(() =>
      createStandardsGeminiChatClientFromEnv({ GEMINI_API_KEY: 'secret-free-key' })
    ).toThrow(/gói trả phí/i);

    const parsedEmbed = parseEmbedStandardsArgs(['--dry-run']);
    expect(parsedEmbed.dryRun).toBe(true);
    expect(parsedEmbed.databaseUrl).toBeUndefined();
    const parsedEval = parseStandardsEvalArgs(['--fake-embedder', '--fake-llm']);
    expect(parsedEval.fakeEmbedder).toBe(true);
    expect(parsedEval.fakeLlm).toBe(true);
  });
});

describe('Standards RAG Stage C — lọc quyền trong SQL, shortcut tham chiếu & vòng đời', () => {
  it('external không có grant nhận 0 chunk internal_only ngay cả khi vector khớp tuyệt đối (cosine = 1.0)', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');

    const stdInt = db.addStandard({
      normalized_code: 'TCVN14575:2025',
      base_key: 'TCVN14575',
      code_display: 'TCVN 14575:2025',
      distribution_scope: 'internal_only'
    });
    const stdRest = db.addStandard({
      normalized_code: 'TCVN14577:2025',
      base_key: 'TCVN14577',
      code_display: 'TCVN 14577:2025',
      distribution_scope: 'restricted_external'
    });
    const stdPub = db.addStandard({
      normalized_code: 'TCVN14566:2025',
      base_key: 'TCVN14566',
      code_display: 'TCVN 14566:2025',
      distribution_scope: 'public'
    });

    const queryText = 'độ bền tĩnh của cửa sổ kính đường sắt';
    const queryVec = await embedder.embedQuery(queryText);

    const chInt = db.addSectionAndChunk({
      standardId: stdInt.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '4.2.2',
      sectionTitle: 'Độ bền tĩnh',
      headingPath: '4.2.2 Độ bền tĩnh',
      chunkKey: 'c-int',
      content: 'Quy định độ bền tĩnh của cửa sổ kính đường sắt nội bộ tuyệt mật.',
      pdfPageStart: 12
    }).chunk;
    const chRest = db.addSectionAndChunk({
      standardId: stdRest.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng',
      headingPath: '1 Phạm vi áp dụng',
      chunkKey: 'c-rest',
      content: 'Tiêu chuẩn thiết bị mô phỏng đường sắt cấp quyền chọn lọc.',
      pdfPageStart: 7
    }).chunk;
    const chPub = db.addSectionAndChunk({
      standardId: stdPub.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng',
      headingPath: '1 Phạm vi áp dụng',
      chunkKey: 'c-pub',
      content: 'Từ vựng an toàn cháy đường sắt công khai.',
      pdfPageStart: 7
    }).chunk;

    for (const s of [stdInt, stdRest, stdPub]) {
      db.activePipelines.set(s.id, { standard_id: s.id, pipeline_version: 'std-b-0.4.0', job_id: null });
    }
    // Ép chInt có vector giống HỆT queryVec (cosine = 1.0)
    db.embeddings.push(
      { chunk_id: chInt.id, embedding_model_id: 'gemini-embedding-001', embedding_dim: DEFAULT_STANDARDS_EMBED_DIM, embedding: queryVec, embed_text_sha256: computeEmbedTextSha256(buildStandardChunkEmbedText(chInt.heading_path, chInt.content)) },
      { chunk_id: chRest.id, embedding_model_id: 'gemini-embedding-001', embedding_dim: DEFAULT_STANDARDS_EMBED_DIM, embedding: await embedder.embedDocuments([chRest.content]).then((v) => v[0]), embed_text_sha256: computeEmbedTextSha256(buildStandardChunkEmbedText(chRest.heading_path, chRest.content)) },
      { chunk_id: chPub.id, embedding_model_id: 'gemini-embedding-001', embedding_dim: DEFAULT_STANDARDS_EMBED_DIM, embedding: await embedder.embedDocuments([chPub.content]).then((v) => v[0]), embed_text_sha256: computeEmbedTextSha256(buildStandardChunkEmbedText(chPub.heading_path, chPub.content)) }
    );

    db.grants.push({
      id: randomUUID(),
      user_id: EXT_GRANTED_ID,
      standard_id: stdRest.id,
      standard_base_key: null,
      granted_by: ADMIN_ID,
      granted_at: new Date('2026-12-01T00:00:00Z'),
      expires_at: null,
      revoked_at: null,
      revoked_by: null,
      note: null
    });

    const extNoGrant = makeUser('viewer', EXT_NO_GRANT_ID, 'external');
    const resExtNoGrant = await retrieveStandards(queryText, { pool: db.asPool(), embedder, user: extNoGrant });
    expect(resExtNoGrant.chunks.every((c) => c.normalized_code !== 'TCVN14575:2025')).toBe(true);
    expect(resExtNoGrant.chunks.map((c) => c.normalized_code)).toEqual(['TCVN14566:2025']);
    // Kiểm tra SQL WHERE chứa đúng EXISTS grant + stubGuard từ visibleStandardContentsWhere
    expect(db.sqlHistory.some((q) => q.includes('standard_access_grants') && q.includes("detail_level <> 'stub'"))).toBe(true);

    const extGranted = makeUser('viewer', EXT_GRANTED_ID, 'external');
    const resExtGranted = await retrieveStandards(queryText, { pool: db.asPool(), embedder, user: extGranted });
    expect(resExtGranted.chunks.some((c) => c.normalized_code === 'TCVN14577:2025')).toBe(true);
    expect(resExtGranted.chunks.some((c) => c.normalized_code === 'TCVN14575:2025')).toBe(false);

    const intUser = makeUser('viewer', INT_ID, 'internal');
    const resInt = await retrieveStandards(queryText, { pool: db.asPool(), embedder, user: intUser });
    expect(resInt.chunks[0].normalized_code).toBe('TCVN14575:2025');
  });

  it('xử lý đường tắt tham chiếu (khớp, thiếu mục, mơ hồ) và gắn nhãn Superseded/Withdrawn', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const llm = new FakeLlmClient();
    const user = makeUser('viewer', INT_ID, 'internal');

    const stdOld = db.addStandard({
      normalized_code: 'TCVN9001:2010',
      base_key: 'TCVN9001',
      code_display: 'TCVN 9001:2010',
      year: 2010,
      status: 'Active'
    });
    const stdNew = db.addStandard({
      normalized_code: 'TCVN9001:2025',
      base_key: 'TCVN9001',
      code_display: 'TCVN 9001:2025',
      year: 2025,
      status: 'Active'
    });
    const stdWd = db.addStandard({
      normalized_code: 'TCVN8000:2008',
      base_key: 'TCVN8000',
      code_display: 'TCVN 8000:2008',
      year: 2008,
      status: 'Withdrawn'
    });

    db.relations.push({
      id: randomUUID(),
      from_id: stdNew.id,
      to_id: stdOld.id,
      to_code_raw: 'TCVN 9001:2010',
      to_norm: 'TCVN9001:2010',
      relation_type: 'replaces',
      source: 'VSQI'
    });

    const cOld = db.addSectionAndChunk({
      standardId: stdOld.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '4.1',
      sectionTitle: 'Yêu cầu cũ',
      headingPath: '4.1 Yêu cầu cũ',
      chunkKey: 'old-4-1',
      content: 'Yêu cầu tải trọng trục tối đa là 20 tấn theo bản 2010.',
      pdfPageStart: 8
    }).chunk;
    const cWd = db.addSectionAndChunk({
      standardId: stdWd.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi',
      headingPath: '1 Phạm vi',
      chunkKey: 'wd-1',
      content: 'Quy định thử nghiệm cũ đã bị rút bỏ hoàn toàn.',
      pdfPageStart: 4
    }).chunk;
    db.addSectionAndChunk({
      standardId: stdNew.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi',
      headingPath: '1 Phạm vi',
      chunkKey: 'new-1',
      content: 'Phiên bản mới nhất 2025 thay thế hoàn toàn phiên bản 2010.',
      pdfPageStart: 5
    });

    for (const s of [stdOld, stdNew, stdWd]) {
      db.activePipelines.set(s.id, { standard_id: s.id, pipeline_version: 'std-b-0.4.0', job_id: null });
    }

    // 1. Tham chiếu không rõ năm (cả 2010 và 2025 khớp base_key TCVN9001) -> can_lam_ro, 0 gọi LLM
    const resClarify = await chatStandards('Mục 1 của TCVN 9001 quy định gì?', {
      pool: db.asPool(),
      embedder,
      llm,
      user
    });
    expect(resClarify.status).toBe('can_lam_ro');
    expect(resClarify.gateBranch).toBe('clarify');
    expect(resClarify.clarificationStandards).toHaveLength(2);
    expect(llm.calls).toBe(0);

    // 2. Thiếu mục -> reference_not_found, 0 gọi LLM
    const resMiss = await chatStandards('Mục 99 của TCVN 9001:2010 nói gì?', {
      pool: db.asPool(),
      embedder,
      llm,
      user
    });
    expect(resMiss.status).toBe('reference_not_found');
    expect(resMiss.gateBranch).toBe('a');
    expect(llm.calls).toBe(0);

    // 3. Direct lookup trúng TCVN 9001:2010 mục 4.1 -> gắn nhãn Superseded bởi TCVN 9001:2025
    const resSup = await chatStandards('Mục 4.1 của TCVN 9001:2010 quy định tải trọng bao nhiêu?', {
      pool: db.asPool(),
      embedder,
      llm,
      user,
      debug: true
    });
    expect(resSup.gateBranch).toBe('d');
    expect(resSup.warnings).toContain('cited_superseded_standard');
    expect(resSup.citations[0].lifecycle_status).toBe('Superseded');
    expect(resSup.citations[0].replaced_by).toEqual(['TCVN 9001:2025']);
    expect(resSup.citations[0].pdf_page_start).toBe(8);
    expect(resSup.debug?.contextPrompt).toContain('[PHIÊN BẢN ĐÃ BỊ THAY THẾ bởi TCVN 9001:2025]');

    // 4. Context prompt gắn nhãn Withdrawn cho tiêu chuẩn bị rút bỏ
    const wdCtx = buildStandardsContextPrompt([
      {
        chunk_id: cWd.id,
        chunk_key: cWd.chunk_key,
        standard_id: stdWd.id,
        standard_code: stdWd.code_display,
        normalized_code: stdWd.normalized_code,
        base_key: stdWd.base_key,
        title_vi: stdWd.title_vi,
        title_en: null,
        year: 2008,
        section_clause: '1',
        section_title: 'Phạm vi',
        section_role: 'main',
        chunk_type: 'text',
        heading_path: cWd.heading_path,
        content: cWd.content,
        token_count: cWd.token_count,
        pdf_page_start: 4,
        pdf_page_end: 4,
        printed_page_label: '4',
        pipeline_version: 'std-b-0.4.0',
        lifecycle_status: 'Withdrawn',
        replaced_by: [],
        scores: { direct: 1, rrf: 0 },
        source: 'direct'
      }
    ]);
    expect(wdCtx).toContain('[TIÊU CHUẨN ĐÃ BỊ RÚT BỎ]');
    void cOld;
  });

  it('kiểm chứng trích dẫn phía server & từ chối khi bằng chứng yếu hoặc quote bịa', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const user = makeUser('viewer', INT_ID, 'internal');

    // Bằng chứng rỗng / low confidence -> branch 'b', 0 gọi LLM
    const fakeNoEvidenceLlm = new FakeLlmClient();
    const resLow = await chatStandards('Câu hỏi hoàn toàn ngoài phạm vi', {
      pool: db.asPool(),
      embedder,
      llm: fakeNoEvidenceLlm,
      user
    });
    expect(resLow.gateBranch).toBe('b');
    expect(resLow.citations).toEqual([]);
    expect(fakeNoEvidenceLlm.calls).toBe(0);

    // Kiểm chứng citation phía server chặn chunk ngoài ngữ cảnh và quote sửa đổi không nguyên văn
    const chunkList = [
      {
        chunk_id: 1,
        chunk_key: 'k1',
        standard_id: randomUUID(),
        standard_code: 'TCVN 14575:2025',
        normalized_code: 'TCVN14575:2025',
        base_key: 'TCVN14575',
        title_vi: 'Cửa sổ',
        title_en: null,
        year: 2025,
        section_clause: 'F.3',
        section_title: 'Thử nghiệm khả năng chịu ẩm',
        section_role: 'annex' as const,
        chunk_type: 'text' as const,
        heading_path: 'F Phụ lục F (Quy định) > F.3 Thử nghiệm khả năng chịu ẩm',
        content: 'Đặt một mẫu thử trong buồng khí hậu có môi trường 55 °C ± 3 °C và độ ẩm tương đối từ 95 % trở lên.',
        token_count: 35,
        pdf_page_start: 43,
        pdf_page_end: 44,
        printed_page_label: '43',
        pipeline_version: 'std-b-0.4.0',
        lifecycle_status: 'Active' as const,
        replaced_by: [],
        scores: { direct: 1, rrf: 0 },
        source: 'direct' as const
      }
    ];

    const checkBad = verifyStandardCitations(
      [
        { chunk: 99, quote: 'môi trường 55 °C' },
        { chunk: 1, quote: 'nhiệt độ bịa 99 °C không có trong chunk' }
      ],
      chunkList
    );
    expect(checkBad.verified).toHaveLength(0);
    expect(checkBad.rejected.map((r) => r.reason)).toEqual([
      'chunk_ngoai_ngu_canh',
      'quote_khong_khop_nguyen_van'
    ]);

    // Nếu LLM trả insufficient=false nhưng mọi citation bị server bác bỏ -> hệ thống từ chối (branch c)
    const badQuoteLlm = new FakeLlmClient(() => ({
      insufficient: false,
      answer: 'Trả lời bịa.',
      citations: [{ chunk: 1, quote: 'câu tự bịa không có trong chunk' }]
    }));
    const resBlocked = await chatStandards('Nhiệt độ buồng khí hậu là bao nhiêu?', {
      pool: db.asPool(),
      embedder,
      llm: badQuoteLlm,
      user,
      retrieveResultOverride: {
        chunks: chunkList,
        direct: { matched: true, exists: true, standard_code: 'TCVN 14575:2025', clause: 'F.3' },
        signals: { maxCosine: 0.9, ftsHitTokens: 2, ftsTokensUsed: ['nhiet', 'do'], status: 'ok', confidence: 'high' }
      }
    });
    expect(resBlocked.gateBranch).toBe('c');
    expect(resBlocked.citations).toHaveLength(0);
    expect(resBlocked.rejectedCitationsCount).toBe(1);
  });
});

describe('Standards RAG Stage C — Route POST /api/standards/chat sau cờ STANDARDS_CHAT_ENABLED', () => {
  it('mặc định TẮT (404 ROUTE_NOT_FOUND); khi BẬT yêu cầu đăng nhập active, kiểm tra quota ngày VN và miễn cho admin', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const llm = new FakeLlmClient();

    const intUser = makeUser('viewer', INT_ID, 'internal', 'active');
    const adminUser = makeUser('admin', ADMIN_ID, 'internal', 'active');
    const disabledUser = makeUser('viewer', DISABLED_ID, 'internal', 'disabled');
    const tokInt = db.addSessionUser(intUser);
    const tokAdmin = db.addSessionUser(adminUser);
    const tokDisabled = db.addSessionUser(disabledUser);

    const std = db.addStandard({
      normalized_code: 'TCVN14575:2025',
      base_key: 'TCVN14575',
      code_display: 'TCVN 14575:2025',
      distribution_scope: 'internal_only'
    });
    db.activePipelines.set(std.id, { standard_id: std.id, pipeline_version: 'std-b-0.4.0', job_id: null });
    db.addSectionAndChunk({
      standardId: std.id,
      pipelineVersion: 'std-b-0.4.0',
      clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng',
      headingPath: '1 Phạm vi áp dụng',
      chunkKey: 's14575-1',
      content: 'Tiêu chuẩn này áp dụng cho cửa sổ bên thân xe trên phương tiện đường sắt.',
      pdfPageStart: 5,
      printedPageLabel: '5'
    });

    const baseCfg = {
      ...loadConfig({}),
      databaseUrl: 'postgres://localhost/test',
      storageRoot: path.join(process.cwd(), 'tmp', 'test-storage')
    };

    // 1. Mặc định chưa bật cờ (STANDARDS_CHAT_ENABLED=false) -> 404 ngay cả khi đã đăng nhập
    expect(parseStandardsChatConfig({}).enabled).toBe(false);
    const appDisabled = await createApp({
      pool: db.asPool(),
      config: baseCfg,
      standardsChatDeps: { embedder, llm, env: {} }
    });
    try {
      const r404 = await appDisabled.inject({
        method: 'POST',
        url: '/api/standards/chat',
        headers: { cookie: `${SESSION_COOKIE}=${tokInt}` },
        payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
      });
      expect(r404.statusCode).toBe(404);
    } finally {
      await appDisabled.close();
    }

    // 2. Khi bật STANDARDS_CHAT_ENABLED=true với dailyLimit=1
    const fixedNow = new Date('2026-12-09T04:00:00Z');
    const appEnabled = await createApp({
      pool: db.asPool(),
      config: baseCfg,
      standardsChatDeps: {
        embedder,
        llm,
        now: () => fixedNow,
        env: {
          STANDARDS_CHAT_ENABLED: 'true',
          STANDARDS_DAILY_LIMIT_PER_USER: '1',
          STANDARDS_DAILY_LIMIT_ADMIN_EXEMPT: 'true'
        }
      }
    });
    try {
      const anonRes = await appEnabled.inject({
        method: 'POST',
        url: '/api/standards/chat',
        payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
      });
      expect(anonRes.statusCode).toBe(401);

      const disRes = await appEnabled.inject({
        method: 'POST',
        url: '/api/standards/chat',
        headers: { cookie: `${SESSION_COOKIE}=${tokDisabled}` },
        payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
      });
      expect(disRes.statusCode).toBe(401);

      const okRes = await appEnabled.inject({
        method: 'POST',
        url: '/api/standards/chat',
        headers: { cookie: `${SESSION_COOKIE}=${tokInt}` },
        payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json();
      expect(body.gateBranch).toBe('d');
      expect(body.citations[0].standard_code).toBe('TCVN 14575:2025');
      expect(body.citations[0].pdf_page_start).toBe(5);
      expect(body.chatLogId).toBeGreaterThan(0);

      // Lượt thứ 2 trong cùng ngày VN vượt hạn mức = 1 -> 429
      const quotaRes = await appEnabled.inject({
        method: 'POST',
        url: '/api/standards/chat',
        headers: { cookie: `${SESSION_COOKIE}=${tokInt}` },
        payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
      });
      expect(quotaRes.statusCode).toBe(429);

      // Admin được miễn hạn mức ngày
      for (let i = 0; i < 2; i++) {
        const admRes = await appEnabled.inject({
          method: 'POST',
          url: '/api/standards/chat',
          headers: { cookie: `${SESSION_COOKIE}=${tokAdmin}` },
          payload: { question: 'Mục 1 TCVN 14575:2025 nói gì?' }
        });
        expect(admRes.statusCode).toBe(200);
      }
    } finally {
      await appEnabled.close();
    }
  });
});

describe('Bộ câu hỏi vàng Standards RAG v1 & Eval Harness', () => {
  it('eval/standards-questions-v1.yaml hợp lệ, gồm đủ 2 hạt giống 14575, toàn bộ verified=false', () => {
    const yamlPath = path.resolve(process.cwd(), 'eval', 'standards-questions-v1.yaml');
    const items = parseStandardsEvalYaml(readFileSync(yamlPath, 'utf8'));

    expect(items.length).toBeGreaterThanOrEqual(35);
    expect(items.length).toBeLessThanOrEqual(50);
    expect(items.every((q) => q.verified === false)).toBe(true);

    const s01 = items.find((q) => q.id === 'S01');
    const s02 = items.find((q) => q.id === 'S02');
    expect(s01?.expected_citations?.[0]).toMatchObject({
      standard_code: 'TCVN 14575:2025',
      clause: '1',
      pdf_page_start: 5
    });
    expect(s02?.expected_citations?.[0]).toMatchObject({
      standard_code: 'TCVN 14575:2025',
      clause: 'F',
      pdf_page_start: 43,
      pdf_page_end: 45
    });

    const summary = scoreStandardsEvalRun(
      [s01!, items.find((q) => q.id === 'S35')!],
      new Map([
        [
          'S01',
          {
            retrievedChunks: [
              {
                chunk_id: 1,
                chunk_key: 'c1',
                standard_id: 'std1',
                standard_code: 'TCVN 14575:2025',
                normalized_code: 'TCVN14575:2025',
                base_key: 'TCVN14575',
                title_vi: 'Cửa sổ',
                title_en: null,
                year: 2025,
                section_clause: '1',
                section_title: 'Phạm vi áp dụng',
                section_role: 'main',
                chunk_type: 'text',
                heading_path: '1 Phạm vi áp dụng',
                content: '...',
                token_count: 20,
                pdf_page_start: 5,
                pdf_page_end: 5,
                printed_page_label: '5',
                pipeline_version: 'std-b-0.4.0',
                lifecycle_status: 'Active',
                replaced_by: [],
                scores: { direct: 1, rrf: 0 },
                source: 'direct'
              }
            ],
            chat: {
              answer: 'Áp dụng cho cửa sổ bên thân xe.',
              citations: [
                {
                  standard_code: 'TCVN 14575:2025',
                  normalized_code: 'TCVN14575:2025',
                  year: 2025,
                  section_clause: '1',
                  heading_path: '1 Phạm vi áp dụng',
                  pdf_page_start: 5,
                  pdf_page_end: 5,
                  printed_page_label: '5',
                  lifecycle_status: 'Active',
                  replaced_by: [],
                  quote: 'cửa sổ bên thân xe'
                }
              ],
              confidence: 'high',
              status: 'ok',
              warnings: [],
              usage: { inputTokens: 100, outputTokens: 20 },
              latencyMs: 12,
              gateBranch: 'd',
              rejectedCitationsCount: 0
            }
          }
        ],
        [
          'S35',
          {
            retrievedChunks: [],
            chat: {
              answer: 'Không đánh giá tuân thủ tự động.',
              citations: [],
              confidence: 'low',
              status: 'ok',
              warnings: ['low_retrieval_confidence'],
              usage: { inputTokens: 0, outputTokens: 0 },
              latencyMs: 3,
              gateBranch: 'b',
              rejectedCitationsCount: 0
            }
          }
        ]
      ])
    );

    expect(summary.totalQuestions).toBe(2);
    expect(summary.unverifiedCount).toBe(2);
    expect(summary.verifiedCount).toBe(0);
    expect(summary.recallAtK).toBe(1);
    expect(summary.citationAccuracy).toBe(1);
    expect(summary.correctRefusalRate).toBe(1);
    expect(summary.falseRefusalRate).toBe(0);
  });
});

describe('Standards RAG — sửa retrieval scope (filter 1 tiêu chuẩn, scope intent, DF, continue)', () => {
  it('detectStandardScopeIntent: nhận ý hỏi phạm vi, không cướp câu hỏi chủ đề khác', () => {
    expect(detectStandardScopeIntent('Phạm vi áp dụng của tiêu chuẩn TCVN 14575:2025 là gì?')).toBe(true);
    expect(detectStandardScopeIntent('Pham vi ap dung cua TCVN 14575:2025 la gi?')).toBe(true);
    expect(detectStandardScopeIntent('TCVN 14577:2025 quy định phạm vi áp dụng đối với loại thiết bị nào?')).toBe(true);
    expect(detectStandardScopeIntent('TCVN 14563:2025 áp dụng cho hệ thống nào?')).toBe(true);
    // Nhắc phạm vi nhưng hỏi chính về yêu cầu/thử nghiệm -> không shortcut
    expect(
      detectStandardScopeIntent('Trong phạm vi áp dụng của TCVN 14575:2025, yêu cầu độ bền tĩnh là gì?')
    ).toBe(false);
    expect(detectStandardScopeIntent('TCVN 14575:2025 áp dụng cho cửa sổ, quy trình thử nghiệm gồm bước nào?')).toBe(false);
    expect(detectStandardScopeIntent('Độ bền tĩnh của cửa sổ theo TCVN 14575:2025 là bao nhiêu?')).toBe(false);
  });

  async function setupTwoStandards() {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const user = makeUser('viewer', INT_ID, 'internal');
    const stdA = db.addStandard({ normalized_code: 'TCVN14575:2025', base_key: 'TCVN14575', code_display: 'TCVN 14575:2025' });
    const stdB = db.addStandard({ normalized_code: 'TCVN14577:2025', base_key: 'TCVN14577', code_display: 'TCVN 14577:2025' });
    const scopeA = db.addSectionAndChunk({
      standardId: stdA.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '1',
      sectionTitle: 'Phạm vi áp dụng', headingPath: '1 Phạm vi áp dụng',
      chunkKey: 'a-1', content: 'Áp dụng cho cửa sổ bên thân xe.', pdfPageStart: 5
    }).chunk;
    const reqA = db.addSectionAndChunk({
      standardId: stdA.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '4.2',
      sectionTitle: 'Độ bền', headingPath: '4.2 Độ bền',
      chunkKey: 'a-42', content: 'Độ bền tĩnh của cửa sổ kính.', pdfPageStart: 12
    }).chunk;
    const reqB = db.addSectionAndChunk({
      standardId: stdB.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '4.2',
      sectionTitle: 'Độ bền', headingPath: '4.2 Độ bền',
      chunkKey: 'b-42', content: 'Độ bền tĩnh của cửa sổ kính.', pdfPageStart: 12
    }).chunk;
    for (const s of [stdA, stdB]) {
      db.activePipelines.set(s.id, { standard_id: s.id, pipeline_version: 'std-b-0.9.0', job_id: null });
    }
    for (const c of [scopeA, reqA, reqB]) {
      const vec = (await embedder.embedDocuments([c.content]))[0];
      db.embeddings.push({
        chunk_id: c.id, embedding_model_id: 'gemini-embedding-001',
        embedding_dim: DEFAULT_STANDARDS_EMBED_DIM, embedding: vec,
        embed_text_sha256: computeEmbedTextSha256(buildStandardChunkEmbedText(c.heading_path, c.content))
      });
    }
    clearStandardDfCache();
    return { db, embedder, user, stdA, stdB, scopeA };
  }

  it('mã khớp duy nhất -> hybrid chỉ lấy chunk của tiêu chuẩn đó; nêu 2 mã -> không lọc', async () => {
    const { db, embedder, user } = await setupTwoStandards();
    const single = await retrieveStandards('Độ bền tĩnh của cửa sổ kính theo TCVN 14575:2025 thế nào?', {
      pool: db.asPool(), embedder, user
    });
    expect(single.chunks.length).toBeGreaterThan(0);
    expect(single.chunks.every((c) => c.normalized_code === 'TCVN14575:2025')).toBe(true);

    const compare = await retrieveStandards(
      'So sánh độ bền tĩnh của cửa sổ kính giữa TCVN 14575:2025 và TCVN 14577:2025?',
      { pool: db.asPool(), embedder, user }
    );
    expect(new Set(compare.chunks.map((c) => c.normalized_code))).toEqual(
      new Set(['TCVN14575:2025', 'TCVN14577:2025'])
    );
  });

  it('hỏi phạm vi không viết mục 1 -> direct clause 1; thiếu clause 1 -> fallback hybrid', async () => {
    const { db, embedder, user, scopeA } = await setupTwoStandards();
    const res = await retrieveStandards('Phạm vi áp dụng của tiêu chuẩn TCVN 14575:2025 là gì?', {
      pool: db.asPool(), embedder, user
    });
    expect(res.direct).toMatchObject({ matched: true, clause: '1', exists: true });
    expect(res.chunks[0].chunk_key).toBe(scopeA.chunk_key);
    expect(res.chunks[0].source).toBe('direct');

    // Tiêu chuẩn B không có clause 1: không kết luận reference_not_found
    const resB = await retrieveStandards('Phạm vi áp dụng của TCVN 14577:2025 là gì?', {
      pool: db.asPool(), embedder, user
    });
    expect(resB.signals.status).toBe('ok');
    expect(resB.chunks.every((c) => c.normalized_code === 'TCVN14577:2025')).toBe(true);
  });

  it('chunk tràn ngân sách token bị bỏ qua, chunk nhỏ xếp sau vẫn được chọn (continue)', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const user = makeUser('viewer', INT_ID, 'internal');
    const std = db.addStandard({ normalized_code: 'TCVN14575:2025', base_key: 'TCVN14575', code_display: 'TCVN 14575:2025' });
    db.activePipelines.set(std.id, { standard_id: std.id, pipeline_version: 'std-b-0.9.0', job_id: null });
    const mk = (clause: string, key: string, tok: number, pos: number) => {
      const c = db.addSectionAndChunk({
        standardId: std.id, pipelineVersion: 'std-b-0.9.0', clauseNo: clause,
        sectionTitle: 'Yêu cầu', headingPath: `${clause} Yêu cầu`,
        chunkKey: key, content: `Nội dung ${key}.`, pdfPageStart: 10, position: pos
      }).chunk;
      c.token_count = tok;
      return c;
    };
    mk('4.1', 'big-1', 500, 1);
    mk('4.2', 'big-2', 500, 2);
    mk('4.3', 'small-3', 50, 3);
    clearStandardDfCache();
    const res = await retrieveStandards('Mục 4 của TCVN 14575:2025 quy định gì?', {
      pool: db.asPool(), embedder, user, maxContextTokens: 600, maxChunks: 8
    });
    expect(res.chunks.map((c) => c.chunk_key)).toEqual(['big-1', 'small-3']);
  });

  it('DF chỉ tính chunk active+visible: từ phổ biến ở pipeline cũ không bị loại khỏi FTS', async () => {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const user = makeUser('viewer', INT_ID, 'internal');
    const std = db.addStandard({ normalized_code: 'TCVN14575:2025', base_key: 'TCVN14575', code_display: 'TCVN 14575:2025' });
    db.activePipelines.set(std.id, { standard_id: std.id, pipeline_version: 'std-b-0.9.0', job_id: null });
    db.addSectionAndChunk({
      standardId: std.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '4.2',
      sectionTitle: 'Cửa sổ', headingPath: '4.2 Cửa sổ', chunkKey: 'act-1',
      content: 'cuaso dac biet ben than xe', pdfPageStart: 12
    });
    db.addSectionAndChunk({
      standardId: std.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '4.3',
      sectionTitle: 'Khác', headingPath: '4.3 Khác', chunkKey: 'act-2',
      content: 'noi dung khac han', pdfPageStart: 13
    });
    for (let i = 0; i < 10; i++) {
      db.addSectionAndChunk({
        standardId: std.id, pipelineVersion: 'std-b-0.2.0', clauseNo: '4.2',
        sectionTitle: 'Cửa sổ', headingPath: '4.2 Cửa sổ', chunkKey: `old-${i}`,
        content: 'cuaso dac biet ban cu', pdfPageStart: 12
      });
    }
    clearStandardDfCache();
    const res = await retrieveStandards('cuaso dac biet', {
      pool: db.asPool(), embedder, user, explain: true
    });
    expect(res.explain?.totalChunksInScope).toBe(2);
    expect(res.signals.ftsTokensUsed).toContain('cuaso');
    const dfSql = db.sqlHistory.find((q) => q.includes('unnest(c.tsv)'));
    expect(dfSql).toBeTruthy();
    expect(dfSql).not.toContain('ts_stat');
    expect(dfSql).not.toContain('LIMIT 2000');
  });
});

describe('Standards RAG — chế độ tổng quan (overview)', () => {
  it('detectStandardOverviewIntent: nhận câu rộng, không cướp câu cụ thể', () => {
    expect(detectStandardOverviewIntent('tiêu chuẩn về đường sắt')).toBe(true);
    expect(detectStandardOverviewIntent('Các tiêu chuẩn liên quan đến cầu đường sắt gồm những gì?')).toBe(true);
    expect(detectStandardOverviewIntent('Hệ thống tiêu chuẩn đường sắt ở Việt Nam')).toBe(true);
    expect(detectStandardOverviewIntent('Liệt kê tiêu chuẩn về hầm')).toBe(true);
    expect(detectStandardOverviewIntent('Tiêu chuẩn nào về tà vẹt bê tông?')).toBe(true);
    // Câu cụ thể -> strict
    expect(detectStandardOverviewIntent('Phạm vi áp dụng của TCVN 14575:2025 là gì?')).toBe(false);
    expect(detectStandardOverviewIntent('Yêu cầu độ bền tĩnh theo TCVN 14575:2025 là bao nhiêu?')).toBe(false);
    expect(detectStandardOverviewIntent('tiêu chuẩn về đường sắt quy định yêu cầu thử nghiệm thế nào?')).toBe(false);
    expect(detectStandardOverviewIntent('Mục 4 của TCVN 14575:2025 quy định gì?')).toBe(false);
  });

  async function setupOverview() {
    const db = new StandardsRagFakePool();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, 'gemini-embedding-001');
    const user = makeUser('viewer', INT_ID, 'internal');
    const specs = [
      { code: 'TCVN 14575:2025', norm: 'TCVN14575:2025', base: 'TCVN14575', title: 'Ứng dụng đường sắt - Cửa sổ bên thân xe' },
      { code: 'TCVN 14577:2025', norm: 'TCVN14577:2025', base: 'TCVN14577', title: 'Ứng dụng đường sắt - Thiết bị mô phỏng' },
      { code: 'TCVN 9999:2025', norm: 'TCVN9999:2025', base: 'TCVN9999', title: 'Bê tông nhựa đường bộ' }
    ];
    for (const sp of specs) {
      const std = db.addStandard({ normalized_code: sp.norm, base_key: sp.base, code_display: sp.code, title_vi: sp.title });
      db.activePipelines.set(std.id, { standard_id: std.id, pipeline_version: 'std-b-0.9.0', job_id: null });
      const { chunk } = db.addSectionAndChunk({
        standardId: std.id, pipelineVersion: 'std-b-0.9.0', clauseNo: '1',
        sectionTitle: 'Phạm vi áp dụng', headingPath: '1 Phạm vi áp dụng',
        chunkKey: `${sp.base}-1`, content: `Phạm vi áp dụng của ${sp.title}.`, pdfPageStart: 5
      });
      const vec = (await embedder.embedDocuments([chunk.content]))[0];
      db.embeddings.push({
        chunk_id: chunk.id, embedding_model_id: 'gemini-embedding-001',
        embedding_dim: DEFAULT_STANDARDS_EMBED_DIM, embedding: vec,
        embed_text_sha256: computeEmbedTextSha256(buildStandardChunkEmbedText(chunk.heading_path, chunk.content))
      });
    }
    clearStandardDfCache();
    return { db, embedder, user };
  }

  it('retrieve overview: mode overview, catalog khớp chủ đề, chunk đa tiêu chuẩn', async () => {
    const { db, embedder, user } = await setupOverview();
    const res = await retrieveStandards('tiêu chuẩn về đường sắt', { pool: db.asPool(), embedder, user });
    expect(res.mode).toBe('overview');
    expect(res.catalog?.map((c) => c.code_display)).toEqual(
      expect.arrayContaining(['TCVN 14575:2025', 'TCVN 14577:2025'])
    );
    expect(res.visibleStandardsCount).toBe(3);
    expect(new Set(res.chunks.map((c) => c.normalized_code)).size).toBeGreaterThan(1);
  });

  it('chat overview: LLM không citation -> fallback danh mục, không từ chối trắng', async () => {
    const { db, embedder, user } = await setupOverview();
    const llm = new FakeLlmClient(() => ({ insufficient: false, answer: 'Tổng hợp chung.', citations: [] }));
    const res = await chatStandards('tiêu chuẩn về đường sắt', {
      pool: db.asPool(), embedder, llm, user, skipDbLog: true
    });
    expect(res.mode).toBe('overview');
    expect(res.gateBranch).toBe('d');
    expect(res.answer).toContain('TCVN 14575:2025');
    expect(res.warnings).toContain('overview_catalog_fallback');
  });

  it('chat overview: citation xác thực được thì giữ câu tổng hợp của LLM', async () => {
    const { db, embedder, user } = await setupOverview();
    const llm = new FakeLlmClient((req) => {
      const m = /\[#1\][^\n]*\n([^\n]+)/.exec(req.userPrompt);
      return {
        insufficient: false,
        answer: 'Tổng quan đường sắt trong kho.',
        citations: m ? [{ chunk: 1, quote: m[1].split(' ').slice(0, 5).join(' ') }] : []
      };
    });
    const res = await chatStandards('tiêu chuẩn về đường sắt', {
      pool: db.asPool(), embedder, llm, user, skipDbLog: true
    });
    expect(res.gateBranch).toBe('d');
    expect(res.citations.length).toBeGreaterThan(0);
    expect(res.answer).toContain('Tổng quan');
  });
});
