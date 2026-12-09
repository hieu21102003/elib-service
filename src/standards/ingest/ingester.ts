import type pg from 'pg';
import { withTransaction } from '../../db.js';
import { evaluateIngestQuality, type CombinedQualityResult } from './quality.js';
import {
  resolveCitations,
  resolveDocumentFileId,
  resolveStandardTarget,
  type ResolvedCitation
} from './resolver.js';
import type { JobArtifactsBundle, QualityDecision, StageName } from './schema.js';

type Queryable = pg.Pool | pg.PoolClient;

const REQUIRED_STAGE_A_TABLES = [
  'standards',
  'document_files',
  'standard_ingestion_jobs',
  'standard_ingestion_events',
  'standard_quality_reports',
  'standard_pages',
  'standard_sections',
  'standard_chunks',
  'standard_tables_formulas',
  'standard_citations'
] as const;

export interface IngestJobResult {
  fileSha256: string;
  pipelineVersion: string;
  sourceFilename: string;
  action: 'ingested' | 'already_ingested' | 'unchanged' | 'dry_run';
  decision: QualityDecision;
  jobId: string | null;
  standardId: string | null;
  documentFileId: string | null;
  createdNewStandard: boolean;
  counts: {
    pages: number;
    sections: number;
    chunks: number;
    tablesFormulas: number;
    citations: number;
  };
  quality: CombinedQualityResult;
  manifestStageDurationsMs: Record<StageName, number>;
}

interface ExistingJobRow {
  id: string;
  standard_id: string | null;
  document_file_id: string | null;
  status: 'pending' | 'running' | 'auto_ingested' | 'needs_review' | 'rejected' | 'failed';
}

/**
 * Kiểm tra các bảng chặng A đã tồn tại (KHÔNG tự chạy migration trong script nạp).
 */
export async function assertStageATablesPresent(db: Queryable): Promise<void> {
  const missing: string[] = [];
  for (const tbl of REQUIRED_STAGE_A_TABLES) {
    const res = await db.query<{ tbl: string | null }>('SELECT to_regclass($1) AS tbl', [
      `public.${tbl}`
    ]);
    if (!res.rows[0]?.tbl) {
      missing.push(tbl);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Thiếu bảng schema chặng A (${missing.join(', ')}). Hãy chạy migration 013 trước khi nạp.`
    );
  }
}

function extractStageDurations(bundle: JobArtifactsBundle): Record<StageName, number> {
  return {
    T0: bundle.manifest.stages.T0?.duration_ms ?? 0,
    T1: bundle.manifest.stages.T1?.duration_ms ?? 0,
    T2: bundle.manifest.stages.T2?.duration_ms ?? 0,
    T3: bundle.manifest.stages.T3?.duration_ms ?? 0,
    T4: bundle.manifest.stages.T4?.duration_ms ?? 0,
    T5: bundle.manifest.stages.T5?.duration_ms ?? 0
  };
}

function decisionToJobStatus(
  decision: QualityDecision
): 'auto_ingested' | 'needs_review' | 'rejected' {
  if (decision === 'auto_ingest') return 'auto_ingested';
  if (decision === 'needs_review') return 'needs_review';
  return 'rejected';
}

/**
 * Nạp (hoặc dry-run) một job đã trích xuất T0–T5 vào DB chặng A trong một transaction nguyên tử.
 */
export async function ingestStandardJob(
  pool: pg.Pool,
  bundle: JobArtifactsBundle,
  options: { dryRun?: boolean } = {}
): Promise<IngestJobResult> {
  const { manifest, t0, t1, t2, t3, t4, t5 } = bundle;
  const durations = extractStageDurations(bundle);

  const readPreview = async (db: Queryable) => {
    const existingJobRes = await db.query<ExistingJobRow>(
      `SELECT id, standard_id, document_file_id, status
         FROM standard_ingestion_jobs
        WHERE file_sha256 = $1 AND pipeline_version = $2`,
      [manifest.file_sha256, manifest.pipeline_version]
    );
    const existingJob = existingJobRes.rows[0];
    const resolution = await resolveStandardTarget(db, t0, t5.decision);
    const docFile = await resolveDocumentFileId(db, manifest.file_sha256);

    const candidateStandardId =
      resolution.outcome === 'resolved_existing'
        ? resolution.standard.id
        : resolution.outcome === 'needs_review'
          ? (resolution.standard?.id ?? null)
          : null;

    let crossHashConflict = false;
    if (candidateStandardId !== null) {
      const conflictRes = await db.query<{ id: string }>(
        `SELECT id FROM standard_ingestion_jobs
          WHERE standard_id = $1
            AND pipeline_version = $2
            AND status = 'auto_ingested'
            AND file_sha256 <> $3
          LIMIT 1`,
        [candidateStandardId, manifest.pipeline_version, manifest.file_sha256]
      );
      crossHashConflict = conflictRes.rows.length > 0;
    }

    const previewCitations = await resolveCitations(db, t3.citations, new Map());
    const quality = evaluateIngestQuality(t5, resolution, crossHashConflict, previewCitations);

    return {
      existingJob,
      resolution,
      docFile,
      candidateStandardId,
      crossHashConflict,
      quality
    };
  };

  if (options.dryRun) {
    const preview = await readPreview(pool);
    return {
      fileSha256: manifest.file_sha256,
      pipelineVersion: manifest.pipeline_version,
      sourceFilename: manifest.source_filename,
      action: 'dry_run',
      decision: preview.quality.decision,
      jobId: preview.existingJob?.id ?? null,
      standardId: preview.candidateStandardId,
      documentFileId: preview.docFile.documentFileId,
      createdNewStandard: preview.resolution.outcome === 'create_new',
      counts: {
        pages: preview.quality.decision === 'auto_ingest' ? t1.pages.length : 0,
        sections: preview.quality.decision === 'auto_ingest' ? t3.sections.length : 0,
        chunks: preview.quality.decision === 'auto_ingest' ? t4.chunks.length : 0,
        tablesFormulas:
          preview.quality.decision === 'auto_ingest' ? t2.tables.length + t2.formulas.length : 0,
        citations: preview.quality.decision === 'auto_ingest' ? t3.citations.length : 0
      },
      quality: preview.quality,
      manifestStageDurationsMs: durations
    };
  }

  return withTransaction(pool, async (client) => {
    const existingJobRes = await client.query<ExistingJobRow>(
      `SELECT id, standard_id, document_file_id, status
         FROM standard_ingestion_jobs
        WHERE file_sha256 = $1 AND pipeline_version = $2
        FOR UPDATE`,
      [manifest.file_sha256, manifest.pipeline_version]
    );
    const existingJob = existingJobRes.rows[0];

    const resolution = await resolveStandardTarget(client, t0, t5.decision);
    const docFile = await resolveDocumentFileId(client, manifest.file_sha256);

    // Chạy lại job đã chốt ở cùng pipeline_version:
    // - auto_ingested: idempotent, không tạo job hay nội dung trùng
    // - needs_review / rejected: giữ nguyên quyết định (sticky)
    if (existingJob && existingJob.status !== 'failed' && existingJob.status !== 'pending' && existingJob.status !== 'running') {
      const dummyCitations = await resolveCitations(client, t3.citations, new Map());
      const quality = evaluateIngestQuality(t5, resolution, false, dummyCitations);
      const lockedDecision: QualityDecision =
        existingJob.status === 'auto_ingested'
          ? 'auto_ingest'
          : existingJob.status === 'needs_review'
            ? 'needs_review'
            : 'reject';
      return {
        fileSha256: manifest.file_sha256,
        pipelineVersion: manifest.pipeline_version,
        sourceFilename: manifest.source_filename,
        action: existingJob.status === 'auto_ingested' ? 'already_ingested' : 'unchanged',
        decision: lockedDecision,
        jobId: existingJob.id,
        standardId: existingJob.standard_id,
        documentFileId: existingJob.document_file_id,
        createdNewStandard: false,
        counts: {
          pages: existingJob.status === 'auto_ingested' ? t1.pages.length : 0,
          sections: existingJob.status === 'auto_ingested' ? t3.sections.length : 0,
          chunks: existingJob.status === 'auto_ingested' ? t4.chunks.length : 0,
          tablesFormulas:
            existingJob.status === 'auto_ingested' ? t2.tables.length + t2.formulas.length : 0,
          citations: existingJob.status === 'auto_ingested' ? t3.citations.length : 0
        },
        quality: { ...quality, decision: lockedDecision },
        manifestStageDurationsMs: durations
      };
    }

    const existingStdId =
      resolution.outcome === 'resolved_existing'
        ? resolution.standard.id
        : resolution.outcome === 'needs_review'
          ? (resolution.standard?.id ?? null)
          : null;

    let crossHashConflict = false;
    if (existingStdId !== null) {
      const conflictRes = await client.query<{ id: string }>(
        `SELECT id FROM standard_ingestion_jobs
          WHERE standard_id = $1
            AND pipeline_version = $2
            AND status = 'auto_ingested'
            AND file_sha256 <> $3
          LIMIT 1`,
        [existingStdId, manifest.pipeline_version, manifest.file_sha256]
      );
      crossHashConflict = conflictRes.rows.length > 0;
    }

    const preCitations = await resolveCitations(client, t3.citations, new Map());
    const quality = evaluateIngestQuality(t5, resolution, crossHashConflict, preCitations);

    let finalStandardId: string | null = existingStdId;
    let createdNewStandard = false;
    if (quality.decision === 'auto_ingest' && resolution.outcome === 'create_new') {
      const createdRes = await client.query<{ id: string }>(
        `INSERT INTO standards (
           org, number, part, year, amendment, suffix,
           normalized_code, base_key, code_key_raw, code_display,
           title_vi, title_en, status, detail_level, parse_confidence,
           is_amendment, amendment_year, is_draft, needs_review, distribution_scope
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Unknown','summary',$13,$14,$15,$16,$17,'internal_only'
         )
         RETURNING id`,
        [
          resolution.parserCols.org,
          resolution.parserCols.number,
          resolution.parserCols.part,
          resolution.normalized.year,
          resolution.parserCols.amendment,
          resolution.parserCols.suffix,
          resolution.normalized.normalized_code,
          resolution.normalized.base_key,
          resolution.normalized.code_key_raw,
          resolution.codeDisplay,
          resolution.titleVi,
          resolution.titleEn,
          resolution.parserCols.parseConfidence,
          resolution.normalized.is_amendment,
          resolution.normalized.amendment_year,
          resolution.normalized.is_draft,
          resolution.normalized.needs_review
        ]
      );
      finalStandardId = createdRes.rows[0].id;
      createdNewStandard = true;
    }

    const jobStatus = decisionToJobStatus(quality.decision);
    const errorMsg =
      quality.decision === 'auto_ingest' ? null : quality.reasons.join('; ') || 'quality_gate_blocked';

    const jobRes = await client.query<{ id: string }>(
      `INSERT INTO standard_ingestion_jobs (
         standard_id, document_file_id, file_sha256, source_filename,
         pipeline_version, status, current_stage, stage_statuses,
         error_message, started_at, finished_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'T5',$7,$8,now(),now())
       ON CONFLICT (file_sha256, pipeline_version) DO UPDATE SET
         standard_id = EXCLUDED.standard_id,
         document_file_id = EXCLUDED.document_file_id,
         source_filename = EXCLUDED.source_filename,
         status = EXCLUDED.status,
         current_stage = EXCLUDED.current_stage,
         stage_statuses = EXCLUDED.stage_statuses,
         error_message = EXCLUDED.error_message,
         finished_at = now(),
         updated_at = now()
       RETURNING id`,
      [
        finalStandardId,
        docFile.documentFileId,
        manifest.file_sha256,
        manifest.source_filename,
        manifest.pipeline_version,
        jobStatus,
        JSON.stringify(manifest.stages),
        errorMsg
      ]
    );
    const jobId = jobRes.rows[0].id;

    // Ghi lại events cho từng tầng T0..T5 (xóa event cũ nếu đang retry từ job failed)
    await client.query('DELETE FROM standard_ingestion_events WHERE job_id = $1', [jobId]);
    for (const stage of ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const) {
      const st = manifest.stages[stage] ?? {
        status: 'pending' as const,
        duration_ms: null,
        updated_at: null,
        error: null
      };
      const eventStatus =
        stage === 'T5' && quality.decision !== 'auto_ingest'
          ? 'flagged'
          : st.status === 'failed'
            ? 'failed'
            : 'completed';
      await client.query(
        `INSERT INTO standard_ingestion_events (job_id, stage, status, duration_ms, detail, error_message)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          jobId,
          stage,
          eventStatus,
          st.duration_ms,
          JSON.stringify(
            stage === 'T0'
              ? { document_file_note: docFile.note, resolver_outcome: resolution.outcome }
              : stage === 'T5'
                ? { decision: quality.decision, reasons: quality.reasons }
                : {}
          ),
          st.error
        ]
      );
    }

    const reportSummary = {
      source_filename: manifest.source_filename,
      file_sha256: manifest.file_sha256,
      page_count: t1.total_pages,
      section_count: t3.sections.length,
      chunk_count: t4.chunks.length,
      table_count: t2.tables.length,
      formula_count: t2.formulas.length,
      citation_stats: quality.citationStats,
      reasons: quality.reasons
    };

    await client.query(
      `INSERT INTO standard_quality_reports (
         job_id, standard_id, pipeline_version, decision, gates, summary
       ) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (job_id) DO UPDATE SET
         standard_id = EXCLUDED.standard_id,
         decision = EXCLUDED.decision,
         gates = EXCLUDED.gates,
         summary = EXCLUDED.summary`,
      [
        jobId,
        finalStandardId,
        manifest.pipeline_version,
        quality.decision,
        JSON.stringify(quality.gates),
        JSON.stringify(reportSummary)
      ]
    );

    // Chỉ nạp nội dung khi quyết định cuối là auto_ingest và đã có standard_id hợp lệ
    if (quality.decision !== 'auto_ingest' || finalStandardId === null) {
      return {
        fileSha256: manifest.file_sha256,
        pipelineVersion: manifest.pipeline_version,
        sourceFilename: manifest.source_filename,
        action: 'ingested',
        decision: quality.decision,
        jobId,
        standardId: finalStandardId,
        documentFileId: docFile.documentFileId,
        createdNewStandard,
        counts: { pages: 0, sections: 0, chunks: 0, tablesFormulas: 0, citations: 0 },
        quality,
        manifestStageDurationsMs: durations
      };
    }

    // Nếu retry từ job failed trước đó, dọn sạch các dòng nội dung cũ của (standard_id, pipeline_version)
    await client.query(
      'DELETE FROM standard_citations WHERE source_standard_id = $1 AND pipeline_version = $2',
      [finalStandardId, manifest.pipeline_version]
    );
    await client.query(
      'DELETE FROM standard_tables_formulas WHERE standard_id = $1 AND pipeline_version = $2',
      [finalStandardId, manifest.pipeline_version]
    );
    await client.query(
      'DELETE FROM standard_chunks WHERE standard_id = $1 AND pipeline_version = $2',
      [finalStandardId, manifest.pipeline_version]
    );
    await client.query(
      'DELETE FROM standard_sections WHERE standard_id = $1 AND pipeline_version = $2',
      [finalStandardId, manifest.pipeline_version]
    );
    await client.query(
      'DELETE FROM standard_pages WHERE standard_id = $1 AND pipeline_version = $2',
      [finalStandardId, manifest.pipeline_version]
    );

    // 1. standard_pages
    for (const p of t1.pages) {
      await client.query(
        `INSERT INTO standard_pages (
           standard_id, job_id, pdf_page_index, printed_page_label,
           char_count, flags, is_anomalous, pipeline_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          finalStandardId,
          jobId,
          p.pdf_page_index,
          p.printed_page_label,
          p.char_count,
          p.flags,
          p.is_anomalous,
          manifest.pipeline_version
        ]
      );
    }

    // 2. standard_sections (chèn theo position để cha luôn tồn tại trước con)
    const sectionIdByKey = new Map<string, string>();
    const orderedSections = [...t3.sections].sort((a, b) => a.position - b.position);
    for (const sec of orderedSections) {
      const parentId =
        sec.parent_section_key !== null ? (sectionIdByKey.get(sec.parent_section_key) ?? null) : null;
      const secRes = await client.query<{ id: string }>(
        `INSERT INTO standard_sections (
           standard_id, job_id, parent_id, section_key, clause_no, title,
           heading_path, section_role, pdf_page_start, pdf_page_end,
           printed_page_start, printed_page_end, position, pipeline_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          finalStandardId,
          jobId,
          parentId,
          sec.section_key,
          sec.clause_no,
          sec.title,
          sec.heading_path,
          sec.section_role,
          sec.pdf_page_start,
          sec.pdf_page_end,
          sec.printed_page_start,
          sec.printed_page_end,
          sec.position,
          manifest.pipeline_version
        ]
      );
      sectionIdByKey.set(sec.section_key, secRes.rows[0].id);
    }

    // 3. standard_chunks
    const chunkIdByArtifactKey = new Map<string, { chunkId: string; sectionId: string | null }>();
    const orderedChunks = [...t4.chunks].sort((a, b) => a.position - b.position);
    for (const ch of orderedChunks) {
      const sectionId = ch.section_key ? (sectionIdByKey.get(ch.section_key) ?? null) : null;
      const chRes = await client.query<{ id: string }>(
        `INSERT INTO standard_chunks (
           standard_id, job_id, section_id, chunk_key, position, chunk_type,
           section_role, heading_path, content, token_count, pdf_page_start,
           pdf_page_end, printed_page_label, bbox, extraction_confidence,
           flags, pipeline_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id`,
        [
          finalStandardId,
          jobId,
          sectionId,
          ch.chunk_key,
          ch.position,
          ch.chunk_type,
          ch.section_role,
          ch.heading_path,
          ch.content,
          ch.token_count,
          ch.pdf_page_start,
          ch.pdf_page_end,
          ch.printed_page_label,
          ch.bbox ? JSON.stringify(ch.bbox) : null,
          ch.extraction_confidence,
          ch.flags,
          manifest.pipeline_version
        ]
      );
      if (ch.artifact_key && !chunkIdByArtifactKey.has(ch.artifact_key)) {
        chunkIdByArtifactKey.set(ch.artifact_key, { chunkId: chRes.rows[0].id, sectionId });
      }
    }

    // 4. standard_tables_formulas
    for (const tb of t2.tables) {
      const linked = chunkIdByArtifactKey.get(tb.artifact_key);
      await client.query(
        `INSERT INTO standard_tables_formulas (
           standard_id, job_id, section_id, chunk_id, kind, artifact_key,
           label, pdf_page_start, pdf_page_end, printed_page_label, bbox,
           crop_image_ref, representation_format, representation,
           extraction_confidence, use_original_image, pipeline_version
         ) VALUES ($1,$2,$3,$4,'table',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          finalStandardId,
          jobId,
          linked?.sectionId ?? null,
          linked?.chunkId ?? null,
          tb.artifact_key,
          tb.label,
          tb.pdf_page_start,
          tb.pdf_page_end,
          tb.printed_page_label,
          tb.bbox ? JSON.stringify(tb.bbox) : null,
          tb.crop_image_ref,
          tb.representation_format,
          tb.representation,
          tb.extraction_confidence,
          tb.use_original_image,
          manifest.pipeline_version
        ]
      );
    }
    for (const fm of t2.formulas) {
      const linked = chunkIdByArtifactKey.get(fm.artifact_key);
      await client.query(
        `INSERT INTO standard_tables_formulas (
           standard_id, job_id, section_id, chunk_id, kind, artifact_key,
           label, pdf_page_start, pdf_page_end, printed_page_label, bbox,
           crop_image_ref, representation_format, representation,
           extraction_confidence, use_original_image, pipeline_version
         ) VALUES ($1,$2,$3,$4,'formula',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          finalStandardId,
          jobId,
          linked?.sectionId ?? null,
          linked?.chunkId ?? null,
          fm.artifact_key,
          fm.label,
          fm.pdf_page_start,
          fm.pdf_page_end,
          fm.printed_page_label,
          fm.bbox ? JSON.stringify(fm.bbox) : null,
          fm.crop_image_ref,
          fm.representation_format,
          fm.representation,
          fm.extraction_confidence,
          fm.use_original_image,
          manifest.pipeline_version
        ]
      );
    }

    // 5. standard_citations (giữ toàn bộ lần nhắc với occurrence_index tăng dần)
    const resolvedCitations: ResolvedCitation[] = await resolveCitations(
      client,
      t3.citations,
      sectionIdByKey
    );
    for (const cit of resolvedCitations) {
      await client.query(
        `INSERT INTO standard_citations (
           source_standard_id, job_id, source_section_id, source_pdf_page,
           occurrence_index, target_code_raw, target_norm, target_base_key,
           target_standard_id, link_status, citation_type, pipeline_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          finalStandardId,
          jobId,
          cit.sourceSectionId,
          cit.sourcePdfPage,
          cit.occurrenceIndex,
          cit.targetCodeRaw,
          cit.targetNorm,
          cit.targetBaseKey,
          cit.targetStandardId,
          cit.linkStatus,
          cit.citationType,
          manifest.pipeline_version
        ]
      );
    }

    // 6. Cập nhật phiên bản pipeline đang hiệu lực (chặng C — khi bảng đã có từ migration 014)
    const activePipeReg = await client.query<{ tbl: string | null }>(
      'SELECT to_regclass($1) AS tbl',
      ['public.standard_active_pipelines']
    );
    if (activePipeReg.rows[0]?.tbl) {
      await client.query(
        `INSERT INTO standard_active_pipelines (
           standard_id, pipeline_version, job_id, activated_at, activated_by
         ) VALUES ($1, $2, $3, now(), 'ingest')
         ON CONFLICT (standard_id) DO UPDATE
           SET pipeline_version = EXCLUDED.pipeline_version,
               job_id = EXCLUDED.job_id,
               activated_at = EXCLUDED.activated_at,
               activated_by = EXCLUDED.activated_by`,
        [finalStandardId, manifest.pipeline_version, jobId]
      );
    }

    return {
      fileSha256: manifest.file_sha256,
      pipelineVersion: manifest.pipeline_version,
      sourceFilename: manifest.source_filename,
      action: 'ingested',
      decision: quality.decision,
      jobId,
      standardId: finalStandardId,
      documentFileId: docFile.documentFileId,
      createdNewStandard,
      counts: {
        pages: t1.pages.length,
        sections: orderedSections.length,
        chunks: orderedChunks.length,
        tablesFormulas: t2.tables.length + t2.formulas.length,
        citations: resolvedCitations.length
      },
      quality,
      manifestStageDurationsMs: durations
    };
  });
}
