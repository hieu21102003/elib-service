import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  chatLegal,
  createGeminiChatClientFromEnv,
  DEFAULT_LEGAL_CHAT_MODE,
  DEFAULT_LEGAL_CHAT_MODEL,
  DEFAULT_LEGAL_CHAT_MODEL_FALLBACK,
  FakeLlmClient,
  GeminiChatClient,
  resolveLegalChatMode,
  type LegalChatLogEntry,
} from '../src/legal/chat.js';
import {
  assertSafeTestDatabase,
  extractDbNameFromUrl,
  resolveTestDatabaseUrl,
} from '../src/legal/db-safety.js';
import { DEFAULT_LEGAL_EMBED_DIM, DeterministicFakeEmbedder, type Queryable } from '../src/legal/embeddings.js';
import type { AvailableLegalDocSummary, RetrievedLegalChunk, RetrieveLegalResult } from '../src/legal/retrieve.js';
import {
  evaluateCase,
  matchesAllCitations,
  matchesAnyCitation,
  matchesSingleCitation,
  parseEvalQuestionsYaml,
  summarizeEvalOutcomes,
} from '../src/scripts/legal-eval.js';
import { parseDocumentMetadataFieldsFromYaml } from '../src/scripts/legal-index-amendments.js';

const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

class NoopDb implements Queryable {
  async query<T = Record<string, unknown>>(): Promise<{ rows: T[]; rowCount: number }> {
    return { rows: [], rowCount: 0 };
  }
}

const SAMPLE_DOCS: AvailableLegalDocSummary[] = [
  {
    so_hieu: '95/2025/QH15',
    ten_van_ban: 'Luật Đường sắt',
    ten_ngan: 'Luật Đường sắt',
    phu_luc_khong_nap: [],
    huong_dan: [],
  },
  {
    so_hieu: '16/2026/NĐ-CP',
    ten_van_ban: 'Nghị định quy định chi tiết một số điều Luật Đường sắt',
    ten_ngan: 'Nghị định quy định chi tiết Luật Đường sắt',
    phu_luc_khong_nap: ['Phụ lục V (trang 196-201): mẫu nhãn', 'Phụ lục I–IV (trang 27-195): danh mục'],
    huong_dan: ['95/2025/QH15'],
  },
  {
    so_hieu: '67/2026/NĐ-CP',
    ten_van_ban: 'Nghị định thiết kế kỹ thuật tổng thể dự án đường sắt',
    ten_ngan: 'Nghị định FEED 67',
    phu_luc_khong_nap: [],
    huong_dan: ['95/2025/QH15'],
  },
  {
    so_hieu: '123/2025/NĐ-CP',
    ten_van_ban: 'Nghị định thiết kế FEED và cơ chế đặc thù dự án đường sắt',
    ten_ngan: 'Nghị định 123',
    phu_luc_khong_nap: [],
    huong_dan: ['172/2024/QH15', '187/2025/QH15', '188/2025/QH15'],
  },
  {
    so_hieu: '217/2026/NĐ-CP',
    ten_van_ban: 'Nghị định quy định chi tiết một số điều của Luật Xây dựng về quản lý hoạt động xây dựng',
    ten_ngan: 'Nghị định quản lý hoạt động xây dựng',
    phu_luc_khong_nap: ['Phụ lục I (biểu mẫu)', 'Phụ lục II (biểu mẫu)', 'Phụ lục III (danh mục)', 'Phụ lục IV (bảng)'],
    huong_dan: ['135/2025/QH15'],
  },
];

function makeD1RetrieveOverride(): RetrieveLegalResult {
  const chunks: RetrievedLegalChunk[] = [
    {
      chunk_id: 1,
      chunk_key: '95-2025-QH15#d18',
      so_hieu: '95/2025/QH15',
      ten_van_ban: 'Luật Đường sắt',
      ten_ngan: 'Luật Đường sắt',
      dieu_so: '18',
      heading_path: 'Luật Đường sắt 95/2025/QH15 – Điều 18',
      level: 'dieu',
      content: 'Điều 18. Quản lý nhà nước\n2. Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.',
      flags: [],
      cau_truc: { '2': [] },
      token_count: 100,
      scores: { vector: 0.8, rrf: 0.03 },
      source: 'hybrid',
    },
    {
      chunk_id: 2,
      chunk_key: '67-2026-ND-CP#d32#k1',
      so_hieu: '67/2026/NĐ-CP',
      ten_van_ban: 'Nghị định FEED 67',
      ten_ngan: 'Nghị định FEED 67',
      dieu_so: '32',
      khoan_so: '1',
      heading_path: 'NĐ 67/2026 – Điều 32 – Khoản 1',
      level: 'khoan',
      content: '1. Sửa đổi, bổ sung khoản 1 Điều 4 như sau:\n> “1. Việc khảo sát, lập, thẩm định theo bản sửa đổi năm 2026.”',
      flags: [],
      cau_truc: { '1': [] },
      token_count: 100,
      scores: { vector: 0.78, rrf: 0.025 },
      source: 'amendment',
    },
    {
      chunk_id: 3,
      chunk_key: '123-2025-ND-CP#d4#k1',
      so_hieu: '123/2025/NĐ-CP',
      ten_van_ban: 'Nghị định 123',
      ten_ngan: 'Nghị định 123',
      dieu_so: '4',
      khoan_so: '1',
      heading_path: 'NĐ 123/2025 – Điều 4 – Khoản 1',
      level: 'khoan',
      content: '1. Việc khảo sát, lập, thẩm định, phê duyệt dự án thực hiện theo bản gốc năm 2025.',
      flags: [],
      cau_truc: { '1': [] },
      token_count: 100,
      scores: { vector: 0.77, rrf: 0.022 },
      source: 'hybrid',
      amended_by: [
        {
          source_chunk_key: '67-2026-ND-CP#d32#k1',
          source_so_hieu: '67/2026/NĐ-CP',
          source_dieu: '32',
          source_khoan: '1',
          target_so_hieu: '123/2025/NĐ-CP',
          target_dieu: '4',
          target_khoan: '1',
          target_diem: null,
          action: 'sua_doi',
          raw_text: '1. Sửa đổi, bổ sung khoản 1 Điều 4 như sau:',
          effective_date: '2026-03-04',
          confidence: 'parsed',
        },
      ],
    },
    {
      chunk_id: 4,
      chunk_key: '123-2025-ND-CP#d57',
      so_hieu: '123/2025/NĐ-CP',
      ten_van_ban: 'Nghị định 123',
      ten_ngan: 'Nghị định 123',
      dieu_so: '57',
      heading_path: 'NĐ 123/2025 – Điều 57',
      level: 'dieu',
      content: 'Điều 57. Kiện toàn Ban QLDA\n1. Bộ trưởng Bộ Xây dựng quyết định kiện toàn các Ban Quản lý dự án chuyên ngành.',
      flags: [],
      cau_truc: { '1': [] },
      token_count: 100,
      scores: { vector: 0.75, rrf: 0.02 },
      source: 'hybrid',
    },
    {
      chunk_id: 5,
      chunk_key: '123-2025-ND-CP#d62',
      so_hieu: '123/2025/NĐ-CP',
      ten_van_ban: 'Nghị định 123',
      ten_ngan: 'Nghị định 123',
      dieu_so: '62',
      heading_path: 'NĐ 123/2025 – Điều 62',
      level: 'dieu',
      content: 'Điều 62. Điều khoản thi hành (điểm a khoản 2 đã bị bãi bỏ).',
      flags: [],
      cau_truc: { '2': ['a'] },
      token_count: 80,
      scores: { vector: 0.72, rrf: 0.018 },
      source: 'hybrid',
      repealed_by: [
        {
          source_chunk_key: '67-2026-ND-CP#d32#k13',
          source_so_hieu: '67/2026/NĐ-CP',
          source_dieu: '32',
          source_khoan: '13',
          target_so_hieu: '123/2025/NĐ-CP',
          target_dieu: '62',
          target_khoan: '2',
          target_diem: 'a',
          action: 'bai_bo',
          raw_text: '13. Bãi bỏ điểm a khoản 2 Điều 62.',
          effective_date: '2026-03-04',
          confidence: 'parsed',
        },
      ],
    },
  ];

  return {
    chunks,
    direct: { matched: false },
    signals: {
      maxCosine: 0.8,
      ftsHitTokens: 4,
      ftsTokensUsed: ['quan', 'ly', 'du', 'an'],
      status: 'ok',
      confidence: 'high',
    },
    availableDocs: SAMPLE_DOCS,
  };
}

describe('L2.8 Mục 0b — Chốt chặn an toàn cho test tích hợp DB', () => {
  it('từ chối DB không chứa "test" trong tên và từ chối DB đang có văn bản legal thật; cho phép elib_test sạch', async () => {
    expect(extractDbNameFromUrl('postgres://elib:pass@127.0.0.1:5439/elib')).toBe('elib');
    expect(extractDbNameFromUrl('postgres://elib:pass@127.0.0.1:5439/elib_test')).toBe('elib_test');
    expect(
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgres://elib:pass@127.0.0.1:5439/elib_test',
        DATABASE_URL: 'postgres://elib:pass@127.0.0.1:5439/elib',
      })
    ).toBe('postgres://elib:pass@127.0.0.1:5439/elib_test');

    // 1) DB tên "elib" (dev) -> BỊ CHẶN ngay lập tức
    const devPool: Queryable = {
      async query<T = Record<string, unknown>>(sql: string) {
        if (sql.includes('current_database')) return { rows: [{ db: 'elib' } as T], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };
    await expect(
      assertSafeTestDatabase(devPool, 'postgres://elib:change-me@127.0.0.1:5439/elib')
    ).rejects.toThrow(/AN TOÀN DB.*không chứa "test"/i);

    // 2) DB tên "elib_test" nhưng lại đang chứa 6 văn bản legal thật -> VẪN BỊ CHẶN
    const taintedTestPool: Queryable = {
      async query<T = Record<string, unknown>>(sql: string) {
        if (sql.includes('current_database')) return { rows: [{ db: 'elib_test' } as T], rowCount: 1 };
        if (sql.includes('to_regclass')) return { rows: [{ tbl: 'legal_documents' } as T], rowCount: 1 };
        if (sql.includes('count(*)')) return { rows: [{ cnt: 6 } as T], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };
    await expect(
      assertSafeTestDatabase(taintedTestPool, 'postgres://elib:change-me@127.0.0.1:5439/elib_test')
    ).rejects.toThrow(/AN TOÀN DB.*6 văn bản pháp luật thật/i);

    // 3) DB tên "elib_test" rỗng hoặc chỉ có fixture TEST -> ĐƯỢC PHÉP chạy
    const cleanTestPool: Queryable = {
      async query<T = Record<string, unknown>>(sql: string) {
        if (sql.includes('current_database')) return { rows: [{ db: 'elib_test' } as T], rowCount: 1 };
        if (sql.includes('to_regclass')) return { rows: [{ tbl: 'legal_documents' } as T], rowCount: 1 };
        if (sql.includes('count(*)')) return { rows: [{ cnt: 0 } as T], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };
    const ok = await assertSafeTestDatabase(
      cleanTestPool,
      'postgres://elib:change-me@127.0.0.1:5439/elib_test'
    );
    expect(ok).toEqual({ databaseName: 'elib_test', realLegalDocsCount: 0 });
  });
});

describe('L2.8 Mục 1 & 2 — Loại citation bản gốc đã sửa/bãi bỏ & cảnh báo gọn theo citations hợp lệ', () => {
  it('D1: trích 123/2025 Đ4 K1 mà KHÔNG trích 67/2026 Đ32 K1 -> loại citation, cảnh báo trich_dan_ban_goc_da_bi_sua_doi; KHÔNG cảnh báo bãi bỏ Đ62 nền', async () => {
    const llm = new FakeLlmClient(() => ({
      insufficient: false,
      answer: 'Quản lý dự án đường sắt theo Luật Đường sắt và NĐ 123/2025.',
      citations: [
        { chunk: 1, khoan: '2', quote: 'Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.' },
        // Trích bản gốc 123#d4#k1 trong khi 67#d32#k1 nằm ở [#2] nhưng KHÔNG được trích!
        { chunk: 3, khoan: '1', quote: 'Việc khảo sát, lập, thẩm định, phê duyệt dự án thực hiện theo bản gốc năm 2025.' },
        { chunk: 4, khoan: '1', quote: 'Bộ trưởng Bộ Xây dựng quyết định kiện toàn các Ban Quản lý dự án chuyên ngành.' },
      ],
    }));

    const res = await chatLegal('Quy định về quản lý dự án đường sắt', {
      pool: new NoopDb(),
      embedder,
      llm,
      skipDbLog: true,
      debug: true,
      retrieveResultOverride: makeD1RetrieveOverride(),
    });

    // Citation vào 123#d4#k1 bị loại, còn 2 citation (95#d18 và 123#d57)
    expect(res.citations).toHaveLength(2);
    expect(res.citations.map((c) => `${c.so_hieu}#d${c.dieu}`)).toEqual(['95/2025/QH15#d18', '123/2025/NĐ-CP#d57']);
    expect(res.rejectedCitationsCount).toBe(1);
    expect(res.warnings).toContain('trich_dan_ban_goc_da_bi_sua_doi');
    expect(res.debug?.rejectedCitations?.[0]?.reason).toBe('trich_dan_ban_goc_da_bi_sua_doi');

    // Mục 2: Điều 62 (chunk #5) KHÔNG nằm trong citations -> KHÔNG được phát quy_dinh_da_bi_bai_bo:123/2025/NĐ-CP!
    expect(res.warnings).not.toContain('quy_dinh_da_bi_bai_bo:123/2025/NĐ-CP');
    // 16/2026 và 217/2026 không được trích -> KHÔNG phát phu_luc_chua_nap
    expect(res.warnings.some((w) => w.startsWith('phu_luc_chua_nap:'))).toBe(false);
    // Mục 3: 123/2025 Đ57 được trích -> phát cảnh báo văn bản gốc (NQ 172, 187, 188) chưa nạp
    expect(res.warnings).toContain('van_ban_goc_chua_nap:172/2024/QH15');
  });

  it('D1: khi trích CẢ 123/2025 Đ4 K1 VÀ 67/2026 Đ32 K1 trong cùng câu trả lời -> không loại', async () => {
    const llm = new FakeLlmClient(() => ({
      insufficient: false,
      answer: 'Khoản 1 Điều 4 NĐ 123/2025 đã được sửa bởi khoản 1 Điều 32 NĐ 67/2026.',
      citations: [
        { chunk: 3, khoan: '1', quote: 'Việc khảo sát, lập, thẩm định, phê duyệt dự án thực hiện theo bản gốc năm 2025.' },
        { chunk: 2, khoan: '1', quote: 'Việc khảo sát, lập, thẩm định theo bản sửa đổi năm 2026.' },
      ],
    }));

    const res = await chatLegal('Quy định về quản lý dự án đường sắt', {
      pool: new NoopDb(),
      embedder,
      llm,
      skipDbLog: true,
      retrieveResultOverride: makeD1RetrieveOverride(),
    });

    expect(res.citations).toHaveLength(2);
    expect(res.rejectedCitationsCount).toBe(0);
    expect(res.warnings).not.toContain('trich_dan_ban_goc_da_bi_sua_doi');
    expect(res.warnings).toContain('quy_dinh_da_bi_sua_doi:123/2025/NĐ-CP');
  });

  it('A8 & Cổng từ chối: A8 không còn nhắc phụ lục 16/2026 khi chỉ trích 95/2025; cổng từ chối gom phụ lục thành 1 dòng chung', async () => {
    // A8: ngữ cảnh có 95/2025#d37 và chunk nền 16/2026#d1, nhưng LLM chỉ trích 95/2025#d37
    const a8Override: RetrieveLegalResult = {
      chunks: [
        {
          chunk_id: 10,
          chunk_key: '95-2025-QH15#d37',
          so_hieu: '95/2025/QH15',
          ten_van_ban: 'Luật Đường sắt',
          ten_ngan: 'Luật Đường sắt',
          dieu_so: '37',
          heading_path: 'Luật Đường sắt 95/2025/QH15 – Điều 37',
          level: 'dieu',
          content: 'Điều 37. Yêu cầu về phát triển công nghiệp đường sắt\n1. Phù hợp với quy hoạch mạng lưới đường sắt.',
          flags: [],
          cau_truc: { '1': [] },
          token_count: 90,
          scores: { vector: 0.81, rrf: 0.03 },
          source: 'hybrid',
        },
        {
          chunk_id: 11,
          chunk_key: '16-2026-ND-CP#d1',
          so_hieu: '16/2026/NĐ-CP',
          ten_van_ban: 'Nghị định quy định chi tiết một số điều Luật Đường sắt',
          ten_ngan: 'Nghị định 16',
          dieu_so: '1',
          heading_path: 'NĐ 16/2026 – Điều 1',
          level: 'dieu',
          content: 'Điều 1. Phạm vi điều chỉnh của Nghị định 16/2026.',
          flags: [],
          cau_truc: {},
          token_count: 60,
          scores: { vector: 0.72, rrf: 0.02 },
          source: 'hybrid',
        },
      ],
      direct: { matched: false },
      signals: {
        maxCosine: 0.81,
        ftsHitTokens: 4,
        ftsTokensUsed: ['cong', 'nghiep', 'duong', 'sat'],
        status: 'ok',
        confidence: 'high',
      },
      availableDocs: SAMPLE_DOCS,
    };

    const llmA8 = new FakeLlmClient(() => ({
      insufficient: false,
      answer: 'Phát triển công nghiệp đường sắt phải phù hợp với quy hoạch mạng lưới đường sắt.',
      citations: [{ chunk: 1, khoan: '1', quote: 'Phù hợp với quy hoạch mạng lưới đường sắt.' }],
    }));

    const resA8 = await chatLegal('yêu cầu đối với phát triển công nghiệp đường sắt', {
      pool: new NoopDb(),
      embedder,
      llm: llmA8,
      skipDbLog: true,
      retrieveResultOverride: a8Override,
    });
    expect(resA8.warnings.some((w) => w.startsWith('phu_luc_chua_nap:'))).toBe(false);
    expect(resA8.answer).not.toContain('16/2026');
    expect(resA8.answer).not.toContain('Phụ lục');

    // Cổng từ chối (gate b): 1 dòng chung liệt kê cả 16/2026 và 217/2026
    const lowOverride: RetrieveLegalResult = {
      chunks: [],
      direct: { matched: false },
      signals: {
        maxCosine: 0.45,
        ftsHitTokens: 0,
        ftsTokensUsed: [],
        status: 'ok',
        confidence: 'low',
      },
      availableDocs: SAMPLE_DOCS,
    };
    const resRefuse = await chatLegal('thuế thu nhập cá nhân', {
      pool: new NoopDb(),
      embedder,
      llm: new FakeLlmClient(),
      skipDbLog: true,
      retrieveResultOverride: lowOverride,
    });
    const noteLines = resRefuse.answer.split('\n').filter((l) => l.startsWith('Lưu ý:'));
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]).toContain('16/2026/NĐ-CP: Phụ lục V, I–IV');
    expect(noteLines[0]).toContain('217/2026/NĐ-CP: Phụ lục I, II, III, IV');
  });
});

describe('L2.8 Mục 3 — Cảnh báo văn bản gốc chưa nạp (huong_dan)', () => {
  it('B14: trích 217/2026 (huong_dan 135/2025/QH15 chưa nạp) -> van_ban_goc_chua_nap + dòng Lưu ý; trích 16/2026 (huong_dan 95/2025 ĐÃ nạp) -> không cảnh báo', async () => {
    const b14Override: RetrieveLegalResult = {
      chunks: [
        {
          chunk_id: 20,
          chunk_key: '217-2026-ND-CP#d50',
          so_hieu: '217/2026/NĐ-CP',
          ten_van_ban: 'Nghị định quản lý hoạt động xây dựng',
          ten_ngan: 'Nghị định 217',
          dieu_so: '50',
          heading_path: 'NĐ 217/2026 – Điều 50',
          level: 'dieu',
          content: 'Điều 50. Điều kiện cấp giấy phép xây dựng mới\n1. Phù hợp với mục đích sử dụng đất.',
          flags: [],
          cau_truc: { '1': [] },
          token_count: 90,
          scores: { vector: 0.82, rrf: 0.03 },
          source: 'hybrid',
        },
      ],
      direct: { matched: false },
      signals: {
        maxCosine: 0.82,
        ftsHitTokens: 3,
        ftsTokensUsed: ['giay', 'phep', 'xay'],
        status: 'ok',
        confidence: 'high',
      },
      availableDocs: SAMPLE_DOCS,
    };

    const resB14 = await chatLegal('Điều kiện cấp giấy phép xây dựng là gì?', {
      pool: new NoopDb(),
      embedder,
      llm: new FakeLlmClient(() => ({
        insufficient: false,
        answer: 'Công trình phải phù hợp với mục đích sử dụng đất.',
        citations: [{ chunk: 1, khoan: '1', quote: 'Phù hợp với mục đích sử dụng đất.' }],
      })),
      skipDbLog: true,
      retrieveResultOverride: b14Override,
    });
    expect(resB14.warnings).toContain('van_ban_goc_chua_nap:135/2025/QH15');
    expect(resB14.warnings).toContain('phu_luc_chua_nap:217/2026/NĐ-CP:Phụ lục I, II, III, IV');
    expect(resB14.answer).toContain(
      'Lưu ý: văn bản này hướng dẫn Luật Xây dựng 135/2025/QH15 (chưa được nạp); câu trả lời có thể chưa đầy đủ.'
    );

    // 16/2026 hướng dẫn 95/2025/QH15 (ĐÃ nạp trong SAMPLE_DOCS) -> không phát van_ban_goc_chua_nap
    const nd16Override: RetrieveLegalResult = {
      ...b14Override,
      chunks: [
        {
          chunk_id: 21,
          chunk_key: '16-2026-ND-CP#d19#k7',
          so_hieu: '16/2026/NĐ-CP',
          ten_van_ban: 'Nghị định 16',
          ten_ngan: 'Nghị định 16',
          dieu_so: '19',
          khoan_so: '7',
          heading_path: 'NĐ 16/2026 – Điều 19 – Khoản 7',
          level: 'khoan',
          content: '7. Hành lang an toàn giao thông đường sắt giao nhau khác mức.',
          flags: [],
          cau_truc: { '7': [] },
          token_count: 60,
          scores: { vector: 0.85, rrf: 0.03 },
          source: 'direct',
        },
      ],
    };
    const res16 = await chatLegal('Điều 19 khoản 7 Nghị định 16/2026', {
      pool: new NoopDb(),
      embedder,
      llm: new FakeLlmClient(() => ({
        insufficient: false,
        answer: 'Hành lang an toàn giao thông đường sắt giao nhau khác mức.',
        citations: [{ chunk: 1, khoan: '7', quote: 'Hành lang an toàn giao thông đường sắt giao nhau khác mức.' }],
      })),
      skipDbLog: true,
      retrieveResultOverride: nd16Override,
    });
    expect(res16.warnings.some((w) => w.startsWith('van_ban_goc_chua_nap:'))).toBe(false);

    // Đọc documents.yaml thật -> kiểm tra huong_dan đã được khai báo cho 6 văn bản
    const yamlPath = path.resolve('tools', 'legalmd', 'metadata', 'documents.yaml');
    const parsedMeta = parseDocumentMetadataFieldsFromYaml(readFileSync(yamlPath, 'utf8'));
    expect(parsedMeta.get('217/2026/NĐ-CP')?.huong_dan).toEqual(['135/2025/QH15']);
    expect(parsedMeta.get('206/2026/NĐ-CP')?.huong_dan).toEqual(['135/2025/QH15']);
    expect(parsedMeta.get('16/2026/NĐ-CP')?.huong_dan).toEqual(['95/2025/QH15']);
  });
});

describe('L2.8 Mục 4 — Chế độ claims (LEGAL_CHAT_MODE=single|claims)', () => {
  it('mặc định giữ single; ở chế độ claims chỉ ghép claim còn >=1 citation hợp lệ (qua bước 4 + mục 1) và rơi về từ chối nếu 0 claim', async () => {
    expect(DEFAULT_LEGAL_CHAT_MODE).toBe('single');
    expect(resolveLegalChatMode({})).toBe('single');
    expect(resolveLegalChatMode({ LEGAL_CHAT_MODE: 'claims' })).toBe('claims');

    // 3 claims: claim 1 hợp lệ (95#d18), claim 2 quote bịa (rớt bước 4), claim 3 trích bản gốc 123#d4#k1 thiếu 67#d32#k1 (rớt mục 1)
    const llmMixed = new FakeLlmClient(() => ({
      insufficient: false,
      claims: [
        {
          statement: 'Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.',
          citations: [{ chunk: 1, khoan: '2', quote: 'Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.' }],
        },
        {
          statement: 'Nhận định bịa mức phạt 999 tỷ đồng.',
          citations: [{ chunk: 1, quote: 'mức phạt 999 tỷ đồng không tồn tại' }],
        },
        {
          statement: 'Theo bản gốc 2025 của Điều 4 khoản 1 Nghị định 123.',
          citations: [{ chunk: 3, khoan: '1', quote: 'Việc khảo sát, lập, thẩm định, phê duyệt dự án thực hiện theo bản gốc năm 2025.' }],
        },
      ],
    }));

    const resMixed = await chatLegal('Quy định về quản lý dự án đường sắt', {
      pool: new NoopDb(),
      embedder,
      llm: llmMixed,
      mode: 'claims',
      skipDbLog: true,
      debug: true,
      retrieveResultOverride: makeD1RetrieveOverride(),
    });

    expect(resMixed.mode).toBe('claims');
    expect(resMixed.answer).toContain('Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.');
    expect(resMixed.answer).not.toContain('999 tỷ');
    expect(resMixed.answer).not.toContain('bản gốc 2025');
    expect(resMixed.citations).toHaveLength(1);
    expect(resMixed.debug?.keptClaimsCount).toBe(1);
    expect(resMixed.debug?.droppedClaimsCount).toBe(2);
    expect(resMixed.warnings).toContain('trich_dan_ban_goc_da_bi_sua_doi');
    expect(resMixed.warnings).toContain('claim_bi_loai_khong_co_trich_dan');

    // Tất cả claims rớt -> rơi về nhánh từ chối
    const llmAllBad = new FakeLlmClient(() => ({
      insufficient: false,
      claims: [
        {
          statement: 'Nhận định không có căn cứ.',
          citations: [{ chunk: 1, quote: 'trích dẫn bịa hoàn toàn' }],
        },
      ],
    }));
    const resAllBad = await chatLegal('Quy định về quản lý dự án đường sắt', {
      pool: new NoopDb(),
      embedder,
      llm: llmAllBad,
      mode: 'claims',
      skipDbLog: true,
      retrieveResultOverride: makeD1RetrieveOverride(),
    });
    expect(resAllBad.citations).toEqual([]);
    expect(resAllBad.warnings).toContain('khong_con_trich_dan_hop_le');
    expect(resAllBad.answer).toContain('Tôi không tìm thấy quy định này trong các văn bản hiện có.');
  });
});

describe('L2.8 Mục 5 — Model dự phòng LEGAL_CHAT_MODEL_FALLBACK', () => {
  it('khi model chính trả 503 / 429 / timeout thì gọi ngay model phụ thay vì retry cùng model, ghi model & attempts vào log', async () => {
    expect(DEFAULT_LEGAL_CHAT_MODEL_FALLBACK).toBe('gemini-3.5-flash-lite');
    const envClient = createGeminiChatClientFromEnv({ GEMINI_API_KEY: 'test-key' });
    expect(envClient.model).toBe(DEFAULT_LEGAL_CHAT_MODEL);
    expect(envClient.fallbackModel).toBe('gemini-3.5-flash-lite');

    for (const failureKind of ['503', '429', 'timeout'] as const) {
      const calledUrls: string[] = [];
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (calledUrls.length === 1) {
          if (failureKind === 'timeout') {
            throw new Error('The operation was aborted due to timeout');
          }
          return new Response('overloaded', { status: Number(failureKind) });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        insufficient: false,
                        answer: 'Chính phủ thống nhất quản lý nhà nước.',
                        citations: [
                          { chunk: 1, khoan: '2', quote: 'Chính phủ thống nhất quản lý nhà nước về hoạt động đường sắt.' },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 25 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const client = new GeminiChatClient({
        apiKey: 'test-key',
        model: 'gemini-3.1-flash-lite',
        fallbackModel: 'gemini-3.5-flash-lite',
        maxRetries: 2,
        timeoutMs: 2000,
        fetchImpl: fakeFetch,
      });

      const logs: LegalChatLogEntry[] = [];
      const res = await chatLegal('Quản lý đường sắt', {
        pool: new NoopDb(),
        embedder,
        llm: client,
        skipDbLog: true,
        debug: true,
        onLog: (entry) => logs.push(entry),
        retrieveResultOverride: makeD1RetrieveOverride(),
      });

      // Lần 1 gọi model chính, lần 2 chuyển THẲNG sang model phụ (không retry model chính!)
      expect(calledUrls).toHaveLength(2);
      expect(calledUrls[0]).toContain('/models/gemini-3.1-flash-lite:generateContent');
      expect(calledUrls[1]).toContain('/models/gemini-3.5-flash-lite:generateContent');
      expect(res.model).toBe('gemini-3.5-flash-lite');
      expect(logs[0]?.model).toBe('gemini-3.5-flash-lite');
      expect(logs[0]?.llmAttempts).toHaveLength(2);
      expect(logs[0]?.llmAttempts[0]?.model).toBe('gemini-3.1-flash-lite');
      expect(logs[0]?.llmAttempts[1]?.model).toBe('gemini-3.5-flash-lite');
    }
  });
});

describe('L2.8 Mục 6 — Bộ eval v2 (45 câu nháp) & logic legal:eval chỉ tính điểm verified:true', () => {
  it('eval/legal-questions-v2.yaml có đúng 45 câu nháp đủ 9 nhóm A–I, tất cả verified:false và đầy đủ source_chunks', () => {
    const yamlText = readFileSync(path.resolve('eval', 'legal-questions-v2.yaml'), 'utf8');
    const items = parseEvalQuestionsYaml(yamlText);
    expect(items).toHaveLength(45);

    const countsByPrefix: Record<string, number> = {};
    for (const it of items) {
      expect(it.verified).toBe(false);
      expect(it.notes && it.notes.length > 5).toBe(true);
      const prefix = it.group.split('_')[0];
      countsByPrefix[prefix] = (countsByPrefix[prefix] ?? 0) + 1;
      if (it.expect === 'answered') {
        expect(it.source_chunks && it.source_chunks.length >= 1).toBe(true);
        expect(it.expected_citations && !Array.isArray(it.expected_citations) && it.expected_citations.primary.length >= 1).toBe(
          true
        );
      }
    }

    expect(countsByPrefix).toEqual({
      A: 6,
      B: 10,
      C: 6,
      D: 4,
      E: 5,
      F: 4,
      G: 4,
      H: 3,
      I: 3,
    });
  });

  it('summarizeEvalOutcomes chỉ tính điểm trên verified:true và báo riêng unverifiedCount', () => {
    const dummyRes = {
      answer: 'OK',
      citations: [{ so_hieu: '95/2025/QH15', ten_van_ban: 'Luật Đường sắt', dieu: '37', quote: 'Phù hợp' }],
      confidence: 'high' as const,
      status: 'ok' as const,
      warnings: [],
      usage: { inputTokens: 100, outputTokens: 20 },
      latencyMs: 50,
      gateBranch: 'd' as const,
      rejectedCitationsCount: 0,
    };

    const o1 = evaluateCase(
      {
        id: 'V1',
        group: 'B',
        question: 'Q1',
        expect: 'answered',
        expected_citations: { primary: [{ so_hieu: '95/2025/QH15', dieu: '37' }] },
        verified: true,
      },
      dummyRes
    );
    const o2 = evaluateCase(
      {
        id: 'V2',
        group: 'F',
        question: 'Điều 5',
        expect: 'can_lam_ro',
        verified: true,
      },
      { ...dummyRes, citations: [], status: 'can_lam_ro', gateBranch: 'clarify' }
    );
    const o3 = evaluateCase(
      {
        id: 'U1',
        group: 'B',
        question: 'Q draft',
        expect: 'refused', // cố tình fail để kiểm tra không ảnh hưởng điểm chính thức
        verified: false,
      },
      dummyRes
    );

    const summary = summarizeEvalOutcomes([o1, o2, o3], { mode: 'claims', skippedUnverifiedCount: 10 });
    expect(summary.mode).toBe('claims');
    expect(summary.total).toBe(2);
    expect(summary.passed).toBe(2);
    expect(summary.passRate).toBe(1);
    expect(summary.unverifiedCount).toBe(11);
    expect(summary.unverifiedRunCount).toBe(1);
    expect(summary.unverifiedPassedPreview).toBe(0);
    expect(summary.byGroup.B).toEqual({ total: 1, passed: 1, passRate: 1, unverified: 1 });
  });
});

describe('P0.2 — Ngữ nghĩa grader citation (primary=AND, acceptable=OR) & tương thích bộ cũ', () => {
  function makeMockChatResult(
    citations: Array<{ so_hieu: string; dieu: string; khoan?: string; diem?: string; quote?: string }>
  ) {
    return {
      answer: citations.length > 0 ? 'Câu trả lời mock' : 'Tôi không tìm thấy quy định này.',
      citations: citations.map((c) => ({
        so_hieu: c.so_hieu,
        ten_van_ban: c.so_hieu,
        dieu: c.dieu,
        ...(c.khoan ? { khoan: c.khoan } : {}),
        ...(c.diem ? { diem: c.diem } : {}),
        quote: c.quote ?? 'Trích dẫn mock',
      })),
      confidence: 'high' as const,
      status: 'ok' as const,
      warnings: [],
      usage: { inputTokens: 50, outputTokens: 15 },
      latencyMs: 10,
      gateBranch: 'd' as const,
      rejectedCitationsCount: 0,
    };
  }

  it('1) primary khớp -> passed=true, citationMatchTier=primary, không gắn reason', () => {
    const out = evaluateCase(
      {
        id: 'T01',
        group: 'A',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '95/2025/QH15', dieu: '19', khoan: '1', diem: 'b' }],
          acceptable: [{ so_hieu: '95/2025/QH15', dieu: '19' }],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '19', khoan: '1', diem: 'b' }])
    );
    expect(out.passed).toBe(true);
    expect(out.citationMatchTier).toBe('primary');
    expect(out.reason).toBeUndefined();
  });

  it('2) primary không khớp nhưng 1 acceptable thay thế khớp -> passed=true, citationMatchTier=acceptable', () => {
    const out = evaluateCase(
      {
        id: 'T02',
        group: 'B',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '95/2025/QH15', dieu: '46', khoan: '6' }],
          acceptable: [{ so_hieu: '95/2025/QH15', dieu: '56', khoan: '3' }],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '56', khoan: '3' }])
    );
    expect(out.passed).toBe(true);
    expect(out.citationMatchTier).toBe('acceptable');
    expect(out.reason).toBe('matched acceptable_citation');
  });

  it('3) nhiều phương án acceptable (2 và 3 phần tử) mà chỉ 1 phương án khớp -> passed=true (OR)', () => {
    const twoAlt = evaluateCase(
      {
        id: 'T03a',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '95/2025/QH15', dieu: '18' }],
          acceptable: [
            { so_hieu: '67/2026/NĐ-CP', dieu: '32', khoan: '1' },
            { so_hieu: '123/2025/NĐ-CP', dieu: '57' },
          ],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '67/2026/NĐ-CP', dieu: '32', khoan: '1' }])
    );
    expect(twoAlt.passed).toBe(true);
    expect(twoAlt.citationMatchTier).toBe('acceptable');

    const threeAlt = evaluateCase(
      {
        id: 'T03b',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '206/2026/NĐ-CP', dieu: '36' }],
          acceptable: [
            { so_hieu: '95/2025/QH15', dieu: '59' },
            { so_hieu: '67/2026/NĐ-CP', dieu: '33' },
            { so_hieu: '217/2026/NĐ-CP', dieu: '75' },
          ],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '217/2026/NĐ-CP', dieu: '75' }])
    );
    expect(threeAlt.passed).toBe(true);
    expect(threeAlt.citationMatchTier).toBe('acceptable');
  });

  it('4) tập citation bắt buộc nhiều phần tử khớp ĐỦ tất cả -> passed=true (AND cho cả tiered primary & flat v1)', () => {
    const tieredFull = evaluateCase(
      {
        id: 'T04a',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [
            { so_hieu: '135/2025/QH15', dieu: '17' },
            { so_hieu: '217/2026/NĐ-CP', dieu: '56' },
          ],
        },
        verified: false,
      },
      makeMockChatResult([
        { so_hieu: '135/2025/QH15', dieu: '17' },
        { so_hieu: '217/2026/NĐ-CP', dieu: '56', khoan: '1' },
      ])
    );
    expect(tieredFull.passed).toBe(true);
    expect(tieredFull.citationMatchTier).toBe('primary');

    const flatFull = evaluateCase(
      {
        id: 'T04b',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: [
          { so_hieu: '135/2025/QH15', dieu: '17' },
          { so_hieu: '217/2026/NĐ-CP', dieu: '56' },
        ],
        verified: false,
      },
      makeMockChatResult([
        { so_hieu: '135/2025/QH15', dieu: '17' },
        { so_hieu: '217/2026/NĐ-CP', dieu: '56' },
      ])
    );
    expect(flatFull.passed).toBe(true);
    expect(flatFull.citationMatchTier).toBe('primary');
  });

  it('5) tập citation bắt buộc nhiều phần tử chỉ khớp MỘT PHẦN -> PHẢI FAIL', () => {
    const tieredPartial = evaluateCase(
      {
        id: 'T05a',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [
            { so_hieu: '135/2025/QH15', dieu: '17' },
            { so_hieu: '217/2026/NĐ-CP', dieu: '56' },
          ],
          acceptable: [],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '135/2025/QH15', dieu: '17' }])
    );
    expect(tieredPartial.passed).toBe(false);
    expect(tieredPartial.citationMatchTier).toBe('none');

    const flatPartial = evaluateCase(
      {
        id: 'T05b',
        group: 'C',
        question: 'Q',
        expect: 'answered',
        expected_citations: [
          { so_hieu: '135/2025/QH15', dieu: '17' },
          { so_hieu: '217/2026/NĐ-CP', dieu: '56' },
        ],
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '217/2026/NĐ-CP', dieu: '56' }])
    );
    expect(flatPartial.passed).toBe(false);
    expect(flatPartial.citationMatchTier).toBe('none');
  });

  it('6) acceptable rỗng ([]) và helper rỗng không gây false pass', () => {
    const emptyAccFail = evaluateCase(
      {
        id: 'T06',
        group: 'A',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '95/2025/QH15', dieu: '19' }],
          acceptable: [],
        },
        verified: false,
      },
      makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '37' }])
    );
    expect(emptyAccFail.passed).toBe(false);
    expect(emptyAccFail.citationMatchTier).toBe('none');

    const sampleRes = makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '19' }]);
    expect(matchesAllCitations([], sampleRes.citations)).toBe(false);
    expect(matchesAnyCitation([], sampleRes.citations)).toBe(false);
    expect(matchesSingleCitation({ so_hieu: '95/2025/QH15', dieu: '19' }, sampleRes.citations)).toBe(true);
  });

  it('7) không có citation hợp lệ (mảng rỗng hoặc citation sai) -> fail rõ ràng', () => {
    const noCit = evaluateCase(
      {
        id: 'T07a',
        group: 'A',
        question: 'Q',
        expect: 'answered',
        expected_citations: { primary: [{ so_hieu: '95/2025/QH15', dieu: '19' }] },
        verified: false,
      },
      makeMockChatResult([])
    );
    expect(noCit.actual).toBe('refused');
    expect(noCit.passed).toBe(false);
    expect(noCit.reason).toBe('expect=answered, actual=refused');

    const wrongCit = evaluateCase(
      {
        id: 'T07b',
        group: 'A',
        question: 'Q',
        expect: 'answered',
        expected_citations: {
          primary: [{ so_hieu: '95/2025/QH15', dieu: '19', khoan: '1' }],
          acceptable: [{ so_hieu: '95/2025/QH15', dieu: '18' }],
        },
        verified: false,
      },
      makeMockChatResult([
        { so_hieu: '95/2025/QH15', dieu: '19', khoan: '2' },
        { so_hieu: '16/2026/NĐ-CP', dieu: '18' },
      ])
    );
    expect(wrongCit.actual).toBe('answered');
    expect(wrongCit.passed).toBe(false);
    expect(wrongCit.citationMatchTier).toBe('none');
  });

  it('8) hồi quy bộ v1 (legal-questions.yaml) & v2 (legal-questions-v2.yaml) giữ nguyên ngữ nghĩa cũ và mở khóa OR cho C01/C02', () => {
    const v1Items = parseEvalQuestionsYaml(readFileSync(path.resolve('eval', 'legal-questions.yaml'), 'utf8'));
    const q01 = v1Items.find((x) => x.id === 'Q01')!;
    const q04 = v1Items.find((x) => x.id === 'Q04')!;
    const q07 = v1Items.find((x) => x.id === 'Q07')!;

    expect(evaluateCase(q01, makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '19' }])).citationMatchTier).toBe(
      'primary'
    );
    expect(
      evaluateCase(q04, makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '19', khoan: '2' }])).citationMatchTier
    ).toBe('acceptable');
    expect(
      evaluateCase(q07, makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '56', khoan: '3' }])).citationMatchTier
    ).toBe('acceptable');

    const v2Items = parseEvalQuestionsYaml(readFileSync(path.resolve('eval', 'legal-questions-v2.yaml'), 'utf8'));
    const a01 = v2Items.find((x) => x.id === 'A01')!;
    const g04 = v2Items.find((x) => x.id === 'G04')!;
    const c01 = v2Items.find((x) => x.id === 'C01')!;
    const c02 = v2Items.find((x) => x.id === 'C02')!;

    expect(evaluateCase(a01, makeMockChatResult([{ so_hieu: '95/2025/QH15', dieu: '19' }])).citationMatchTier).toBe(
      'acceptable'
    );
    expect(evaluateCase(g04, makeMockChatResult([{ so_hieu: '67/2026/NĐ-CP', dieu: '33', khoan: '1' }])).citationMatchTier).toBe(
      'primary'
    );
    // C01 & C02 (với schema hiện tại): khớp 1 phần tử trong acceptable nay đạt acceptable thay vì đòi đủ 2-3 phần tử cùng lúc
    expect(evaluateCase(c01, makeMockChatResult([{ so_hieu: '67/2026/NĐ-CP', dieu: '32', khoan: '1' }])).citationMatchTier).toBe(
      'acceptable'
    );
    expect(evaluateCase(c02, makeMockChatResult([{ so_hieu: '217/2026/NĐ-CP', dieu: '75' }])).citationMatchTier).toBe(
      'acceptable'
    );
  });
});
