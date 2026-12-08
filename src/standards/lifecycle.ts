import type pg from 'pg';
import {
  listStandardRelations,
  type DetailLevel,
  type LookupRelation,
  type StandardRow,
  type StandardStatus
} from './repository.js';

type Queryable = pg.Pool | pg.PoolClient;

export type DisplayStatus = 'Withdrawn' | 'Superseded' | 'Active' | 'Unknown';
export type RelationLinkStatus = 'linked' | 'linked_stub' | 'unlinked';

export interface LifecycleRelationItem {
  code: string;
  normalizedCode: string | null;
  standardId: string | null;
  detailLevel: DetailLevel | null;
  linkStatus: RelationLinkStatus;
  source: string | null;
  rawCode: string;
}

export interface StandardLifecycle {
  standardId: string;
  normalizedCode: string;
  codeDisplay: string;
  rawStatus: StandardStatus;
  displayStatus: DisplayStatus;
  isStub: boolean;
  /** Toàn bộ danh sách tiêu chuẩn thay thế tiêu chuẩn này (incoming `replaces`), kể cả stub. */
  replacedBy: LifecycleRelationItem[];
  /** Toàn bộ danh sách tiêu chuẩn mà tiêu chuẩn này thay thế (outgoing `replaces`), giữ nguyên cả cạnh chưa nối. */
  replaces: LifecycleRelationItem[];
  statusSource: string | null;
  statusVerifiedAt: Date | null;
  effectiveDate: string | null;
  lastVerifiedAt: Date | null;
}

/**
 * Phân loại trạng thái nối của đầu kia trong một cạnh quan hệ:
 * - `unlinked`: đầu kia chưa có bản ghi (`otherId === null`).
 * - `linked_stub`: đầu kia có bản ghi nhưng ở mức `'stub'`.
 * - `linked`: đầu kia đã nối tới bản ghi `'summary' | 'full' | 'manual'`.
 */
export function classifyRelationLinkStatus(
  otherId: string | null,
  otherDetailLevel: DetailLevel | null | undefined
): RelationLinkStatus {
  if (otherId === null) return 'unlinked';
  if (otherDetailLevel === 'stub') return 'linked_stub';
  return 'linked';
}

function toLifecycleRelationItem(r: LookupRelation): LifecycleRelationItem {
  // Đầu kia của cạnh: incoming xét `from_id` (bên thay thế), outgoing xét `to_id` (bên bị thay).
  const otherId = r.direction === 'incoming' ? r.from_id : r.to_id;
  const linkStatus = classifyRelationLinkStatus(otherId, r.other_detail_level);
  return {
    code: r.other_code_display ?? r.other_normalized_code ?? r.to_code_raw,
    normalizedCode: r.other_normalized_code ?? (r.direction === 'outgoing' ? r.to_norm : null),
    standardId: otherId,
    detailLevel: r.other_detail_level ?? null,
    linkStatus,
    source: r.source,
    rawCode: r.to_code_raw
  };
}

/**
 * Suy ra trạng thái vòng đời hiển thị và danh sách thay thế hai chiều cho một tiêu chuẩn (A4).
 *
 * Thứ tự ưu tiên `displayStatus`:
 *   1. `Withdrawn` nếu `standard.status === 'Withdrawn'`
 *   2. `Superseded` nếu có ít nhất 1 cạnh incoming `replaces` (kể cả khi bên thay thế là `stub`)
 *   3. `Active` nếu `standard.status === 'Active'`
 *   4. `Unknown` trong các trường hợp còn lại
 *
 * Không thêm cột `superseded_by`; giữ toàn bộ cạnh (không cắt 1 cạnh đầu tiên) và
 * giữ nguyên cạnh chưa nối (`to_id IS NULL`) dưới dạng `linkStatus: 'unlinked'`.
 */
export function deriveStandardLifecycle(
  standard: StandardRow,
  relations: readonly LookupRelation[]
): StandardLifecycle {
  const replacedBy = relations
    .filter((r) => r.direction === 'incoming' && r.type === 'replaces')
    .map(toLifecycleRelationItem);

  const replaces = relations
    .filter((r) => r.direction === 'outgoing' && r.type === 'replaces')
    .map(toLifecycleRelationItem);

  let displayStatus: DisplayStatus;
  if (standard.status === 'Withdrawn') {
    displayStatus = 'Withdrawn';
  } else if (replacedBy.length > 0) {
    displayStatus = 'Superseded';
  } else if (standard.status === 'Active') {
    displayStatus = 'Active';
  } else {
    displayStatus = 'Unknown';
  }

  return {
    standardId: standard.id,
    normalizedCode: standard.normalized_code,
    codeDisplay: standard.code_display,
    rawStatus: standard.status,
    displayStatus,
    isStub: standard.detail_level === 'stub',
    replacedBy,
    replaces,
    statusSource: standard.status_source ?? null,
    statusVerifiedAt: standard.status_verified_at ?? null,
    effectiveDate: standard.effective_date,
    lastVerifiedAt: standard.last_verified_at
  };
}

/**
 * Đọc tiêu chuẩn + toàn bộ quan hệ từ DB rồi suy ra thông tin vòng đời (A4).
 */
export async function getStandardLifecycle(
  db: Queryable,
  standardId: string
): Promise<StandardLifecycle | null> {
  const stdRes = await db.query<StandardRow>('SELECT * FROM standards WHERE id = $1', [
    standardId
  ]);
  const standard = stdRes.rows[0];
  if (!standard) return null;
  const relations = await listStandardRelations(db, standard.id);
  return deriveStandardLifecycle(standard, relations);
}
