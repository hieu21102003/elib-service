-- elib-service — Standards RAG Stage A (A1, A3, A4):
--   1) Mở rộng bảng `standards`: phạm vi phân phối theo giấy phép (`distribution_scope`)
--      và nguồn/thời điểm xác nhận trạng thái hiệu lực (`status_source`, `status_verified_at`).
--   2) Bảng cấp quyền theo account (`standard_access_grants`) — chặng A chỉ hỗ trợ account;
--      nhóm người dùng hoãn sang migration riêng theo P3.
--   3) Schema tác vụ nạp T0–T5 (`standard_ingestion_jobs`, `standard_ingestion_events`,
--      `standard_quality_reports`), nội dung tiêu chuẩn (`standard_pages`, `standard_sections`,
--      `standard_chunks`, `standard_tables_formulas`, `standard_citations`) và nhật ký xem
--      (`standard_view_audits`).
--
-- Lưu ý thiết kế:
--   - Chỉ thêm (additive), idempotent, KHÔNG sửa cột/ràng buộc cũ gây phá hành vi hiện có.
--   - KHÔNG tạo cột hay bảng vector ở chặng A; vector sẽ nằm ở bảng riêng ở chặng C.
--   - Mọi trường `pdf_page_*` đều là chỉ số trang PDF (1-based); nhãn trang in nằm riêng ở
--     `printed_page_label` / `printed_page_start` / `printed_page_end`.
--   - Rollback thủ công: `migrations/down/013_standards_rag_stage_a.down.sql`.

-- =============================================================================
-- 1. Mở rộng bảng `standards` (A1 + A4)
-- =============================================================================
-- Ghi chú:
-- - `effective_date` và `last_verified_at` đã có từ 003_standards.sql, không thêm lại.
-- - `status_source` là tên/URL/mô tả nguồn xác nhận trạng thái tự do (vd 'VSQI', 'TCVN_VN',
--   'TCVN_QT', 'MANUAL'), chủ ý không đặt CHECK constraint cứng để nhận được nguồn mới.
ALTER TABLE standards
  ADD COLUMN IF NOT EXISTS distribution_scope text NOT NULL DEFAULT 'internal_only'
    CHECK (distribution_scope IN ('internal_only', 'restricted_external', 'public')),
  ADD COLUMN IF NOT EXISTS status_source text,
  ADD COLUMN IF NOT EXISTS status_verified_at timestamptz;

CREATE INDEX IF NOT EXISTS standards_distribution_scope_idx
  ON standards (distribution_scope);

-- =============================================================================
-- 2. Quyền xem nội dung theo account (A1)
-- =============================================================================
-- Chặn cấp quyền cho external khi `standards.distribution_scope = 'internal_only'` được
-- thực thi ở lớp ứng dụng (CLI/helper cấp quyền) VÀ lớp SQL đọc (`visibleStandardContentsWhere`),
-- vì PostgreSQL không cho phép CHECK constraint tham chiếu sang bảng khác.
CREATE TABLE IF NOT EXISTS standard_access_grants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  standard_id       uuid REFERENCES standards(id) ON DELETE CASCADE,
  standard_base_key text,
  granted_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz,
  revoked_at        timestamptz,
  revoked_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  note              text,
  CHECK ((standard_id IS NOT NULL) <> (standard_base_key IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > granted_at)
);

CREATE INDEX IF NOT EXISTS standard_access_grants_user_active_idx
  ON standard_access_grants (user_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS standard_access_grants_std_active_idx
  ON standard_access_grants (standard_id)
  WHERE revoked_at IS NULL AND standard_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS standard_access_grants_base_key_active_idx
  ON standard_access_grants (standard_base_key)
  WHERE revoked_at IS NULL AND standard_base_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS standard_access_grants_user_std_uniq
  ON standard_access_grants (user_id, standard_id)
  WHERE revoked_at IS NULL AND standard_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS standard_access_grants_user_base_key_uniq
  ON standard_access_grants (user_id, standard_base_key)
  WHERE revoked_at IS NULL AND standard_base_key IS NOT NULL;

-- =============================================================================
-- 3. Tác vụ nạp T0–T5, sự kiện và báo cáo chất lượng (A3)
-- =============================================================================
-- Chủ ý khóa theo `UNIQUE (file_sha256, pipeline_version)`: mỗi hash file vật lý tương ứng
-- một job toàn cục cho một `pipeline_version` để chống trùng lặp ngay ở tầng T0; khi T0 chưa
-- chốt được mã tiêu chuẩn (`needs_review`), `standard_id` có thể NULL và được gắn sau.
CREATE TABLE IF NOT EXISTS standard_ingestion_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  standard_id      uuid REFERENCES standards(id) ON DELETE SET NULL,
  document_file_id uuid REFERENCES document_files(id) ON DELETE SET NULL,
  file_sha256      text NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
  source_filename  text NOT NULL,
  pipeline_version text NOT NULL,
  status           text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'auto_ingested', 'needs_review', 'rejected', 'failed')),
  current_stage    text CHECK (current_stage IN ('T0', 'T1', 'T2', 'T3', 'T4', 'T5')),
  stage_statuses   jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message    text,
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (file_sha256, pipeline_version)
);

CREATE INDEX IF NOT EXISTS standard_ingestion_jobs_standard_idx
  ON standard_ingestion_jobs (standard_id);

CREATE INDEX IF NOT EXISTS standard_ingestion_jobs_status_idx
  ON standard_ingestion_jobs (status, pipeline_version);

CREATE TABLE IF NOT EXISTS standard_ingestion_events (
  id            bigserial PRIMARY KEY,
  job_id        uuid NOT NULL REFERENCES standard_ingestion_jobs(id) ON DELETE CASCADE,
  stage         text NOT NULL CHECK (stage IN ('T0', 'T1', 'T2', 'T3', 'T4', 'T5')),
  status        text NOT NULL CHECK (status IN ('started', 'completed', 'skipped', 'failed', 'flagged')),
  duration_ms   integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS standard_ingestion_events_job_idx
  ON standard_ingestion_events (job_id, created_at ASC);

CREATE TABLE IF NOT EXISTS standard_quality_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id           uuid NOT NULL UNIQUE REFERENCES standard_ingestion_jobs(id) ON DELETE CASCADE,
  standard_id      uuid REFERENCES standards(id) ON DELETE SET NULL,
  pipeline_version text NOT NULL,
  decision         text NOT NULL CHECK (decision IN ('auto_ingest', 'needs_review', 'reject')),
  gates            jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS standard_quality_reports_standard_idx
  ON standard_quality_reports (standard_id, pipeline_version);

CREATE INDEX IF NOT EXISTS standard_quality_reports_decision_idx
  ON standard_quality_reports (decision);

-- =============================================================================
-- 4. Nội dung tiêu chuẩn: trang, cây mục lục, chunk, bảng/công thức, viện dẫn (A3)
-- =============================================================================
-- `pdf_page_index` là chỉ số trang PDF (1-based).
-- `printed_page_label` là nhãn trang in trên tài liệu (vd 'i', '1', 'A-1').
CREATE TABLE IF NOT EXISTS standard_pages (
  id                 bigserial PRIMARY KEY,
  standard_id        uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  job_id             uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  pdf_page_index     integer NOT NULL CHECK (pdf_page_index >= 1),
  printed_page_label text,
  char_count         integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  flags              text[] NOT NULL DEFAULT '{}',
  is_anomalous       boolean NOT NULL DEFAULT false,
  pipeline_version   text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (standard_id, pipeline_version, pdf_page_index)
);

CREATE INDEX IF NOT EXISTS standard_pages_standard_idx
  ON standard_pages (standard_id, pipeline_version, pdf_page_index);

CREATE INDEX IF NOT EXISTS standard_pages_job_idx
  ON standard_pages (job_id);

CREATE INDEX IF NOT EXISTS standard_pages_anomalous_idx
  ON standard_pages (standard_id)
  WHERE is_anomalous = true;

-- `pdf_page_start` / `pdf_page_end` là chỉ số trang PDF (1-based), cho phép NULL vì một nút
-- mục lục dựng từ T3 có thể chưa đối chiếu được biên trang PDF chính xác; nhãn trang in
-- tương ứng lưu ở `printed_page_start` / `printed_page_end`.
CREATE TABLE IF NOT EXISTS standard_sections (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  standard_id        uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  job_id             uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  parent_id          uuid REFERENCES standard_sections(id) ON DELETE CASCADE,
  section_key        text NOT NULL,
  clause_no          text,
  title              text NOT NULL,
  heading_path       text NOT NULL,
  section_role       text NOT NULL
    CHECK (section_role IN ('main', 'annex', 'commentary', 'foreword', 'other')),
  pdf_page_start     integer CHECK (pdf_page_start IS NULL OR pdf_page_start >= 1),
  pdf_page_end       integer CHECK (pdf_page_end IS NULL OR pdf_page_start IS NULL OR pdf_page_end >= pdf_page_start),
  printed_page_start text,
  printed_page_end   text,
  position           integer NOT NULL,
  pipeline_version   text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (standard_id, pipeline_version, section_key)
);

CREATE INDEX IF NOT EXISTS standard_sections_standard_pos_idx
  ON standard_sections (standard_id, pipeline_version, position);

CREATE INDEX IF NOT EXISTS standard_sections_parent_idx
  ON standard_sections (parent_id);

CREATE INDEX IF NOT EXISTS standard_sections_job_idx
  ON standard_sections (job_id);

-- `pdf_page_start` / `pdf_page_end` là chỉ số trang PDF (1-based), bắt buộc NOT NULL vì mọi
-- chunk đều neo vào vị trí trang PDF cụ thể; nhãn trang in lưu riêng ở `printed_page_label`.
-- Không chứa cột vector ở đây (vector nằm ở bảng riêng ở chặng C).
CREATE TABLE IF NOT EXISTS standard_chunks (
  id                    bigserial PRIMARY KEY,
  standard_id           uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  job_id                uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  section_id            uuid REFERENCES standard_sections(id) ON DELETE SET NULL,
  chunk_key             text NOT NULL,
  position              integer NOT NULL,
  chunk_type            text NOT NULL CHECK (chunk_type IN ('text', 'table', 'formula', 'figure_caption')),
  section_role          text NOT NULL CHECK (section_role IN ('main', 'annex', 'commentary', 'foreword', 'other')),
  heading_path          text NOT NULL,
  content               text NOT NULL,
  token_count           integer NOT NULL CHECK (token_count >= 0),
  pdf_page_start        integer NOT NULL CHECK (pdf_page_start >= 1),
  pdf_page_end          integer NOT NULL CHECK (pdf_page_end >= pdf_page_start),
  printed_page_label    text,
  bbox                  jsonb,
  extraction_confidence numeric(4, 3) CHECK (extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)),
  flags                 text[] NOT NULL DEFAULT '{}',
  pipeline_version      text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (standard_id, pipeline_version, chunk_key)
);

CREATE INDEX IF NOT EXISTS standard_chunks_standard_pos_idx
  ON standard_chunks (standard_id, pipeline_version, position);

CREATE INDEX IF NOT EXISTS standard_chunks_section_idx
  ON standard_chunks (section_id);

CREATE INDEX IF NOT EXISTS standard_chunks_job_idx
  ON standard_chunks (job_id);

CREATE INDEX IF NOT EXISTS standard_chunks_type_idx
  ON standard_chunks (standard_id, chunk_type);

-- `pdf_page_start` / `pdf_page_end` là chỉ số trang PDF (1-based).
-- `crop_image_ref` chỉ là chuỗi tham chiếu tương đối; chặng A/B chưa tạo dịch vụ lưu hay đọc ảnh.
CREATE TABLE IF NOT EXISTS standard_tables_formulas (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  standard_id           uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  job_id                uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  section_id            uuid REFERENCES standard_sections(id) ON DELETE SET NULL,
  chunk_id              bigint REFERENCES standard_chunks(id) ON DELETE SET NULL,
  kind                  text NOT NULL CHECK (kind IN ('table', 'formula')),
  artifact_key          text NOT NULL,
  label                 text,
  pdf_page_start        integer NOT NULL CHECK (pdf_page_start >= 1),
  pdf_page_end          integer NOT NULL CHECK (pdf_page_end >= pdf_page_start),
  printed_page_label    text,
  bbox                  jsonb,
  crop_image_ref        text,
  representation_format text CHECK (representation_format IN ('markdown', 'html', 'json', 'latex', 'plain_text')),
  representation        text,
  extraction_confidence numeric(4, 3) CHECK (extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)),
  use_original_image    boolean NOT NULL DEFAULT false,
  pipeline_version      text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (standard_id, pipeline_version, artifact_key)
);

CREATE INDEX IF NOT EXISTS standard_tables_formulas_standard_idx
  ON standard_tables_formulas (standard_id, pipeline_version);

CREATE INDEX IF NOT EXISTS standard_tables_formulas_section_idx
  ON standard_tables_formulas (section_id);

CREATE INDEX IF NOT EXISTS standard_tables_formulas_chunk_idx
  ON standard_tables_formulas (chunk_id);

CREATE INDEX IF NOT EXISTS standard_tables_formulas_job_idx
  ON standard_tables_formulas (job_id);

-- `source_pdf_page` là chỉ số trang PDF (1-based).
-- Chỉ số duy nhất `standard_citations_dedup_idx` tính cả `source_section_id` và `source_pdf_page`
-- (COALESCE cho trường hợp NULL) để cùng một tiêu chuẩn đích được viện dẫn ở nhiều điều khoản/trang
-- khác nhau vẫn lưu đầy đủ mà không đụng UNIQUE.
-- `occurrence_index` là số thứ tự lần nhắc (0, 1, 2, ...) trong cùng một
-- (section, page, target_norm, citation_type): cùng một đích được nhắc nhiều lần trong cùng một
-- điều/khoản và cùng trang vẫn là nhiều lần viện dẫn riêng biệt, không được gom thành một.
-- Extractor (chặng B) gán theo thứ tự xuất hiện trong tài liệu; thiếu discriminator này thì
-- lần nhắc thứ hai sẽ fail UNIQUE và chặn cả job nạp.
CREATE TABLE IF NOT EXISTS standard_citations (
  id                 bigserial PRIMARY KEY,
  source_standard_id uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  job_id             uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  source_section_id  uuid REFERENCES standard_sections(id) ON DELETE SET NULL,
  source_pdf_page    integer CHECK (source_pdf_page IS NULL OR source_pdf_page >= 1),
  occurrence_index   integer NOT NULL DEFAULT 0 CHECK (occurrence_index >= 0),
  target_code_raw    text NOT NULL,
  target_norm        text NOT NULL,
  target_base_key    text,
  target_standard_id uuid REFERENCES standards(id) ON DELETE SET NULL,
  link_status        text NOT NULL CHECK (link_status IN ('linked', 'linked_stub', 'unlinked')),
  citation_type      text NOT NULL DEFAULT 'normative'
    CHECK (citation_type IN ('normative', 'informative', 'inline')),
  pipeline_version   text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS standard_citations_dedup_idx
  ON standard_citations (
    source_standard_id,
    pipeline_version,
    COALESCE(source_section_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(source_pdf_page, 0),
    target_norm,
    citation_type,
    occurrence_index
  );

CREATE INDEX IF NOT EXISTS standard_citations_source_idx
  ON standard_citations (source_standard_id, pipeline_version);

CREATE INDEX IF NOT EXISTS standard_citations_job_idx
  ON standard_citations (job_id);

CREATE INDEX IF NOT EXISTS standard_citations_target_idx
  ON standard_citations (target_standard_id)
  WHERE target_standard_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS standard_citations_link_status_idx
  ON standard_citations (source_standard_id, link_status);

-- =============================================================================
-- 5. Nhật ký xem (A3 — ở chặng A/B chỉ có bảng, chưa có HTTP route)
-- =============================================================================
CREATE TABLE IF NOT EXISTS standard_view_audits (
  id          bigserial PRIMARY KEY,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  standard_id uuid NOT NULL REFERENCES standards(id) ON DELETE CASCADE,
  view_type   text NOT NULL CHECK (view_type IN ('metadata', 'chunk', 'page', 'pdf_full', 'citation')),
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  viewed_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS standard_view_audits_standard_viewed_idx
  ON standard_view_audits (standard_id, viewed_at DESC);

CREATE INDEX IF NOT EXISTS standard_view_audits_user_viewed_idx
  ON standard_view_audits (user_id, viewed_at DESC)
  WHERE user_id IS NOT NULL;
