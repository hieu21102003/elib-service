import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import type pg from 'pg';
import { createPool } from '../src/db.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';
import type { StandardRow } from '../src/standards/repository.js';
import {
  assertWorkDirOutsideRepo,
  DEFAULT_PIPELINE_VERSION,
  loadAndValidateJobBundle,
  SUPPORTED_SCHEMA_VERSION,
  T3SectionSchema,
  type JobArtifactsBundle
} from '../src/standards/ingest/schema.js';
import {
  resolveDocumentFileId,
  resolveStandardTarget
} from '../src/standards/ingest/resolver.js';
import {
  assertStageATablesPresent,
  ingestStandardJob
} from '../src/standards/ingest/ingester.js';
import { buildPilotReportData, writePilotReports } from '../src/standards/ingest/report.js';
import {
  parseIngestStandardsArgs,
  runIngestStandards
} from '../src/scripts/ingest-standards.js';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

function makeSyntheticBundle(
  jobDir: string,
  overrides: {
    fileSha?: string;
    codeRaw?: string | null;
    year?: number | null;
    titleVi?: string | null;
    titleEn?: string | null;
    needsManual?: boolean;
    ambiguityReasons?: string[];
    t5Decision?: 'auto_ingest' | 'needs_review' | 'reject';
    t5Reasons?: string[];
  } = {}
): JobArtifactsBundle {
  const fileSha = overrides.fileSha ?? 'a'.repeat(64);
  const codeRaw = overrides.codeRaw === undefined ? 'TCVN 9143:2022' : overrides.codeRaw;
  const year = overrides.year === undefined ? 2022 : overrides.year;
  const titleVi = overrides.titleVi === undefined ? 'Công trình thủy lợi - Tính toán thấm' : overrides.titleVi;
  const titleEn = overrides.titleEn === undefined ? null : overrides.titleEn;
  const needsManual = overrides.needsManual ?? false;
  const ambiguityReasons = overrides.ambiguityReasons ?? [];
  const t5Decision = overrides.t5Decision ?? 'auto_ingest';
  const t5Reasons = overrides.t5Reasons ?? [];

  const gateStatus: 'pass' | 'warn' | 'fail' =
    t5Decision === 'reject' ? 'fail' : t5Decision === 'needs_review' ? 'warn' : 'pass';
  const makeGate = (gate: 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7', name: string) => ({
    gate,
    name,
    status: gate === 'G1' ? gateStatus : ('pass' as const),
    metrics: {},
    thresholds: {},
    reasons: gate === 'G1' ? t5Reasons : []
  });

  const t0 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    file_sha256: fileSha,
    source_filename: 'TCVN_9143_2022.pdf',
    file_size_bytes: 12345,
    page_count: 2,
    duplicate_filenames: [],
    code_candidates: codeRaw
      ? [{ value_raw: codeRaw, source: 'first_pages' as const, page_index: 1, confidence: 0.96 }]
      : [],
    year_candidates: year
      ? [{ value: year, source: 'first_pages' as const, page_index: 1, confidence: 0.96 }]
      : [],
    title_candidates: titleVi
      ? [{ value: titleVi, language: 'vi' as const, source: 'first_pages' as const, page_index: 1, confidence: 0.85 }]
      : [],
    selected_code_raw: codeRaw,
    selected_year: year,
    selected_title_vi: titleVi,
    selected_title_en: titleEn,
    metadata_confidence: needsManual ? 0.45 : 0.92,
    needs_manual_review: needsManual,
    ambiguity_reasons: ambiguityReasons
  };

  const t1 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    total_pages: 2,
    pages: [
      {
        pdf_page_index: 1,
        printed_page_label: 'i',
        char_count: 200,
        word_count: 30,
        image_count: 0,
        cid_count: 0,
        garbled_char_count: 0,
        broken_diacritic_count: 0,
        flags: [],
        is_anomalous: false
      },
      {
        pdf_page_index: 2,
        printed_page_label: '1',
        char_count: 500,
        word_count: 80,
        image_count: 0,
        cid_count: 0,
        garbled_char_count: 0,
        broken_diacritic_count: 0,
        flags: [],
        is_anomalous: false
      }
    ],
    summary: {
      total_pages: 2,
      anomalous_pages: 0,
      blank_pages: 0,
      image_only_pages: 0,
      garbled_pages: 0,
      broken_diacritic_pages: 0,
      low_char_coverage_pages: 0,
      total_chars: 700,
      garbled_ratio: 0,
      broken_diacritic_ratio: 0,
      text_coverage_ratio: 1
    }
  };

  const t2 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    total_pages: 2,
    pages: [
      {
        pdf_page_index: 1,
        printed_page_label: 'i',
        is_two_column: false,
        body_lines: [],
        removed_headers_footers: [],
        removed_watermarks: []
      },
      {
        pdf_page_index: 2,
        printed_page_label: '1',
        is_two_column: false,
        body_lines: [],
        removed_headers_footers: [],
        removed_watermarks: []
      }
    ],
    tables: [
      {
        artifact_key: 'table:p2:0',
        label: 'Bảng 1',
        caption: 'Bảng 1 - Thông số thiết kế',
        notes: [],
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_label: '1',
        bbox: [50, 100, 400, 200] as [number, number, number, number],
        extraction_method: 'lines' as const,
        is_multipage: false,
        row_count: 2,
        col_count: 2,
        rows: [
          ['Cột A', 'Cột B'],
          ['1', '2']
        ],
        representation_format: 'markdown' as const,
        representation: '| Cột A | Cột B |\n| --- | --- |\n| 1 | 2 |',
        extraction_confidence: 0.9,
        use_original_image: false,
        crop_image_ref: null
      }
    ],
    formulas: [],
    figures: []
  };

  const t3 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    sections: [
      {
        section_key: 'main:4#0',
        parent_section_key: null,
        clause_no: '4',
        title: 'Yêu cầu chung',
        heading_path: '4 Yêu cầu chung',
        section_role: 'main' as const,
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_start: '1',
        printed_page_end: '1',
        position: 0,
        is_synthetic: false
      },
      {
        section_key: 'main:4.1#1',
        parent_section_key: 'main:4#0',
        clause_no: '4.1',
        title: 'Vật liệu',
        heading_path: '4 Yêu cầu chung > 4.1 Vật liệu',
        section_role: 'main' as const,
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_start: '1',
        printed_page_end: '1',
        position: 1,
        is_synthetic: false
      }
    ],
    toc_reconciliation: {
      has_printed_toc: false,
      toc_page_indices: [],
      toc_entry_count: 0,
      matched_count: 0,
      missing_in_body: []
    },
    citations: [
      {
        document_order: 0,
        source_section_key: 'main:4.1#1',
        source_pdf_page: 2,
        target_code_raw: 'TCVN 4253:2012',
        citation_type: 'inline' as const,
        context_snippet: 'Theo TCVN 4253:2012.'
      },
      {
        document_order: 1,
        source_section_key: 'main:4.1#1',
        source_pdf_page: 2,
        target_code_raw: 'TCVN 4253:2012',
        citation_type: 'inline' as const,
        context_snippet: 'Kiểm tra theo TCVN 4253:2012.'
      },
      {
        document_order: 2,
        source_section_key: 'main:4.1#1',
        source_pdf_page: 2,
        target_code_raw: 'ISO 9001:2015',
        citation_type: 'normative' as const,
        context_snippet: 'ISO 9001:2015'
      }
    ]
  };

  const t4 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    token_estimation_rule: 'ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace))',
    max_estimated_tokens: 1600,
    chunk_count: 2,
    chunks: [
      {
        chunk_key: 'c:0000:main:4.1#1:text',
        section_key: 'main:4.1#1',
        position: 0,
        chunk_type: 'text' as const,
        section_role: 'main' as const,
        heading_path: '4 Yêu cầu chung > 4.1 Vật liệu',
        content: 'Nội dung điều khoản 4.1 kiểm tra theo TCVN 4253:2012.',
        token_count: 26,
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_label: '1',
        bbox: [50, 60, 400, 90] as [number, number, number, number],
        extraction_confidence: 0.95,
        flags: [],
        artifact_key: null
      },
      {
        chunk_key: 'c:0001:main:4.1#1:table',
        section_key: 'main:4.1#1',
        position: 1,
        chunk_type: 'table' as const,
        section_role: 'main' as const,
        heading_path: '4 Yêu cầu chung > 4.1 Vật liệu',
        content: 'Bảng 1 - Thông số thiết kế\n| Cột A | Cột B |\n| --- | --- |\n| 1 | 2 |',
        token_count: 34,
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_label: '1',
        bbox: [50, 100, 400, 200] as [number, number, number, number],
        extraction_confidence: 0.9,
        flags: [],
        artifact_key: 'table:p2:0'
      }
    ]
  };

  const t5 = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    thresholds_version: '1.0.0',
    thresholds: { g2_min_text_coverage_ratio: 0.7 },
    gates: {
      G1: makeGate('G1', 'Metadata'),
      G2: makeGate('G2', 'TextCoverage'),
      G3: makeGate('G3', 'GarbledText'),
      G4: makeGate('G4', 'Structure'),
      G5: makeGate('G5', 'Chunks'),
      G6: makeGate('G6', 'TablesAndFormulas'),
      G7: makeGate('G7', 'Citations')
    },
    decision: t5Decision,
    reasons: t5Reasons
  };

  const stageObj = { status: 'completed' as const, duration_ms: 12, updated_at: '2026-12-08T00:00:00Z', error: null };
  const manifest = {
    schema_version: SUPPORTED_SCHEMA_VERSION as '1.0.0',
    pipeline_version: DEFAULT_PIPELINE_VERSION,
    file_sha256: fileSha,
    source_filename: 'TCVN_9143_2022.pdf',
    file_size_bytes: 12345,
    page_count: 2,
    duplicate_filenames: [],
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
    artifacts: {
      T0: { path: 't0.json', sha256: sha256(JSON.stringify(t0)) },
      T1: { path: 't1.json', sha256: sha256(JSON.stringify(t1)) },
      T2: { path: 't2-raw.json', sha256: sha256(JSON.stringify(t2)) },
      T3: { path: 't3-structure.json', sha256: sha256(JSON.stringify(t3)) },
      T4: { path: 't4-chunks.json', sha256: sha256(JSON.stringify(t4)) },
      T5: { path: 't5-quality.json', sha256: sha256(JSON.stringify(t5)) }
    },
    stages: {
      T0: stageObj,
      T1: stageObj,
      T2: stageObj,
      T3: stageObj,
      T4: stageObj,
      T5: stageObj
    }
  };

  return { jobDir, manifest, t0, t1, t2, t3, t4, t5 };
}

async function writeBundleToDisk(bundle: JobArtifactsBundle): Promise<void> {
  await mkdir(bundle.jobDir, { recursive: true });
  const files: Array<[keyof typeof bundle.manifest.artifacts, string, unknown]> = [
    ['T0', 't0.json', bundle.t0],
    ['T1', 't1.json', bundle.t1],
    ['T2', 't2-raw.json', bundle.t2],
    ['T3', 't3-structure.json', bundle.t3],
    ['T4', 't4-chunks.json', bundle.t4],
    ['T5', 't5-quality.json', bundle.t5]
  ];
  for (const [st, rel, data] of files) {
    const content = JSON.stringify(data, null, 2) + '\n';
    bundle.manifest.artifacts[st] = { path: rel, sha256: sha256(content) };
    await writeFile(path.join(bundle.jobDir, rel), content, 'utf8');
  }
  await writeFile(
    path.join(bundle.jobDir, 'manifest.json'),
    JSON.stringify(bundle.manifest, null, 2) + '\n',
    'utf8'
  );
}

interface IngestFakeSnapshot {
  standards: Map<string, StandardRow>;
  jobs: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  reports: Array<Record<string, unknown>>;
  pages: Array<Record<string, unknown>>;
  sections: Array<Record<string, unknown>>;
  chunks: Array<Record<string, unknown>>;
  tablesFormulas: Array<Record<string, unknown>>;
  citations: Array<Record<string, unknown>>;
  activePipelines: Map<string, { standard_id: string; pipeline_version: string; job_id: string }>;
}

class IngestFakePool {
  standards = new Map<string, StandardRow>();
  documentFiles: Array<{ id: string; checksum_sha256: string }> = [];
  jobs: Array<Record<string, unknown>> = [];
  events: Array<Record<string, unknown>> = [];
  reports: Array<Record<string, unknown>> = [];
  pages: Array<Record<string, unknown>> = [];
  sections: Array<Record<string, unknown>> = [];
  chunks: Array<Record<string, unknown>> = [];
  tablesFormulas: Array<Record<string, unknown>> = [];
  citations: Array<Record<string, unknown>> = [];
  activePipelines = new Map<string, { standard_id: string; pipeline_version: string; job_id: string }>();
  failOnTableInsert = false;
  missingTable: string | null = null;
  private txSnapshot: IngestFakeSnapshot | null = null;
  private seq = 0;

  private cloneSnapshot(): IngestFakeSnapshot {
    return {
      standards: new Map([...this.standards.entries()].map(([k, v]) => [k, { ...v }])),
      jobs: this.jobs.map((r) => ({ ...r })),
      events: this.events.map((r) => ({ ...r })),
      reports: this.reports.map((r) => ({ ...r })),
      pages: this.pages.map((r) => ({ ...r })),
      sections: this.sections.map((r) => ({ ...r })),
      chunks: this.chunks.map((r) => ({ ...r })),
      tablesFormulas: this.tablesFormulas.map((r) => ({ ...r })),
      citations: this.citations.map((r) => ({ ...r })),
      activePipelines: new Map([...this.activePipelines.entries()].map(([k, v]) => [k, { ...v }]))
    };
  }

  private restoreSnapshot(snap: IngestFakeSnapshot): void {
    this.standards = snap.standards;
    this.jobs = snap.jobs;
    this.events = snap.events;
    this.reports = snap.reports;
    this.pages = snap.pages;
    this.sections = snap.sections;
    this.chunks = snap.chunks;
    this.tablesFormulas = snap.tablesFormulas;
    this.citations = snap.citations;
    this.activePipelines = snap.activePipelines;
  }

  async connect() {
    return {
      query: this.query.bind(this),
      release: () => undefined
    };
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s === 'BEGIN') {
      this.txSnapshot = this.cloneSnapshot();
      return { rows: [] };
    }
    if (s === 'COMMIT') {
      this.txSnapshot = null;
      return { rows: [] };
    }
    if (s === 'ROLLBACK') {
      if (this.txSnapshot) this.restoreSnapshot(this.txSnapshot);
      this.txSnapshot = null;
      return { rows: [] };
    }

    if (s === 'SELECT to_regclass($1) AS tbl') {
      const target = String(params[0]).replace(/^public\./, '');
      return { rows: [{ tbl: target === this.missingTable ? null : `public.${target}` }] };
    }

    if (s.startsWith('SELECT * FROM standards WHERE normalized_code = ANY($1)')) {
      const candidates = params[0] as string[];
      const matches = [...this.standards.values()].filter(
        (r) => candidates.includes(r.normalized_code) || (r.code_key_raw && candidates.includes(r.code_key_raw))
      );
      return { rows: matches as unknown as Record<string, unknown>[] };
    }

    if (s.startsWith('SELECT id, normalized_code, code_key_raw, detail_level FROM standards WHERE normalized_code = ANY($1)')) {
      const candidates = params[0] as string[];
      const matches = [...this.standards.values()]
        .filter(
          (r) =>
            candidates.includes(r.normalized_code) ||
            (r.code_key_raw && candidates.includes(r.code_key_raw))
        )
        .map((r) => ({
          id: r.id,
          normalized_code: r.normalized_code,
          code_key_raw: r.code_key_raw,
          detail_level: r.detail_level
        }));
      return { rows: matches };
    }

    if (s.startsWith('SELECT id FROM document_files WHERE checksum_sha256 = $1')) {
      const matches = this.documentFiles
        .filter((d) => d.checksum_sha256 === params[0])
        .slice(0, 2)
        .map((d) => ({ id: d.id }));
      return { rows: matches };
    }

    if (s.startsWith('SELECT id, standard_id, document_file_id, status FROM standard_ingestion_jobs')) {
      const row = this.jobs.find(
        (j) => j.file_sha256 === params[0] && j.pipeline_version === params[1]
      );
      return { rows: row ? [row] : [] };
    }

    if (s.startsWith("SELECT id FROM standard_ingestion_jobs WHERE standard_id = $1 AND pipeline_version = $2 AND status = 'auto_ingested'")) {
      const row = this.jobs.find(
        (j) =>
          j.standard_id === params[0] &&
          j.pipeline_version === params[1] &&
          j.status === 'auto_ingested' &&
          j.file_sha256 !== params[2]
      );
      return { rows: row ? [{ id: row.id }] : [] };
    }

    if (s.startsWith('INSERT INTO standards')) {
      const id = randomUUID();
      const now = new Date();
      const row: StandardRow = {
        id,
        org: (params[0] as string | null) ?? null,
        number: (params[1] as string | null) ?? null,
        part: (params[2] as string | null) ?? null,
        year: (params[3] as number | null) ?? null,
        amendment: (params[4] as string | null) ?? null,
        suffix: (params[5] as string | null) ?? null,
        normalized_code: String(params[6]),
        base_key: String(params[7]),
        code_key_raw: (params[8] as string | null) ?? null,
        code_display: String(params[9]),
        title_vi: (params[10] as string | null) ?? null,
        title_en: (params[11] as string | null) ?? null,
        status: 'Unknown',
        issued_date: null,
        effective_date: null,
        ics: null,
        detail_level: 'summary',
        parse_confidence: String(params[12]),
        is_amendment: Boolean(params[13]),
        amendment_year: (params[14] as number | null) ?? null,
        is_draft: Boolean(params[15]),
        needs_review: Boolean(params[16]),
        last_verified_at: null,
        created_at: now,
        updated_at: now,
        distribution_scope: 'internal_only'
      };
      this.standards.set(row.normalized_code, row);
      return { rows: [{ id }] };
    }

    if (s.startsWith('INSERT INTO standard_ingestion_jobs')) {
      const existing = this.jobs.find(
        (j) => j.file_sha256 === params[2] && j.pipeline_version === params[4]
      );
      if (existing) {
        existing.standard_id = params[0];
        existing.document_file_id = params[1];
        existing.source_filename = params[3];
        existing.status = params[5];
        existing.error_message = params[7];
        return { rows: [{ id: existing.id }] };
      }
      const id = randomUUID();
      this.jobs.push({
        id,
        standard_id: params[0],
        document_file_id: params[1],
        file_sha256: params[2],
        source_filename: params[3],
        pipeline_version: params[4],
        status: params[5],
        error_message: params[7]
      });
      return { rows: [{ id }] };
    }

    if (s.startsWith('DELETE FROM standard_ingestion_events')) {
      this.events = this.events.filter((e) => e.job_id !== params[0]);
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_ingestion_events')) {
      this.events.push({ job_id: params[0], stage: params[1], status: params[2], duration_ms: params[3] });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_quality_reports')) {
      const existing = this.reports.find((r) => r.job_id === params[0]);
      if (existing) {
        existing.standard_id = params[1];
        existing.decision = params[3];
        return { rows: [] };
      }
      this.reports.push({
        id: randomUUID(),
        job_id: params[0],
        standard_id: params[1],
        pipeline_version: params[2],
        decision: params[3]
      });
      return { rows: [] };
    }

    if (s.startsWith('DELETE FROM standard_citations')) {
      this.citations = this.citations.filter(
        (c) => !(c.source_standard_id === params[0] && c.pipeline_version === params[1])
      );
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM standard_tables_formulas')) {
      this.tablesFormulas = this.tablesFormulas.filter(
        (t) => !(t.standard_id === params[0] && t.pipeline_version === params[1])
      );
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM standard_chunks')) {
      this.chunks = this.chunks.filter(
        (c) => !(c.standard_id === params[0] && c.pipeline_version === params[1])
      );
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM standard_sections')) {
      this.sections = this.sections.filter(
        (x) => !(x.standard_id === params[0] && x.pipeline_version === params[1])
      );
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM standard_pages')) {
      this.pages = this.pages.filter(
        (p) => !(p.standard_id === params[0] && p.pipeline_version === params[1])
      );
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_pages')) {
      this.pages.push({ standard_id: params[0], job_id: params[1], pdf_page_index: params[2] });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_sections')) {
      const id = randomUUID();
      this.sections.push({
        id,
        standard_id: params[0],
        parent_id: params[2],
        section_key: params[3],
        clause_no: params[4],
        title: params[5],
        position: params[12]
      });
      return { rows: [{ id }] };
    }

    if (s.startsWith('INSERT INTO standard_chunks')) {
      this.seq += 1;
      const id = String(this.seq);
      this.chunks.push({
        id,
        standard_id: params[0],
        section_id: params[2],
        chunk_key: params[3]
      });
      return { rows: [{ id }] };
    }

    if (s.startsWith('INSERT INTO standard_tables_formulas')) {
      if (this.failOnTableInsert) {
        throw new Error('Injected failure during standard_tables_formulas insert');
      }
      this.tablesFormulas.push({
        standard_id: params[0],
        section_id: params[2],
        chunk_id: params[3],
        kind: s.includes("'table'") ? 'table' : 'formula',
        artifact_key: params[4]
      });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_citations')) {
      this.citations.push({
        source_standard_id: params[0],
        source_section_id: params[2],
        source_pdf_page: params[3],
        occurrence_index: params[4],
        target_code_raw: params[5],
        target_norm: params[6],
        target_standard_id: params[8],
        link_status: params[9],
        citation_type: params[10]
      });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO standard_active_pipelines')) {
      this.activePipelines.set(String(params[0]), {
        standard_id: String(params[0]),
        pipeline_version: String(params[1]),
        job_id: String(params[2])
      });
      return { rows: [] };
    }

    throw new Error(`IngestFakePool: SQL chưa hỗ trợ: ${s}`);
  }

  asPool(): pg.Pool {
    return this as unknown as pg.Pool;
  }
}

function makeExistingStd(overrides: Partial<StandardRow> = {}): StandardRow {
  const now = new Date('2026-12-01T00:00:00Z');
  const norm = overrides.normalized_code ?? 'TCVN9143:2022';
  return {
    id: randomUUID(),
    org: 'TCVN',
    number: '9143',
    part: null,
    year: 2022,
    amendment: null,
    suffix: null,
    normalized_code: norm,
    base_key: 'TCVN9143',
    code_key_raw: norm,
    code_display: 'TCVN 9143:2022',
    title_vi: 'Tiêu chuẩn đã có sẵn',
    title_en: null,
    status: 'Active',
    issued_date: '2022-01-01',
    effective_date: null,
    ics: null,
    detail_level: 'full',
    parse_confidence: '0.95',
    is_amendment: false,
    amendment_year: null,
    is_draft: false,
    needs_review: false,
    last_verified_at: now,
    created_at: now,
    updated_at: now,
    distribution_scope: 'internal_only',
    ...overrides
  };
}

describe('Schema validation & ranh giới work-dir ngoài repo', () => {
  it('chặn thư mục làm việc nằm trong repository', () => {
    expect(() => assertWorkDirOutsideRepo(path.join(process.cwd(), 'tmp', 'stage-b-bad'))).toThrow(
      /NGOÀI repository/
    );
    expect(() => assertWorkDirOutsideRepo(process.cwd())).toThrow(/NGOÀI repository/);
    const ext = assertWorkDirOutsideRepo(path.join(tmpdir(), 'std-b-safe-work'));
    expect(path.isAbsolute(ext)).toBe(true);
  });

  it('validate JSON đúng/sai schema và chặn checksum mismatch trước khi chạm DB', async () => {
    const work = await mkdtemp(path.join(tmpdir(), 'std-b-schema-'));
    tempDirs.push(work);
    const jobDir = path.join(work, 'jobs', 'a'.repeat(64), DEFAULT_PIPELINE_VERSION);
    const bundle = makeSyntheticBundle(jobDir);
    await writeBundleToDisk(bundle);

    const loaded = await loadAndValidateJobBundle(jobDir);
    expect(loaded.t0.selected_code_raw).toBe('TCVN 9143:2022');

    // Sai checksum khi sửa t4-chunks.json
    await writeFile(path.join(jobDir, 't4-chunks.json'), '{"broken": true}\n', 'utf8');
    await expect(loadAndValidateJobBundle(jobDir)).rejects.toThrow(/Checksum SHA-256 không khớp/);

    // Thiếu trường bắt buộc trong JSON (cập nhật lại checksum giả để kiểm tra zod)
    const badT0 = { ...bundle.t0 } as Record<string, unknown>;
    delete badT0.file_sha256;
    const badT0Str = JSON.stringify(badT0);
    await writeFile(path.join(jobDir, 't0.json'), badT0Str, 'utf8');
    bundle.manifest.artifacts.T0!.sha256 = sha256(badT0Str);
    await writeFile(path.join(jobDir, 'manifest.json'), JSON.stringify(bundle.manifest), 'utf8');
    await expect(loadAndValidateJobBundle(jobDir)).rejects.toThrow();
  });

  it('chấp nhận section synthetic title rỗng nhưng chặn section thường thiếu title và nạp sạch', async () => {
    const baseSection = {
      section_key: 'main:5:syn#0',
      parent_section_key: null,
      clause_no: '5',
      heading_path: '5',
      section_role: 'main' as const,
      pdf_page_start: 2,
      pdf_page_end: 2,
      printed_page_start: '1',
      printed_page_end: '1',
      position: 0
    };
    const parsedSyn = T3SectionSchema.parse({
      ...baseSection,
      title: '',
      is_synthetic: true
    });
    expect(parsedSyn.is_synthetic).toBe(true);
    expect(parsedSyn.title).toBe('');

    expect(() =>
      T3SectionSchema.parse({
        ...baseSection,
        section_key: 'main:5#0',
        title: '   ',
        is_synthetic: false
      })
    ).toThrow(/Non-synthetic sections must have a non-empty title/);

    const work = await mkdtemp(path.join(tmpdir(), 'std-b-syn-ingest-'));
    tempDirs.push(work);
    const jobDir = path.join(work, 'jobs', 'b'.repeat(64), DEFAULT_PIPELINE_VERSION);
    const bundle = makeSyntheticBundle(jobDir, { fileSha: 'b'.repeat(64), codeRaw: 'TCVN 14577:2025' });
    bundle.t3.sections = [
      parsedSyn,
      {
        section_key: 'main:5.1#1',
        parent_section_key: parsedSyn.section_key,
        clause_no: '5.1',
        title: 'Yêu cầu chi tiết',
        heading_path: '5 > 5.1 Yêu cầu chi tiết',
        section_role: 'main',
        pdf_page_start: 2,
        pdf_page_end: 2,
        printed_page_start: '1',
        printed_page_end: '1',
        position: 1,
        is_synthetic: false
      }
    ];
    bundle.t4.chunks[0].section_key = 'main:5.1#1';
    bundle.t4.chunks[1].section_key = 'main:5.1#1';
    bundle.t3.citations.forEach((c) => {
      c.source_section_key = 'main:5.1#1';
    });
    await writeBundleToDisk(bundle);
    const loaded = await loadAndValidateJobBundle(jobDir);
    const db = new IngestFakePool();
    const res = await ingestStandardJob(db.asPool(), loaded);
    expect(res.action).toBe('ingested');
    expect(db.sections).toHaveLength(2);
    expect(db.sections[0].title).toBe('');
  });
});

describe('Resolver: lightNormalizeCode, các trường hợp khớp và document_file_id', () => {
  it('xử lý khớp duy nhất, khớp nhiều, chỉ khớp stub, tạo mới và thiếu tiêu đề', async () => {
    const db = new IngestFakePool();
    const t0Base = makeSyntheticBundle('/tmp/j').t0;

    // 1. Chưa có bản ghi + auto_ingest + đủ năm & tiêu đề -> create_new (không bịa năm/phần)
    const createRes = await resolveStandardTarget(db.asPool(), t0Base, 'auto_ingest');
    expect(createRes.outcome).toBe('create_new');
    if (createRes.outcome === 'create_new') {
      expect(createRes.normalized.normalized_code).toBe('TCVN9143:2022');
      expect(createRes.normalized.year).toBe(2022);
    }

    // 2. Thiếu tiêu đề -> needs_review, không tạo bản ghi dở dang
    const missingTitle = await resolveStandardTarget(
      db.asPool(),
      { ...t0Base, selected_title_vi: null, selected_title_en: null },
      'auto_ingest'
    );
    expect(missingTitle.outcome).toBe('needs_review');

    // 3. Khớp stub duy nhất -> needs_review (không nạp nội dung vào stub)
    const stubStd = makeExistingStd({
      normalized_code: 'TCVN9143:2022',
      detail_level: 'stub',
      status: 'Unknown'
    });
    db.standards.set('TCVN9143:2022', stubStd);
    const stubRes = await resolveStandardTarget(db.asPool(), t0Base, 'auto_ingest');
    expect(stubRes.outcome).toBe('needs_review');
    if (stubRes.outcome === 'needs_review') expect(stubRes.reason).toBe('matched_stub_only');

    // 4. Khớp duy nhất non-stub -> resolved_existing
    const realStd = makeExistingStd({
      normalized_code: 'TCVN9143:2022',
      detail_level: 'full',
      status: 'Active'
    });
    db.standards.set('TCVN9143:2022', realStd);
    const hit = await resolveStandardTarget(db.asPool(), t0Base, 'auto_ingest');
    expect(hit.outcome).toBe('resolved_existing');

    // 5. Khớp nhiều bản ghi (vd 1 theo normalized_code, 1 theo code_key_raw) -> needs_review
    const dupAlias = makeExistingStd({
      normalized_code: 'TCVN9143-ALIAS:2022',
      code_key_raw: 'TCVN9143:2022'
    });
    db.standards.set('TCVN9143-ALIAS:2022', dupAlias);
    const multiHit = await resolveStandardTarget(db.asPool(), t0Base, 'auto_ingest');
    expect(multiHit.outcome).toBe('needs_review');
    if (multiHit.outcome === 'needs_review') expect(multiHit.reason).toBe('multiple_standards_matched');

    // 6. document_file_id: 0 -> null, 1 -> matched, >1 -> null
    const sha = 'b'.repeat(64);
    expect((await resolveDocumentFileId(db.asPool(), sha)).documentFileId).toBeNull();
    db.documentFiles.push({ id: 'docfile-1', checksum_sha256: sha });
    expect((await resolveDocumentFileId(db.asPool(), sha)).documentFileId).toBe('docfile-1');
    db.documentFiles.push({ id: 'docfile-2', checksum_sha256: sha });
    const multiDoc = await resolveDocumentFileId(db.asPool(), sha);
    expect(multiDoc.documentFileId).toBeNull();
    expect(multiDoc.note).toBe('multiple_matching_document_files');
  });
});

describe('Ingester: idempotency, conflict khác hash, transaction rollback, occurrence_index & dry-run', () => {
  it('chạy 2 lần cùng file không nhân bản, giữ nguyên metadata bản ghi có sẵn và đánh occurrence_index đúng', async () => {
    const db = new IngestFakePool();
    const existing = makeExistingStd({
      normalized_code: 'TCVN9143:2022',
      status: 'Active',
      detail_level: 'full',
      distribution_scope: 'restricted_external'
    });
    db.standards.set(existing.normalized_code, existing);
    // Đích viện dẫn đã có sẵn TCVN 4253:2012 (summary -> linked); ISO 9001:2015 chưa có (unlinked)
    const citTarget = makeExistingStd({
      normalized_code: 'TCVN4253:2012',
      base_key: 'TCVN4253',
      detail_level: 'summary'
    });
    db.standards.set(citTarget.normalized_code, citTarget);

    const bundle = makeSyntheticBundle('/tmp/job1');

    // Dry-run không ghi gì vào DB
    const dry = await ingestStandardJob(db.asPool(), bundle, { dryRun: true });
    expect(dry.action).toBe('dry_run');
    expect(dry.decision).toBe('auto_ingest');
    expect(db.jobs).toHaveLength(0);
    expect(db.chunks).toHaveLength(0);

    // Nạp lần 1
    const r1 = await ingestStandardJob(db.asPool(), bundle);
    expect(r1.action).toBe('ingested');
    expect(r1.decision).toBe('auto_ingest');
    expect(r1.createdNewStandard).toBe(false);
    expect(db.jobs).toHaveLength(1);
    expect(db.pages).toHaveLength(2);
    expect(db.sections).toHaveLength(2);
    expect(db.chunks).toHaveLength(2);
    expect(db.tablesFormulas).toHaveLength(1);
    expect(db.citations).toHaveLength(3);

    // Kiểm tra occurrence_index cho TCVN 4253:2012 nhắc 2 lần trong cùng section+trang -> 0, 1
    const c4253 = db.citations.filter((c) => c.target_norm === 'TCVN4253:2012');
    expect(c4253.map((c) => c.occurrence_index)).toEqual([0, 1]);
    expect(c4253.every((c) => c.link_status === 'linked')).toBe(true);
    const cIso = db.citations.find((c) => c.target_norm === 'ISO9001:2015');
    expect(cIso?.link_status).toBe('unlinked');
    expect(cIso?.target_standard_id).toBeNull();

    // Không ghi đè metadata của bản ghi có sẵn
    expect(existing.status).toBe('Active');
    expect(existing.distribution_scope).toBe('restricted_external');

    // Nạp lần 2 cùng file & pipeline_version -> idempotent, 0 bản ghi trùng
    const r2 = await ingestStandardJob(db.asPool(), bundle);
    expect(r2.action).toBe('already_ingested');
    expect(db.jobs).toHaveLength(1);
    expect(db.chunks).toHaveLength(2);
    expect(db.citations).toHaveLength(3);
  });

  it('cùng standard + khác file hash + cùng pipeline_version -> needs_review, không ghi đè nội dung cũ', async () => {
    const db = new IngestFakePool();
    const bundle1 = makeSyntheticBundle('/tmp/j1', { fileSha: '1'.repeat(64) });
    const bundle2 = makeSyntheticBundle('/tmp/j2', { fileSha: '2'.repeat(64) });

    const r1 = await ingestStandardJob(db.asPool(), bundle1);
    expect(r1.decision).toBe('auto_ingest');
    expect(db.chunks).toHaveLength(2);

    const r2 = await ingestStandardJob(db.asPool(), bundle2);
    expect(r2.decision).toBe('needs_review');
    expect(r2.quality.reasons).toContain('G1:conflict_different_file_hash');
    expect(db.chunks).toHaveLength(2); // Nội dung cũ giữ nguyên không bị ghi đè
    expect(db.jobs).toHaveLength(2);

    // Chạy lại job needs_review -> giữ nguyên quyết định (sticky)
    const r2Again = await ingestStandardJob(db.asPool(), bundle2);
    expect(r2Again.action).toBe('unchanged');
    expect(r2Again.decision).toBe('needs_review');
  });

  it('rollback transaction sạch khi lỗi giữa chừng (không để lại pages/sections/chunks dở dang)', async () => {
    const db = new IngestFakePool();
    db.failOnTableInsert = true;
    const bundle = makeSyntheticBundle('/tmp/j-err', { fileSha: '9'.repeat(64) });

    await expect(ingestStandardJob(db.asPool(), bundle)).rejects.toThrow(/Injected failure/);
    expect(db.standards.size).toBe(0);
    expect(db.jobs).toHaveLength(0);
    expect(db.pages).toHaveLength(0);
    expect(db.sections).toHaveLength(0);
    expect(db.chunks).toHaveLength(0);
  });

  it('từ chối chạy nếu thiếu bảng chặng A (không tự chạy migration)', async () => {
    const db = new IngestFakePool();
    db.missingTable = 'standard_chunks';
    await expect(assertStageATablesPresent(db.asPool())).rejects.toThrow(/chạy migration 013/);
  });
});

describe('CLI ingest:standards & báo cáo pilot', () => {
  it('parseIngestStandardsArgs, runIngestStandards và writePilotReports hoạt động end-to-end (FakePool)', async () => {
    const work = await mkdtemp(path.join(tmpdir(), 'std-b-cli-'));
    tempDirs.push(work);

    const b1 = makeSyntheticBundle(path.join(work, 'jobs', '1'.repeat(64), DEFAULT_PIPELINE_VERSION), {
      fileSha: '1'.repeat(64),
      codeRaw: 'TCVN 9143:2022'
    });
    const b2 = makeSyntheticBundle(path.join(work, 'jobs', '2'.repeat(64), DEFAULT_PIPELINE_VERSION), {
      fileSha: '2'.repeat(64),
      codeRaw: null,
      needsManual: true,
      ambiguityReasons: ['no_code_candidate_found'],
      t5Decision: 'reject',
      t5Reasons: ['missing_code_raw']
    });
    await writeBundleToDisk(b1);
    await writeBundleToDisk(b2);

    const parsed = parseIngestStandardsArgs([
      '--work-dir',
      work,
      '--verify-rerun',
      '--write-report'
    ]);
    const db = new IngestFakePool();
    const output = await runIngestStandards(db.asPool(), parsed, 'elib_test');

    expect(output.results).toHaveLength(2);
    expect(output.rerunVerified).toEqual({
      checked: true,
      duplicateJobsCreated: 0,
      duplicateContentRowsCreated: 0
    });
    expect(output.reportPaths).toBeDefined();

    const reportJson = JSON.parse(await readFile(output.reportPaths!.reportJsonPath, 'utf8'));
    const reportMd = await readFile(output.reportPaths!.reportMdPath, 'utf8');
    expect(reportJson.totals.files).toBe(2);
    expect(reportJson.totals.autoIngest + reportJson.totals.needsReview + reportJson.totals.reject).toBe(2);
    expect(reportJson.dbVsJsonReconciliation.jsonTotals).toEqual(
      reportJson.dbVsJsonReconciliation.ingestedTotals
    );
    expect(reportJson.unverifiedPilotCases.length).toBeGreaterThan(0);
    expect(reportMd).toContain('chưa kiểm chứng');
    // Không đưa so sánh PyMuPDF vào báo cáo
    expect(reportMd).not.toMatch(/so sánh PyMuPDF|PyMuPDF vs/i);

    const emptyReport = buildPilotReportData({
      workDir: work,
      pipelineVersion: DEFAULT_PIPELINE_VERSION,
      targetDatabaseName: 'elib_test',
      bundles: [],
      results: []
    });
    expect(emptyReport.totals.files).toBe(0);
    await expect(
      writePilotReports({
        workDir: path.join(process.cwd(), 'tmp', 'bad-report-dir'),
        pipelineVersion: DEFAULT_PIPELINE_VERSION,
        targetDatabaseName: 'elib_test',
        bundles: [],
        results: []
      })
    ).rejects.toThrow(/NGOÀI repository/);
  });
});

// =============================================================================
// Kiểm thử DB thật (chỉ chạy khi ELIB_RUN_DB_TESTS=1 + TEST_DATABASE_URL chứa "test")
// =============================================================================
const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

describe.skipIf(!hasDb)('Stage B Ingest — kiểm thử SQL thật trên PostgreSQL TEST', () => {
  it('nạp idempotent vào schema chặng A, giữ occurrence_index và từ chối cross-hash conflict', async () => {
    const pool = createPool(testDbUrl!);
    const migrationsDir = path.resolve(process.cwd(), 'migrations');

    try {
      await assertSafeTestDatabase(pool, testDbUrl!);

      const stdReg = await pool.query<{ tbl: string | null }>("SELECT to_regclass('public.standards') AS tbl");
      if (stdReg.rows[0]?.tbl) {
        const realStd = await pool.query<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM standards WHERE normalized_code NOT LIKE 'TEST%'"
        );
        if (realStd.rows[0].cnt > 0) {
          throw new Error(
            `[AN TOÀN DB] Từ chối chạy test Stage B trên DB có ${realStd.rows[0].cnt} bản ghi standards thật.`
          );
        }
      }

      const files = [
        '001_init.sql',
        '002_search.sql',
        '003_standards.sql',
        '004_previews.sql',
        '005_user_registration.sql',
        '006_members_visibility.sql',
        '007_standard_files.sql',
        '013_standards_rag_stage_a.sql'
      ];
      for (const f of files) {
        await pool.query(readFileSync(path.join(migrationsDir, f), 'utf8'));
      }

      const sha1 = 'e'.repeat(64);
      const sha2 = 'f'.repeat(64);
      const bundle1 = makeSyntheticBundle('/tmp/pg-b1', {
        fileSha: sha1,
        codeRaw: 'TEST TCVN 9143:2022',
        titleVi: 'Tiêu chuẩn test Stage B'
      });
      const r1 = await ingestStandardJob(pool, bundle1);
      expect(r1.decision).toBe('auto_ingest');
      expect(r1.createdNewStandard).toBe(true);

      const r1Rerun = await ingestStandardJob(pool, bundle1);
      expect(r1Rerun.action).toBe('already_ingested');

      const bundle2 = makeSyntheticBundle('/tmp/pg-b2', {
        fileSha: sha2,
        codeRaw: 'TEST TCVN 9143:2022',
        titleVi: 'Tiêu chuẩn test Stage B'
      });
      const r2 = await ingestStandardJob(pool, bundle2);
      expect(r2.decision).toBe('needs_review');

      // Dọn sạch bản ghi test
      await pool.query('DELETE FROM standard_ingestion_jobs WHERE file_sha256 IN ($1, $2)', [sha1, sha2]);
      await pool.query('DELETE FROM standards WHERE normalized_code = $1', ['TESTTCVN9143:2022']);
    } finally {
      await pool.end();
    }
    // Áp 8 migration + nạp thật mất >5s nên cần timeout 60s như test DB chặng A.
  }, 60_000);
});
