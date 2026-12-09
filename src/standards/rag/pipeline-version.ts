import type { Queryable } from '../../legal/embeddings.js';

/**
 * Nguồn sự thật duy nhất để chọn ĐÚNG MỘT `pipeline_version` đang hiệu lực cho mỗi tiêu chuẩn.
 *
 * Đường chính: đọc từ bảng `standard_active_pipelines` (được backfill ở migration 014 từ job
 * `auto_ingested` mới nhất và tự động upsert khi `ingest:standards` nạp job `auto_ingest`).
 *
 * Lưới an toàn (fallback): chỉ dùng khi một tiêu chuẩn chưa có dòng trong `standard_active_pipelines`;
 * khi đó lấy `pipeline_version` của job `auto_ingested` mới nhất đã có chunk trong `standard_chunks`.
 * Nếu tiêu chuẩn chưa có bản nạp `auto_ingested` hợp lệ, biểu thức trả `NULL` nên mọi so khớp
 * `c.pipeline_version = ...` đều loại sạch chunk khỏi embedding và truy xuất.
 */
export function activePipelineVersionExpr(stdAlias = 's'): string {
  return `COALESCE(
    (SELECT ap.pipeline_version
       FROM standard_active_pipelines ap
      WHERE ap.standard_id = ${stdAlias}.id),
    (SELECT j.pipeline_version
       FROM standard_ingestion_jobs j
      WHERE j.standard_id = ${stdAlias}.id
        AND j.status = 'auto_ingested'
        AND EXISTS (
          SELECT 1
            FROM standard_chunks c2
           WHERE c2.standard_id = j.standard_id
             AND c2.pipeline_version = j.pipeline_version
        )
      ORDER BY COALESCE(j.finished_at, j.updated_at, j.created_at) DESC, j.created_at DESC, j.id DESC
      LIMIT 1)
  )`;
}

export function activeStandardChunksConditionSql(
  stdAlias = 's',
  chunkAlias = 'c'
): string {
  return `(${chunkAlias}.pipeline_version = ${activePipelineVersionExpr(stdAlias)})`;
}

export interface ActivePipelineVersionRow {
  standard_id: string;
  normalized_code: string;
  pipeline_version: string;
  source: 'active_table' | 'job_fallback';
}

export async function listActivePipelineVersions(
  db: Queryable,
  standardIds?: string[]
): Promise<ActivePipelineVersionRow[]> {
  const hasFilter = Array.isArray(standardIds) && standardIds.length > 0;
  const whereClause = hasFilter ? 'WHERE s.id = ANY($1::uuid[])' : '';
  const params = hasFilter ? [standardIds] : [];
  const res = await db.query<{
    standard_id: string;
    normalized_code: string;
    active_pv: string | null;
    fallback_pv: string | null;
  }>(
    `SELECT s.id AS standard_id,
            s.normalized_code,
            (SELECT ap.pipeline_version
               FROM standard_active_pipelines ap
              WHERE ap.standard_id = s.id) AS active_pv,
            (SELECT j.pipeline_version
               FROM standard_ingestion_jobs j
              WHERE j.standard_id = s.id
                AND j.status = 'auto_ingested'
                AND EXISTS (
                  SELECT 1 FROM standard_chunks c2
                   WHERE c2.standard_id = j.standard_id
                     AND c2.pipeline_version = j.pipeline_version
                )
              ORDER BY COALESCE(j.finished_at, j.updated_at, j.created_at) DESC, j.created_at DESC, j.id DESC
              LIMIT 1) AS fallback_pv
       FROM standards s
       ${whereClause}
      ORDER BY s.normalized_code ASC`,
    params
  );

  const out: ActivePipelineVersionRow[] = [];
  for (const r of res.rows) {
    if (r.active_pv) {
      out.push({
        standard_id: r.standard_id,
        normalized_code: r.normalized_code,
        pipeline_version: r.active_pv,
        source: 'active_table'
      });
    } else if (r.fallback_pv) {
      out.push({
        standard_id: r.standard_id,
        normalized_code: r.normalized_code,
        pipeline_version: r.fallback_pv,
        source: 'job_fallback'
      });
    }
  }
  return out;
}
