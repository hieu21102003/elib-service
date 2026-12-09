import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const SUPPORTED_SCHEMA_VERSION = '1.0.0';
export const DEFAULT_PIPELINE_VERSION = 'std-b-0.9.0';

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const StageNameSchema = z.enum(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);
export type StageName = z.infer<typeof StageNameSchema>;

const StageStateSchema = z.object({
  status: z.enum(['pending', 'completed', 'failed']),
  duration_ms: z.number().int().min(0).nullable(),
  updated_at: z.string().nullable(),
  error: z.string().nullable()
});

const ArtifactRefSchema = z.object({
  path: z.string().min(1),
  sha256: Sha256Schema
});

export const ManifestSchema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  pipeline_version: z.string().min(1),
  file_sha256: Sha256Schema,
  source_filename: z.string().min(1),
  file_size_bytes: z.number().int().min(1),
  page_count: z.number().int().min(1).nullable(),
  duplicate_filenames: z.array(z.string()).default([]),
  created_at: z.string(),
  updated_at: z.string(),
  artifacts: z.record(StageNameSchema, ArtifactRefSchema),
  stages: z.record(StageNameSchema, StageStateSchema)
});
export type JobManifest = z.infer<typeof ManifestSchema>;

export const T0Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  file_sha256: Sha256Schema,
  source_filename: z.string().min(1),
  file_size_bytes: z.number().int().min(1),
  page_count: z.number().int().min(1),
  duplicate_filenames: z.array(z.string()).default([]),
  code_candidates: z.array(
    z.object({
      value_raw: z.string().min(1),
      source: z.enum(['filename', 'first_pages']),
      page_index: z.number().int().min(1).nullable(),
      confidence: z.number().min(0).max(1)
    })
  ),
  year_candidates: z.array(
    z.object({
      value: z.number().int().min(1000).max(9999),
      source: z.enum(['filename', 'first_pages']),
      page_index: z.number().int().min(1).nullable(),
      confidence: z.number().min(0).max(1)
    })
  ),
  title_candidates: z.array(
    z.object({
      value: z.string().min(1),
      language: z.enum(['vi', 'en', 'unknown']),
      source: z.enum(['filename', 'first_pages']),
      page_index: z.number().int().min(1).nullable(),
      confidence: z.number().min(0).max(1)
    })
  ),
  selected_code_raw: z.string().min(1).nullable(),
  selected_year: z.number().int().min(1000).max(9999).nullable(),
  selected_title_vi: z.string().nullable(),
  selected_title_en: z.string().nullable(),
  metadata_confidence: z.number().min(0).max(1),
  needs_manual_review: z.boolean(),
  ambiguity_reasons: z.array(z.string())
});
export type T0Artifact = z.infer<typeof T0Schema>;

export const T1PageSchema = z.object({
  pdf_page_index: z.number().int().min(1),
  printed_page_label: z.string().nullable(),
  char_count: z.number().int().min(0),
  word_count: z.number().int().min(0),
  image_count: z.number().int().min(0),
  cid_count: z.number().int().min(0),
  garbled_char_count: z.number().int().min(0),
  broken_diacritic_count: z.number().int().min(0),
  flags: z.array(z.string()),
  is_anomalous: z.boolean()
});

export const T1Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  total_pages: z.number().int().min(1),
  pages: z.array(T1PageSchema).min(1),
  summary: z.object({
    total_pages: z.number().int().min(1),
    anomalous_pages: z.number().int().min(0),
    blank_pages: z.number().int().min(0),
    image_only_pages: z.number().int().min(0),
    garbled_pages: z.number().int().min(0),
    broken_diacritic_pages: z.number().int().min(0),
    low_char_coverage_pages: z.number().int().min(0),
    total_chars: z.number().int().min(0),
    garbled_ratio: z.number().min(0),
    broken_diacritic_ratio: z.number().min(0),
    text_coverage_ratio: z.number().min(0).max(1)
  })
});
export type T1Artifact = z.infer<typeof T1Schema>;

const BboxSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable();

export const T2TableSchema = z.object({
  artifact_key: z.string().min(1),
  label: z.string().nullable(),
  caption: z.string().nullable(),
  notes: z.array(z.string()).default([]),
  pdf_page_start: z.number().int().min(1),
  pdf_page_end: z.number().int().min(1),
  printed_page_label: z.string().nullable(),
  bbox: BboxSchema,
  extraction_method: z.enum(['lines', 'borderless_text']),
  is_multipage: z.boolean(),
  row_count: z.number().int().min(1),
  col_count: z.number().int().min(1),
  rows: z.array(z.array(z.string())),
  row_pages: z.array(z.number().int().min(1)).optional(),
  representation_format: z.enum(['markdown', 'html', 'json', 'latex', 'plain_text']).nullable(),
  representation: z.string().nullable(),
  extraction_confidence: z.number().min(0).max(1).nullable(),
  use_original_image: z.boolean(),
  crop_image_ref: z.string().nullable()
});

export const T2FormulaSchema = z.object({
  artifact_key: z.string().min(1),
  label: z.string().nullable(),
  pdf_page_start: z.number().int().min(1),
  pdf_page_end: z.number().int().min(1),
  printed_page_label: z.string().nullable(),
  bbox: BboxSchema,
  representation_format: z.enum(['markdown', 'html', 'json', 'latex', 'plain_text']).nullable(),
  representation: z.string().nullable(),
  extraction_confidence: z.number().min(0).max(1).nullable(),
  use_original_image: z.boolean(),
  crop_image_ref: z.string().nullable(),
  context_text: z.string().optional().default('')
});

export const T2Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  total_pages: z.number().int().min(1),
  pages: z.array(
    z.object({
      pdf_page_index: z.number().int().min(1),
      printed_page_label: z.string().nullable(),
      is_two_column: z.boolean(),
      body_lines: z.array(z.unknown()),
      removed_headers_footers: z.array(z.unknown()),
      removed_watermarks: z.array(z.unknown())
    })
  ),
  tables: z.array(T2TableSchema),
  formulas: z.array(T2FormulaSchema),
  figures: z.array(z.unknown())
});
export type T2Artifact = z.infer<typeof T2Schema>;

export const T3SectionSchema = z
  .object({
    section_key: z.string().min(1),
    parent_section_key: z.string().min(1).nullable(),
    clause_no: z.string().nullable(),
    title: z.string(),
    heading_path: z.string().min(1),
    section_role: z.enum(['main', 'annex', 'commentary', 'foreword', 'other']),
    pdf_page_start: z.number().int().min(1).nullable(),
    pdf_page_end: z.number().int().min(1).nullable(),
    printed_page_start: z.string().nullable(),
    printed_page_end: z.string().nullable(),
    position: z.number().int().min(0),
    is_synthetic: z.boolean().optional().default(false)
  })
  .superRefine((sec, ctx) => {
    if (!sec.is_synthetic && sec.title.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'Non-synthetic sections must have a non-empty title'
      });
    }
  });

export const T3CitationSchema = z.object({
  document_order: z.number().int().min(0),
  source_section_key: z.string().min(1).nullable(),
  source_pdf_page: z.number().int().min(1).nullable(),
  target_code_raw: z.string().min(1),
  citation_type: z.enum(['normative', 'informative', 'inline']),
  context_snippet: z.string().optional().default('')
});

export const T3Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  sections: z.array(T3SectionSchema),
  toc_reconciliation: z.object({
    has_printed_toc: z.boolean(),
    toc_page_indices: z.array(z.number().int().min(1)),
    toc_entry_count: z.number().int().min(0),
    matched_count: z.number().int().min(0),
    missing_in_body: z.array(z.string())
  }),
  citations: z.array(T3CitationSchema)
});
export type T3Artifact = z.infer<typeof T3Schema>;

export const T4ChunkSchema = z.object({
  chunk_key: z.string().min(1),
  section_key: z.string().min(1).nullable(),
  position: z.number().int().min(0),
  chunk_type: z.enum(['text', 'table', 'formula', 'figure_caption']),
  section_role: z.enum(['main', 'annex', 'commentary', 'foreword', 'other']),
  heading_path: z.string().min(1),
  content: z.string().min(1),
  token_count: z.number().int().min(1),
  pdf_page_start: z.number().int().min(1),
  pdf_page_end: z.number().int().min(1),
  printed_page_label: z.string().nullable(),
  bbox: BboxSchema,
  extraction_confidence: z.number().min(0).max(1).nullable(),
  flags: z.array(z.string()),
  artifact_key: z.string().nullable()
});

export const T4Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  token_estimation_rule: z.string().min(1),
  max_estimated_tokens: z.number().int().min(1),
  chunk_count: z.number().int().min(0),
  chunks: z.array(T4ChunkSchema)
});
export type T4Artifact = z.infer<typeof T4Schema>;

export const GateResultSchema = z.object({
  gate: z.enum(['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7']),
  name: z.string().min(1),
  status: z.enum(['pass', 'warn', 'fail']),
  metrics: z.record(z.string(), z.unknown()),
  thresholds: z.record(z.string(), z.unknown()),
  reasons: z.array(z.string())
});
export type GateResult = z.infer<typeof GateResultSchema>;

export const QualityDecisionSchema = z.enum(['auto_ingest', 'needs_review', 'reject']);
export type QualityDecision = z.infer<typeof QualityDecisionSchema>;

export const T5Schema = z.object({
  schema_version: z.literal(SUPPORTED_SCHEMA_VERSION),
  thresholds_version: z.string().min(1),
  thresholds: z.record(z.string(), z.unknown()),
  gates: z.object({
    G1: GateResultSchema,
    G2: GateResultSchema,
    G3: GateResultSchema,
    G4: GateResultSchema,
    G5: GateResultSchema,
    G6: GateResultSchema,
    G7: GateResultSchema
  }),
  decision: QualityDecisionSchema,
  reasons: z.array(z.string())
});
export type T5Artifact = z.infer<typeof T5Schema>;

export interface JobArtifactsBundle {
  jobDir: string;
  manifest: JobManifest;
  t0: T0Artifact;
  t1: T1Artifact;
  t2: T2Artifact;
  t3: T3Artifact;
  t4: T4Artifact;
  t5: T5Artifact;
}

export function findRepoRoot(startDir: string = process.cwd()): string | null {
  let curr = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(curr, '.git'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) return null;
    curr = parent;
  }
}

function resolveWithExistingAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const missingParts: string[] = [];
  let curr = abs;
  while (!existsSync(curr)) {
    const parent = path.dirname(curr);
    if (parent === curr) break;
    missingParts.unshift(path.basename(curr));
    curr = parent;
  }
  const baseReal = existsSync(curr) ? realpathSync(curr) : curr;
  return path.join(baseReal, ...missingParts);
}

/**
 * Đảm bảo thư mục làm việc chứa JSON/ảnh cắt/báo cáo luôn nằm NGOÀI git repository.
 */
export function assertWorkDirOutsideRepo(workDir: string, repoRoot?: string | null): string {
  const resolvedWork = resolveWithExistingAncestor(workDir);
  const root = repoRoot !== undefined ? repoRoot : findRepoRoot();
  if (root) {
    const resolvedRoot = resolveWithExistingAncestor(root);
    const rel = path.relative(resolvedRoot, resolvedWork);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(
        `Thư mục làm việc phải nằm NGOÀI repository (${resolvedRoot}): ${resolvedWork}`
      );
    }
  }
  return resolvedWork;
}

function assertSafeRelativeCropRef(cropRef: string): void {
  if (path.isAbsolute(cropRef) || cropRef.includes('..') || cropRef.includes('\\')) {
    throw new Error(`crop_image_ref không hợp lệ (phải là đường dẫn tương đối an toàn): ${cropRef}`);
  }
  if (!cropRef.startsWith('crops/')) {
    throw new Error(`crop_image_ref phải nằm trong crops/: ${cropRef}`);
  }
}

async function readVerifiedArtifact(
  jobDir: string,
  stage: StageName,
  manifest: JobManifest
): Promise<unknown> {
  const ref = manifest.artifacts[stage];
  if (!ref) {
    throw new Error(`Manifest thiếu thông tin artifact cho tầng ${stage}.`);
  }
  const fullPath = path.resolve(jobDir, ref.path);
  const rel = path.relative(path.resolve(jobDir), fullPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Đường dẫn artifact vượt ra ngoài jobDir: ${ref.path}`);
  }
  const buf = await readFile(fullPath);
  const actualHash = createHash('sha256').update(buf).digest('hex');
  if (actualHash !== ref.sha256) {
    throw new Error(
      `Checksum SHA-256 không khớp cho ${ref.path}: expected=${ref.sha256}, actual=${actualHash}`
    );
  }
  return JSON.parse(buf.toString('utf8'));
}

/**
 * Đọc và kiểm tra toàn bộ artifact JSON của một job (checksum + zod schema + crop refs).
 */
export async function loadAndValidateJobBundle(jobDir: string): Promise<JobArtifactsBundle> {
  const absJobDir = path.resolve(jobDir);
  const manifestRaw = JSON.parse(
    await readFile(path.join(absJobDir, 'manifest.json'), 'utf8')
  );
  const manifest = ManifestSchema.parse(manifestRaw);

  const [t0Raw, t1Raw, t2Raw, t3Raw, t4Raw, t5Raw] = await Promise.all([
    readVerifiedArtifact(absJobDir, 'T0', manifest),
    readVerifiedArtifact(absJobDir, 'T1', manifest),
    readVerifiedArtifact(absJobDir, 'T2', manifest),
    readVerifiedArtifact(absJobDir, 'T3', manifest),
    readVerifiedArtifact(absJobDir, 'T4', manifest),
    readVerifiedArtifact(absJobDir, 'T5', manifest)
  ]);

  const t0 = T0Schema.parse(t0Raw);
  const t1 = T1Schema.parse(t1Raw);
  const t2 = T2Schema.parse(t2Raw);
  const t3 = T3Schema.parse(t3Raw);
  const t4 = T4Schema.parse(t4Raw);
  const t5 = T5Schema.parse(t5Raw);

  if (t0.file_sha256 !== manifest.file_sha256) {
    throw new Error(
      `file_sha256 trong t0.json (${t0.file_sha256}) không khớp manifest (${manifest.file_sha256}).`
    );
  }

  for (const fm of t2.formulas) {
    if (fm.crop_image_ref !== null) {
      assertSafeRelativeCropRef(fm.crop_image_ref);
      const cropPath = path.join(absJobDir, fm.crop_image_ref);
      if (!existsSync(cropPath)) {
        throw new Error(`Thiếu file ảnh cắt công thức: ${fm.crop_image_ref}`);
      }
    }
  }
  for (const tb of t2.tables) {
    if (tb.crop_image_ref !== null) {
      assertSafeRelativeCropRef(tb.crop_image_ref);
      const cropPath = path.join(absJobDir, tb.crop_image_ref);
      if (!existsSync(cropPath)) {
        throw new Error(`Thiếu file ảnh cắt bảng: ${tb.crop_image_ref}`);
      }
    }
  }

  return { jobDir: absJobDir, manifest, t0, t1, t2, t3, t4, t5 };
}
