import { describe, it, expect } from 'vitest';
import type pg from 'pg';
import { canAccessStandardContent } from '../src/standards/access.js';
import {
  classifyRelationLinkStatus,
  deriveStandardLifecycle,
  getStandardLifecycle
} from '../src/standards/lifecycle.js';
import type { LookupRelation, StandardRow } from '../src/standards/repository.js';

const SELF_ID = '11111111-1111-4111-8111-111111111111';
const REPLACER_1_ID = '22222222-2222-4222-8222-222222222222';
const REPLACER_2_ID = '33333333-3333-4333-8333-333333333333';
const STUB_ID = '44444444-4444-4444-8444-444444444444';
const OLD_ID = '55555555-5555-4555-8555-555555555555';

function makeStd(overrides: Partial<StandardRow> = {}): StandardRow {
  const now = new Date('2026-12-08T00:00:00Z');
  return {
    id: SELF_ID,
    org: 'TCVN',
    number: '9143',
    part: null,
    year: 2012,
    amendment: null,
    suffix: null,
    normalized_code: 'TCVN9143:2012',
    base_key: 'TCVN9143',
    code_key_raw: 'TCVN9143:2012',
    code_display: 'TCVN 9143:2012',
    title_vi: 'Tiêu chuẩn mẫu',
    title_en: null,
    status: 'Active',
    issued_date: '2012-01-01',
    effective_date: '2012-06-01',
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
    status_source: 'TCVN_VN',
    status_verified_at: now,
    ...overrides
  };
}

function makeRel(overrides: Partial<LookupRelation>): LookupRelation {
  return {
    direction: 'incoming',
    type: 'replaces',
    to_code_raw: 'TCVN 9143:2012',
    to_norm: 'TCVN9143:2012',
    to_base_key: 'TCVN9143',
    to_id: SELF_ID,
    from_id: REPLACER_1_ID,
    source: 'TCVN_VN',
    other_normalized_code: 'TCVN9143:2022',
    other_code_display: 'TCVN 9143:2022',
    other_detail_level: 'full',
    ...overrides
  };
}

describe('classifyRelationLinkStatus', () => {
  it('phân loại đúng unlinked / linked_stub / linked', () => {
    expect(classifyRelationLinkStatus(null, null)).toBe('unlinked');
    expect(classifyRelationLinkStatus(null, 'full')).toBe('unlinked');
    expect(classifyRelationLinkStatus(STUB_ID, 'stub')).toBe('linked_stub');
    expect(classifyRelationLinkStatus(REPLACER_1_ID, 'summary')).toBe('linked');
    expect(classifyRelationLinkStatus(REPLACER_1_ID, 'full')).toBe('linked');
    expect(classifyRelationLinkStatus(REPLACER_1_ID, 'manual')).toBe('linked');
  });
});

describe('deriveStandardLifecycle — quy tắc vòng đời & đa bên thay thế (A4)', () => {
  it('Withdrawn ưu tiên cao nhất, kể cả khi có cạnh incoming replaces', () => {
    const lifecycle = deriveStandardLifecycle(makeStd({ status: 'Withdrawn' }), [
      makeRel({ direction: 'incoming', from_id: REPLACER_1_ID })
    ]);
    expect(lifecycle.displayStatus).toBe('Withdrawn');
    expect(lifecycle.replacedBy).toHaveLength(1);
  });

  it('Active hoặc Unknown có >= 1 cạnh incoming replaces -> Superseded và trả về ĐẦY ĐỦ danh sách bên thay thế', () => {
    const rels: LookupRelation[] = [
      makeRel({
        direction: 'incoming',
        from_id: REPLACER_1_ID,
        other_normalized_code: 'TCVN9143-1:2022',
        other_code_display: 'TCVN 9143-1:2022',
        other_detail_level: 'full'
      }),
      makeRel({
        direction: 'incoming',
        from_id: REPLACER_2_ID,
        other_normalized_code: 'TCVN9143-2:2022',
        other_code_display: 'TCVN 9143-2:2022',
        other_detail_level: 'manual'
      }),
      // Cạnh equivalent không kích hoạt Superseded
      makeRel({
        direction: 'incoming',
        type: 'equivalent',
        from_id: STUB_ID,
        other_detail_level: 'stub'
      })
    ];

    const fromActive = deriveStandardLifecycle(makeStd({ status: 'Active' }), rels);
    expect(fromActive.displayStatus).toBe('Superseded');
    expect(fromActive.replacedBy.map((x) => x.code)).toEqual([
      'TCVN 9143-1:2022',
      'TCVN 9143-2:2022'
    ]);
    expect(fromActive.replacedBy.every((x) => x.linkStatus === 'linked')).toBe(true);

    const fromUnknown = deriveStandardLifecycle(makeStd({ status: 'Unknown' }), rels);
    expect(fromUnknown.displayStatus).toBe('Superseded');
  });

  it('cạnh incoming replaces từ bản stub vẫn kích hoạt Superseded và gắn linkStatus = linked_stub (kiểm tra đúng chiều from_id)', () => {
    // Lưu ý: `to_id` là SELF_ID (bản full), còn `from_id` là STUB_ID (bản stub).
    // Hàm phải xét đầu kia (`from_id` + `other_detail_level`), KHÔNG được nhìn nhầm sang `to_id`.
    const relFromStub = makeRel({
      direction: 'incoming',
      type: 'replaces',
      from_id: STUB_ID,
      to_id: SELF_ID,
      other_normalized_code: 'TCVN9143:2025',
      other_code_display: 'TCVN 9143:2025',
      other_detail_level: 'stub'
    });

    const lifecycle = deriveStandardLifecycle(
      makeStd({ status: 'Active', detail_level: 'full' }),
      [relFromStub]
    );
    expect(lifecycle.displayStatus).toBe('Superseded');
    expect(lifecycle.replacedBy).toEqual([
      {
        code: 'TCVN 9143:2025',
        normalizedCode: 'TCVN9143:2025',
        standardId: STUB_ID,
        detailLevel: 'stub',
        linkStatus: 'linked_stub',
        source: 'TCVN_VN',
        rawCode: 'TCVN 9143:2012'
      }
    ]);
  });

  it('Active / Unknown khi không có cạnh incoming replaces giữ nguyên Active / Unknown', () => {
    const active = deriveStandardLifecycle(makeStd({ status: 'Active' }), []);
    expect(active.displayStatus).toBe('Active');
    expect(active.replacedBy).toEqual([]);

    const unknown = deriveStandardLifecycle(makeStd({ status: 'Unknown' }), []);
    expect(unknown.displayStatus).toBe('Unknown');
  });

  it('giữ nguyên cạnh outgoing chưa nối (to_id null -> unlinked) và cạnh outgoing tới stub (linked_stub)', () => {
    const rels: LookupRelation[] = [
      makeRel({
        direction: 'outgoing',
        type: 'replaces',
        from_id: SELF_ID,
        to_id: null,
        to_code_raw: '14 TCN 58',
        to_norm: '14TCN58',
        to_base_key: '14TCN58',
        other_normalized_code: null,
        other_code_display: null,
        other_detail_level: null
      }),
      makeRel({
        direction: 'outgoing',
        type: 'replaces',
        from_id: SELF_ID,
        to_id: STUB_ID,
        to_code_raw: 'TCVN 9143:2001',
        to_norm: 'TCVN9143:2001',
        to_base_key: 'TCVN9143',
        other_normalized_code: 'TCVN9143:2001',
        other_code_display: 'TCVN 9143:2001',
        other_detail_level: 'stub'
      }),
      makeRel({
        direction: 'outgoing',
        type: 'replaces',
        from_id: SELF_ID,
        to_id: OLD_ID,
        to_code_raw: 'TCVN 9143:1995',
        to_norm: 'TCVN9143:1995',
        to_base_key: 'TCVN9143',
        other_normalized_code: 'TCVN9143:1995',
        other_code_display: 'TCVN 9143:1995',
        other_detail_level: 'summary'
      })
    ];

    const lifecycle = deriveStandardLifecycle(makeStd({ status: 'Active' }), rels);
    expect(lifecycle.replaces).toEqual([
      {
        code: '14 TCN 58',
        normalizedCode: '14TCN58',
        standardId: null,
        detailLevel: null,
        linkStatus: 'unlinked',
        source: 'TCVN_VN',
        rawCode: '14 TCN 58'
      },
      {
        code: 'TCVN 9143:2001',
        normalizedCode: 'TCVN9143:2001',
        standardId: STUB_ID,
        detailLevel: 'stub',
        linkStatus: 'linked_stub',
        source: 'TCVN_VN',
        rawCode: 'TCVN 9143:2001'
      },
      {
        code: 'TCVN 9143:1995',
        normalizedCode: 'TCVN9143:1995',
        standardId: OLD_ID,
        detailLevel: 'summary',
        linkStatus: 'linked',
        source: 'TCVN_VN',
        rawCode: 'TCVN 9143:1995'
      }
    ]);
  });

  it('bản stub (detail_level = stub) bị loại khỏi truy xuất nội dung nhưng vẫn hiện đủ trong chuỗi thay thế', () => {
    const stubStd = makeStd({
      id: STUB_ID,
      normalized_code: 'TCVN9143:2025',
      code_display: 'TCVN 9143:2025',
      status: 'Unknown',
      detail_level: 'stub',
      distribution_scope: 'public'
    });

    expect(
      canAccessStandardContent(
        {
          id: 'admin-1',
          username: null,
          email: 'a@congty.vn',
          role: 'admin',
          displayName: null,
          userType: 'internal',
          status: 'active',
          mustChangePassword: false
        },
        stubStd,
        [],
        []
      )
    ).toBe(false);

    const stubLifecycle = deriveStandardLifecycle(stubStd, [
      makeRel({
        direction: 'outgoing',
        type: 'replaces',
        from_id: STUB_ID,
        to_id: SELF_ID,
        to_code_raw: 'TCVN 9143:2012',
        other_normalized_code: 'TCVN9143:2012',
        other_code_display: 'TCVN 9143:2012',
        other_detail_level: 'full'
      })
    ]);
    expect(stubLifecycle.isStub).toBe(true);
    expect(stubLifecycle.replaces[0].code).toBe('TCVN 9143:2012');
    expect(stubLifecycle.replaces[0].linkStatus).toBe('linked');
  });
});

describe('getStandardLifecycle — đọc từ DB (FakePool)', () => {
  it('trả null khi không tìm thấy tiêu chuẩn, trả lifecycle đầy đủ kèm status_source khi tìm thấy', async () => {
    const std = makeStd({ status: 'Active', status_source: 'VSQI' });
    const fakePool = {
      async query(sql: string, params: unknown[] = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s === 'SELECT * FROM standards WHERE id = $1') {
          return { rows: params[0] === SELF_ID ? [std] : [] };
        }
        if (s.includes('FROM standard_relations r') && s.includes('UNION ALL')) {
          expect(s).toContain('t.detail_level AS other_detail_level');
          expect(s).toContain('f.detail_level AS other_detail_level');
          return {
            rows: [
              makeRel({
                direction: 'incoming',
                from_id: REPLACER_1_ID,
                other_detail_level: 'full'
              })
            ]
          };
        }
        throw new Error(`Unexpected SQL: ${s}`);
      }
    } as unknown as pg.Pool;

    expect(await getStandardLifecycle(fakePool, '00000000-0000-4000-8000-000000000000')).toBeNull();
    const res = await getStandardLifecycle(fakePool, SELF_ID);
    expect(res?.displayStatus).toBe('Superseded');
    expect(res?.statusSource).toBe('VSQI');
    expect(res?.replacedBy[0].linkStatus).toBe('linked');
  });
});
