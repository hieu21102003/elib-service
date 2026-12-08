import type pg from 'pg';
import { parseStandardCode } from '../code-parser.js';
import { lightNormalizeCode, type LightNormalized } from '../light-normalize.js';
import type { StandardRow } from '../repository.js';
import type { QualityDecision, T0Artifact, T3Artifact } from './schema.js';

type Queryable = pg.Pool | pg.PoolClient;

export type ResolveStandardResult =
  | {
      outcome: 'resolved_existing';
      standard: StandardRow;
      normalizedCode: string;
      baseKey: string;
    }
  | {
      outcome: 'create_new';
      normalized: LightNormalized & { normalized_code: string; base_key: string };
      codeDisplay: string;
      titleVi: string | null;
      titleEn: string | null;
      parserCols: {
        org: string | null;
        number: string | null;
        part: string | null;
        amendment: string | null;
        suffix: string | null;
        parseConfidence: number;
      };
    }
  | {
      outcome: 'needs_review';
      reason: string;
      standard?: StandardRow;
      candidateIds?: string[];
    };

export interface DocumentFileResolution {
  documentFileId: string | null;
  note: 'matched' | 'no_matching_document_file' | 'multiple_matching_document_files';
}

export interface ResolvedCitation {
  documentOrder: number;
  sourceSectionId: string | null;
  sourcePdfPage: number | null;
  occurrenceIndex: number;
  targetCodeRaw: string;
  targetNorm: string;
  targetBaseKey: string | null;
  targetStandardId: string | null;
  linkStatus: 'linked' | 'linked_stub' | 'unlinked';
  citationType: 'normative' | 'informative' | 'inline';
}

function buildKeyCandidates(normalizedCode: string): string[] {
  const candidates = [normalizedCode];
  const dashYear = /-(\d{4})$/.exec(normalizedCode);
  if (dashYear && !normalizedCode.includes(':')) {
    candidates.push(`${normalizedCode.slice(0, dashYear.index)}:${dashYear[1]}`);
  }
  return candidates;
}

/**
 * Phân giải bản ghi `standards` đích bằng `lightNormalizeCode` (nguồn sự thật duy nhất).
 * - Khớp duy nhất (không phải stub) -> nối vào bản ghi hiện có, KHÔNG ghi đè metadata.
 * - Khớp nhiều bản ghi / chỉ khớp stub / metadata mơ hồ / thiếu tiêu đề -> `needs_review`.
 * - Chưa có bản ghi -> chỉ `create_new` khi T5=`auto_ingest` và đủ mã, năm, tiêu đề tin cậy.
 */
export async function resolveStandardTarget(
  db: Queryable,
  t0: T0Artifact,
  t5Decision: QualityDecision
): Promise<ResolveStandardResult> {
  if (!t0.selected_code_raw || t0.needs_manual_review) {
    return {
      outcome: 'needs_review',
      reason: t0.ambiguity_reasons[0] ?? 'ambiguous_or_missing_metadata'
    };
  }

  const light = lightNormalizeCode(t0.selected_code_raw, t0.selected_year ?? null);
  if (light === null || light.normalized_code === null || light.base_key === null) {
    return { outcome: 'needs_review', reason: 'invalid_standard_code' };
  }

  const candidates = buildKeyCandidates(light.normalized_code);
  const res = await db.query<StandardRow>(
    `SELECT * FROM standards
      WHERE normalized_code = ANY($1) OR code_key_raw = ANY($1)
      ORDER BY (normalized_code = $2) DESC`,
    [candidates, light.normalized_code]
  );

  if (res.rows.length > 1) {
    return {
      outcome: 'needs_review',
      reason: 'multiple_standards_matched',
      candidateIds: res.rows.map((r) => r.id)
    };
  }

  if (res.rows.length === 1) {
    const existing = res.rows[0];
    if (existing.detail_level === 'stub') {
      return {
        outcome: 'needs_review',
        reason: 'matched_stub_only',
        standard: existing
      };
    }
    return {
      outcome: 'resolved_existing',
      standard: existing,
      normalizedCode: existing.normalized_code,
      baseKey: existing.base_key
    };
  }

  // Chưa có bản ghi: chỉ cho phép tạo mới khi T5 đã là auto_ingest và đủ mã + năm + tiêu đề tin cậy
  const titleVi = t0.selected_title_vi?.trim() || null;
  const titleEn = t0.selected_title_en?.trim() || null;
  if (t5Decision !== 'auto_ingest') {
    return { outcome: 'needs_review', reason: 'standard_missing_and_not_auto_ingest' };
  }
  if (light.year === null) {
    return { outcome: 'needs_review', reason: 'missing_year_for_new_standard' };
  }
  if (!titleVi && !titleEn) {
    return { outcome: 'needs_review', reason: 'missing_title_for_new_standard' };
  }
  if (t0.metadata_confidence < 0.7) {
    return { outcome: 'needs_review', reason: 'low_metadata_confidence' };
  }

  const parsed = parseStandardCode(t0.selected_code_raw);
  const usable = parsed.std_main_number !== null && parsed.verified;
  return {
    outcome: 'create_new',
    normalized: light as LightNormalized & { normalized_code: string; base_key: string },
    codeDisplay: t0.selected_code_raw.trim(),
    titleVi,
    titleEn,
    parserCols: {
      org: usable ? parsed.org_normalized : null,
      number: usable ? parsed.std_main_number : null,
      part: usable && parsed.std_parts.length > 0 ? parsed.std_parts.join('-') : null,
      amendment: usable ? parsed.amendment : null,
      suffix: usable ? parsed.suffix : null,
      parseConfidence: parsed.confidence_score
    }
  };
}

/**
 * Nối `document_file_id` CHỈ khi `checksum_sha256` khớp đúng một dòng trong `document_files`.
 */
export async function resolveDocumentFileId(
  db: Queryable,
  fileSha256: string
): Promise<DocumentFileResolution> {
  const res = await db.query<{ id: string }>(
    'SELECT id FROM document_files WHERE checksum_sha256 = $1 LIMIT 2',
    [fileSha256]
  );
  if (res.rows.length === 1) {
    return { documentFileId: res.rows[0].id, note: 'matched' };
  }
  if (res.rows.length > 1) {
    return { documentFileId: null, note: 'multiple_matching_document_files' };
  }
  return { documentFileId: null, note: 'no_matching_document_file' };
}

/**
 * Chuẩn hóa đích viện dẫn bằng `lightNormalizeCode`, nối tới bản ghi `standards` ĐÃ CÓ
 * (tuyệt đối không tạo stub mới ở chặng B) và gán `occurrence_index` tăng dần theo thứ tự tài liệu.
 */
export async function resolveCitations(
  db: Queryable,
  citations: T3Artifact['citations'],
  sectionIdByKey: ReadonlyMap<string, string>
): Promise<ResolvedCitation[]> {
  if (citations.length === 0) return [];

  const ordered = [...citations].sort((a, b) => a.document_order - b.document_order);
  const candidateKeys = new Set<string>();
  const normalizedList = ordered.map((c) => {
    const light = lightNormalizeCode(c.target_code_raw);
    const targetNorm =
      light !== null && light.normalized_code !== null
        ? light.normalized_code
        : c.target_code_raw.trim().toUpperCase();
    const targetBaseKey = light?.base_key ?? null;
    if (light !== null && light.normalized_code !== null) {
      for (const k of buildKeyCandidates(light.normalized_code)) {
        candidateKeys.add(k);
      }
    }
    return { raw: c, targetNorm, targetBaseKey };
  });

  const existingByKey = new Map<string, { id: string; detail_level: string }>();
  if (candidateKeys.size > 0) {
    const res = await db.query<{
      id: string;
      normalized_code: string;
      code_key_raw: string | null;
      detail_level: string;
    }>(
      `SELECT id, normalized_code, code_key_raw, detail_level
         FROM standards
        WHERE normalized_code = ANY($1) OR code_key_raw = ANY($1)`,
      [[...candidateKeys]]
    );
    for (const row of res.rows) {
      existingByKey.set(row.normalized_code, { id: row.id, detail_level: row.detail_level });
      if (row.code_key_raw) {
        existingByKey.set(row.code_key_raw, { id: row.id, detail_level: row.detail_level });
      }
    }
  }

  const occurrenceCounters = new Map<string, number>();
  return normalizedList.map(({ raw, targetNorm, targetBaseKey }) => {
    const sourceSectionId =
      raw.source_section_key !== null ? (sectionIdByKey.get(raw.source_section_key) ?? null) : null;
    const sourcePdfPage = raw.source_pdf_page ?? null;

    let match: { id: string; detail_level: string } | undefined;
    for (const k of buildKeyCandidates(targetNorm)) {
      const hit = existingByKey.get(k);
      if (hit) {
        match = hit;
        break;
      }
    }

    const linkStatus: ResolvedCitation['linkStatus'] = !match
      ? 'unlinked'
      : match.detail_level === 'stub'
        ? 'linked_stub'
        : 'linked';

    // Khớp đúng biểu thức index `standard_citations_dedup_idx` trong migration 013
    const dedupBucket = `${sourceSectionId ?? '00000000-0000-0000-0000-000000000000'}|${sourcePdfPage ?? 0}|${targetNorm}|${raw.citation_type}`;
    const occurrenceIndex = occurrenceCounters.get(dedupBucket) ?? 0;
    occurrenceCounters.set(dedupBucket, occurrenceIndex + 1);

    return {
      documentOrder: raw.document_order,
      sourceSectionId,
      sourcePdfPage,
      occurrenceIndex,
      targetCodeRaw: raw.target_code_raw,
      targetNorm,
      targetBaseKey,
      targetStandardId: match ? match.id : null,
      linkStatus,
      citationType: raw.citation_type
    };
  });
}
