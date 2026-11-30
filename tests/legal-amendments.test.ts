import { describe, expect, it } from 'vitest';
import {
  parseAmendmentsFromChunks,
  parseTargetsFromDirective,
  type AmendmentChunkInput,
  type AmendmentDocInput,
  type StoredAmendmentRow,
} from '../src/legal/amendments.js';
import {
  buildClarificationAnswer,
  buildLegalContextPrompt,
  chatLegal,
  collectUnloadedAppendixNotes,
  FakeLlmClient,
  loadLegalSystemPrompt,
} from '../src/legal/chat.js';
import {
  DEFAULT_LEGAL_EMBED_DIM,
  DeterministicFakeEmbedder,
  type Queryable,
} from '../src/legal/embeddings.js';
import {
  DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS,
  DEFAULT_LEGAL_CONTEXT_MAX_TOKENS,
  DEFAULT_LEGAL_HIGH_COSINE,
  DEFAULT_LEGAL_MIN_COSINE,
  retrieveLegal,
  type RetrievedLegalChunk,
} from '../src/legal/retrieve.js';

describe('L2.7 Mục 1b — Parser chỉ mục sửa đổi / bãi bỏ (legal_amendments)', () => {
  const DOCS: AmendmentDocInput[] = [
    {
      so_hieu: '123/2025/NĐ-CP',
      sua_doi_van_ban: [],
      ngay_ban_hanh: '2025-06-11',
      ngay_hieu_luc: '2025-06-11',
    },
    {
      so_hieu: '67/2026/NĐ-CP',
      sua_doi_van_ban: ['175/2024/NĐ-CP', '06/2021/NĐ-CP', '123/2025/NĐ-CP'],
      ngay_ban_hanh: '2026-03-04',
      ngay_hieu_luc: '2026-03-04',
    },
    {
      so_hieu: '217/2026/NĐ-CP',
      sua_doi_van_ban: ['105/2025/NĐ-CP', '175/2024/NĐ-CP', '67/2026/NĐ-CP', '140/2025/NĐ-CP'],
      ngay_ban_hanh: '2026-06-19',
      ngay_hieu_luc: '2026-07-01',
    },
  ];

  const CHUNKS: AmendmentChunkInput[] = [
    // Ca 1: 123/2025 Đ4 K1 <- 67/2026 Đ32 K1 (sửa)
    {
      chunk_key: '67-2026-ND-CP#d32#k1',
      so_hieu: '67/2026/NĐ-CP',
      dieu_so: '32',
      dieu_ten: 'Sửa đổi, bổ sung một số điều của Nghị định số 123/2025/NĐ-CP ngày 11 tháng 6 năm 2025',
      khoan_so: '1',
      level: 'khoan',
      content:
        '1. Sửa đổi, bổ sung khoản 1 Điều 4 như sau:\n\n> “1. Việc khảo sát, lập, thẩm định theo Điều 16 Nghị định này.”.',
    },
    // Ca 2 & 3: 123/2025 Đ8 K2 & Đ36 K2 <- 67/2026 Đ32 K2 (sửa)
    {
      chunk_key: '67-2026-ND-CP#d32#k2',
      so_hieu: '67/2026/NĐ-CP',
      dieu_so: '32',
      dieu_ten: 'Sửa đổi, bổ sung một số điều của Nghị định số 123/2025/NĐ-CP ngày 11 tháng 6 năm 2025',
      khoan_so: '2',
      level: 'khoan',
      content:
        '2. Sửa đổi, bổ sung khoản 2 Điều 8 và khoản 2 Điều 36 như sau:\n\n> “2. Nhà thầu khảo sát chịu trách nhiệm toàn diện trước pháp luật.”.',
    },
    // Ca 4 & 5: 67/2026 Đ30 & Đ33 K2 <- 217/2026 Đ75 K3 điểm a (bãi bỏ); b) là 140/2025 chưa nạp phải bị lọc bỏ!
    {
      chunk_key: '217-2026-ND-CP#d75',
      so_hieu: '217/2026/NĐ-CP',
      dieu_so: '75',
      dieu_ten: 'Hiệu lực thi hành',
      khoan_so: null,
      level: 'dieu',
      content:
        'Điều 75. Hiệu lực thi hành\n\n' +
        '1. Nghị định này có hiệu lực thi hành kể từ ngày 01 tháng 7 năm 2026.\n\n' +
        '3. Bãi bỏ một số điều, khoản của các Nghị định sau đây:\n\n' +
        'a) Điều 30, khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP ngày 04 tháng 3 năm 2026 của Chính phủ;\n\n' +
        'b) Điều 4, 5, 6 và 7, khoản 3 Điều 29 Nghị định số 140/2025/NĐ-CP ngày 12 tháng 6 năm 2025;',
    },
    // Ca không phân tích được đích cấp Điều -> ghi confidence='doc_level', KHÔNG đoán
    {
      chunk_key: '67-2026-ND-CP#d32#k99',
      so_hieu: '67/2026/NĐ-CP',
      dieu_so: '32',
      dieu_ten: 'Sửa đổi, bổ sung một số điều của Nghị định số 123/2025/NĐ-CP ngày 11 tháng 6 năm 2025',
      khoan_so: '99',
      level: 'khoan',
      content: '99. Bãi bỏ Phụ lục IX và toàn bộ Chương II về trình tự đặc thù.',
    },
    // Văn bản đích CHƯA nạp (175/2024/NĐ-CP) -> KHÔNG đưa vào chỉ mục
    {
      chunk_key: '67-2026-ND-CP#d30',
      so_hieu: '67/2026/NĐ-CP',
      dieu_so: '30',
      dieu_ten: 'Sửa đổi, bổ sung, bãi bỏ một số Điều của Nghị định số 175/2024/NĐ-CP',
      khoan_so: null,
      level: 'dieu',
      content: '1. Sửa đổi, bổ sung khoản 2 Điều 3 như sau:\n\n> “2. Công trình ảnh hưởng lớn...”',
    },
  ];

  it('trích chính xác 5 ca thực tế + ca không phân tích được (doc_level) và bỏ qua văn bản chưa nạp / blockquote', () => {
    const res = parseAmendmentsFromChunks(DOCS, CHUNKS);

    // 5 bản ghi parsed: Đ4 K1, Đ8 K2, Đ36 K2 của 123/2025; Đ30, Đ33 K2 của 67/2026
    expect(res.parsedCount).toBe(5);
    expect(res.docLevelCount).toBe(1);

    const findRec = (targetSh: string, dieu: string | null, khoan?: string | null) =>
      res.amendments.find(
        (a) =>
          a.target_so_hieu === targetSh &&
          a.target_dieu === dieu &&
          (khoan === undefined ? true : a.target_khoan === khoan)
      );

    // 1) 123/2025 Đ8 K2 <- 67/2026 Đ32 K2 (sửa)
    const r8 = findRec('123/2025/NĐ-CP', '8', '2');
    expect(r8).toMatchObject({
      source_chunk_key: '67-2026-ND-CP#d32#k2',
      source_so_hieu: '67/2026/NĐ-CP',
      action: 'sua_doi',
      confidence: 'parsed',
      effective_date: '2026-03-04',
    });

    // 2) 123/2025 Đ36 K2 <- 67/2026 Đ32 K2 (sửa)
    expect(findRec('123/2025/NĐ-CP', '36', '2')?.source_chunk_key).toBe('67-2026-ND-CP#d32#k2');

    // 3) 123/2025 Đ4 K1 <- 67/2026 Đ32 K1 (sửa) — và KHÔNG nhầm "Điều 16" trong blockquote!
    expect(findRec('123/2025/NĐ-CP', '4', '1')?.source_chunk_key).toBe('67-2026-ND-CP#d32#k1');
    expect(findRec('123/2025/NĐ-CP', '16')).toBeUndefined();

    // 4) 67/2026 Đ30 <- 217/2026 Đ75 (bãi bỏ)
    expect(findRec('67/2026/NĐ-CP', '30', null)).toMatchObject({
      source_chunk_key: '217-2026-ND-CP#d75',
      action: 'bai_bo',
      confidence: 'parsed',
      effective_date: '2026-07-01',
    });

    // 5) 67/2026 Đ33 K2 <- 217/2026 Đ75 (bãi bỏ)
    expect(findRec('67/2026/NĐ-CP', '33', '2')).toMatchObject({
      source_chunk_key: '217-2026-ND-CP#d75',
      action: 'bai_bo',
      confidence: 'parsed',
    });

    // 6) Ca không phân tích được cấp Điều -> doc_level, target_dieu=null
    expect(res.docLevelItems).toHaveLength(1);
    expect(res.docLevelItems[0]).toMatchObject({
      source_chunk_key: '67-2026-ND-CP#d32#k99',
      target_so_hieu: '123/2025/NĐ-CP',
      target_dieu: null,
      action: 'bai_bo',
      confidence: 'doc_level',
    });

    // Văn bản chưa nạp (175/2024, 140/2025) bị loại hoàn toàn
    expect(res.amendments.some((a) => a.target_so_hieu === '175/2024/NĐ-CP')).toBe(false);
    expect(res.amendments.some((a) => a.target_so_hieu === '140/2025/NĐ-CP')).toBe(false);
  });

  it('parseTargetsFromDirective xử lý cụm phức hợp Thay thế cụm từ và nhiều điểm/khoản', () => {
    const targets = parseTargetsFromDirective(
      '12. Thay thế cụm từ “Hội đồng thẩm định nhà nước” bằng cụm từ “Hội đồng thẩm định” tại điểm a khoản 3 Điều 1; khoản 1, 2 Điều 15; khoản 3 và khoản 5 Điều 25.'
    );
    expect(targets).toEqual([
      { dieu: '1', khoan: '3', diem: 'a' },
      { dieu: '15', khoan: '1', diem: null },
      { dieu: '15', khoan: '2', diem: null },
      { dieu: '25', khoan: '3', diem: null },
      { dieu: '25', khoan: '5', diem: null },
    ]);
  });

  it('135/2025/QH15 Điều 93 & 94: chỉ trích đúng bãi bỏ khoản 1 Điều 56 của 95/2025/QH15, bỏ qua văn bản chưa nạp và không bắt nhầm Điều 94 khoản 3', () => {
    const docsWith135: AmendmentDocInput[] = [
      {
        so_hieu: '95/2025/QH15',
        sua_doi_van_ban: [],
        ngay_ban_hanh: '2025-06-27',
        ngay_hieu_luc: '2026-01-01',
      },
      {
        so_hieu: '135/2025/QH15',
        sua_doi_van_ban: ['50/2014/QH13', '58/2024/QH15', '55/2024/QH15', '61/2024/QH15', '95/2025/QH15'],
        ngay_ban_hanh: '2025-12-10',
        ngay_hieu_luc: '2026-07-01',
      },
    ];
    const chunks135: AmendmentChunkInput[] = [
      {
        chunk_key: '135-2025-QH15#d93',
        so_hieu: '135/2025/QH15',
        dieu_so: '93',
        dieu_ten: 'Sửa đổi, bổ sung, bãi bỏ một số điều, khoản, điểm của các luật có liên quan đến hoạt động xây dựng',
        khoan_so: null,
        level: 'dieu',
        content: [
          '### Điều 93. Sửa đổi, bổ sung, bãi bỏ một số điều, khoản, điểm của các luật có liên quan đến hoạt động xây dựng [135/2025/QH15]',
          'Ngữ cảnh: Luật Xây dựng 135/2025/QH15 – Chương VIII – Điều 93',
          '1. Sửa đổi, bổ sung, bãi bỏ một số điều, khoản của Luật Đầu tư công số 58/2024/QH15 đã được sửa đổi, bổ sung một số điều theo Luật số 90/2025/QH15 như sau:',
          'a) Sửa đổi, bổ sung khoản 1 Điều 34 như sau:',
          '> “1. Báo cáo nghiên cứu tiền khả thi...”',
          'c) Bãi bỏ điểm d khoản 2 Điều 38.',
          '2. Sửa đổi, bổ sung một số điểm của khoản 1 Điều 17 của Luật Phòng cháy, chữa cháy và cứu nạn, cứu hộ số 55/2024/QH15 đã được sửa đổi, bổ sung một số điều theo Luật số 118/2025/QH15 như sau:',
          'b) Thay thế cụm từ “thiết kế xây dựng triển khai sau thiết kế cơ sở” bằng cụm từ “thiết kế xây dựng triển khai sau khi dự án được phê duyệt” tại điểm d và điểm đ.',
          '3. Bãi bỏ khoản 1 Điều 79 của Luật Điện lực số 61/2024/QH15 đã được sửa đổi, bổ sung một số điều theo Luật số 116/2025/QH15.',
          '4. Bãi bỏ khoản 1 Điều 56 của Luật Đường sắt số 95/2025/QH15 đã được sửa đổi, bổ sung một số điều theo Luật số 112/2025/QH15.',
        ].join('\n'),
      },
      {
        chunk_key: '135-2025-QH15#d94',
        so_hieu: '135/2025/QH15',
        dieu_so: '94',
        dieu_ten: 'Hiệu lực thi hành',
        khoan_so: null,
        level: 'dieu',
        content: [
          '### Điều 94. Hiệu lực thi hành [135/2025/QH15]',
          'Ngữ cảnh: Luật Xây dựng 135/2025/QH15 – Chương VIII – Điều 94',
          '1. Luật này có hiệu lực thi hành từ ngày 01 tháng 7 năm 2026, trừ trường hợp quy định tại khoản 2 Điều này.',
          '2. Khoản 2, khoản 3 Điều 43, Điều 71 và các khoản 3, 4, 5 Điều 95 của Luật này có hiệu lực thi hành từ ngày 01 tháng 01 năm 2026.',
          '3. Luật Xây dựng số 50/2014/QH13 đã được sửa đổi, bổ sung một số điều theo Luật số 03/2016/QH14, Luật số 35/2018/QH14, Luật số 40/2019/QH14, Luật số 62/2020/QH14, Luật số 45/2024/QH15, Luật số 47/2024/QH15, Luật số 55/2024/QH15, Luật số 61/2024/QH15, Luật số 84/2025/QH15, Luật số 93/2025/QH15 và Luật số 95/2025/QH15 (sau đây gọi là Luật Xây dựng số 50/2014/QH13) hết hiệu lực kể từ ngày Luật này có hiệu lực thi hành.',
        ].join('\n'),
      },
    ];

    const res = parseAmendmentsFromChunks(docsWith135, chunks135);
    expect(res.parsedCount).toBe(1);
    expect(res.docLevelCount).toBe(0);
    expect(res.amendments).toEqual([
      expect.objectContaining({
        source_chunk_key: '135-2025-QH15#d93',
        source_so_hieu: '135/2025/QH15',
        target_so_hieu: '95/2025/QH15',
        target_dieu: '56',
        target_khoan: '1',
        target_diem: null,
        action: 'bai_bo',
        confidence: 'parsed',
        effective_date: '2026-07-01',
      }),
    ]);
  });
});

// --- Mock DB hỗ trợ legal_documents, legal_chunks, và legal_amendments ---

interface MockDoc {
  id: number;
  so_hieu: string;
  ten_ngan: string | null;
  ten_van_ban: string;
  bi_danh: string[];
  dev_only: boolean;
  ngay_ban_hanh: string;
  phu_luc_khong_nap: string[];
}

interface MockChunk {
  chunk_id: number;
  chunk_key: string;
  document_id: number;
  so_hieu: string;
  ten_van_ban: string;
  ten_ngan: string | null;
  heading_path: string;
  level: 'dieu' | 'khoan' | 'diem' | 'phu_luc' | 'can_cu';
  dieu_so: string | null;
  dieu_ten: string | null;
  khoan_so: string | null;
  diem: string | null;
  content: string;
  embed_text: string;
  token_count: number;
  flags: string[];
  cau_truc: Record<string, string[]>;
  position: number;
  vectorScore: number;
  ftsScore: number;
}

class MockL27Db implements Queryable {
  constructor(
    private readonly docs: MockDoc[],
    private readonly chunks: MockChunk[],
    private readonly amendments: StoredAmendmentRow[] = []
  ) {}

  async query<R = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<{ rows: R[]; rowCount: number | null }> {
    const q = sql.trim();

    if (/FROM legal_documents d/i.test(q) && !/JOIN/i.test(q)) {
      return { rows: this.docs as unknown as R[], rowCount: this.docs.length };
    }

    if (/FROM legal_amendments a/i.test(q)) {
      const targetList = (params[0] as string[]) ?? [];
      const rows = this.amendments.filter((a) => targetList.includes(a.target_so_hieu));
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    if (/AND c\.chunk_key = ANY\(\$1::text\[\]\)/i.test(q)) {
      const keys = (params[0] as string[]) ?? [];
      const rows = this.chunks.filter((c) => keys.includes(c.chunk_key));
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    if (/AND lower\(c\.dieu_so\) = \$2/i.test(q)) {
      const docId = Number(params[0]);
      const dieu = String(params[1]).toLowerCase();
      const rows = this.chunks
        .filter((c) => c.document_id === docId && c.dieu_so?.toLowerCase() === dieu)
        .sort((a, b) => a.position - b.position);
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    if (/AND lower\(c\.dieu_so\) = \$1/i.test(q)) {
      const dieu = String(params[0]).toLowerCase();
      const rows = this.chunks
        .filter((c) => c.dieu_so?.toLowerCase() === dieu)
        .sort((a, b) => a.document_id - b.document_id || a.position - b.position);
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    if (/embedding <=>/i.test(q)) {
      const rows = [...this.chunks]
        .sort((a, b) => b.vectorScore - a.vectorScore)
        .map((c) => ({ ...c, score: c.vectorScore }));
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    if (/ts_rank_cd/i.test(q)) {
      const rows = [...this.chunks]
        .filter((c) => c.ftsScore > 0)
        .sort((a, b) => b.ftsScore - a.ftsScore)
        .map((c) => ({ ...c, score: c.ftsScore }));
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  }
}

const MULTI_DOCS: MockDoc[] = [
  {
    id: 1,
    so_hieu: '123/2025/NĐ-CP',
    ten_ngan: 'Nghị định FEED đường sắt 123',
    ten_van_ban: 'Nghị định 123/2025/NĐ-CP về thiết kế FEED',
    bi_danh: ['Nghị định 123', 'NĐ 123/2025'],
    dev_only: false,
    ngay_ban_hanh: '2025-06-11',
    phu_luc_khong_nap: [],
  },
  {
    id: 2,
    so_hieu: '67/2026/NĐ-CP',
    ten_ngan: 'Nghị định FEED 67',
    ten_van_ban: 'Nghị định 67/2026/NĐ-CP về thiết kế FEED đường sắt',
    bi_danh: ['Nghị định 67', 'NĐ 67/2026'],
    dev_only: false,
    ngay_ban_hanh: '2026-03-04',
    phu_luc_khong_nap: [],
  },
  {
    id: 3,
    so_hieu: '217/2026/NĐ-CP',
    ten_ngan: 'Nghị định quản lý hoạt động xây dựng',
    ten_van_ban: 'Nghị định 217/2026/NĐ-CP về quản lý hoạt động xây dựng',
    bi_danh: ['Nghị định 217', 'NĐ 217/2026'],
    dev_only: false,
    ngay_ban_hanh: '2026-06-19',
    phu_luc_khong_nap: [
      'Phụ lục I (65.734 ký tự, biểu mẫu)',
      'Phụ lục II (29.038 ký tự, biểu mẫu)',
      'Phụ lục III (6.680 ký tự, danh mục)',
      'Phụ lục IV (5.064 ký tự, danh mục/bảng)',
    ],
  },
];

describe('L2.7 Mục 1c, 1d, 2, 3, 4, 5, 6 — retrieveLegal & chatLegal', () => {
  const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

  it('mặc định trần ngữ cảnh (8 chunk / 6000 token) và LEGAL_MIN_COSINE=0.65 / HIGH=0.70', () => {
    expect(DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS).toBe(8);
    expect(DEFAULT_LEGAL_CONTEXT_MAX_TOKENS).toBe(6000);
    expect(DEFAULT_LEGAL_MIN_COSINE).toBe(0.65);
    expect(DEFAULT_LEGAL_HIGH_COSINE).toBe(0.7);
  });

  it('Mục 2: nhiều văn bản cùng có Điều 5 / Khoản 2 Điều 3 -> status=can_lam_ro, KHÔNG gọi LLM, tối đa 1 suất/VB, ổn định; có tên VB hoặc Điều 999 không bị ảnh hưởng', async () => {
    const chunks: MockChunk[] = [
      // 217/2026 Điều 5 (nguyên Điều)
      {
        chunk_id: 10,
        chunk_key: '217-2026-ND-CP#d5',
        document_id: 3,
        so_hieu: '217/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[2].ten_van_ban,
        ten_ngan: MULTI_DOCS[2].ten_ngan,
        heading_path: 'NĐ 217/2026/NĐ-CP – Điều 5',
        level: 'dieu',
        dieu_so: '5',
        dieu_ten: 'Phân loại dự án đầu tư xây dựng',
        khoan_so: null,
        diem: null,
        content: 'Điều 5. Phân loại dự án đầu tư xây dựng\n\n1. Dự án được phân loại theo quy mô.',
        embed_text: 'Điều 5. Phân loại dự án',
        token_count: 150,
        flags: [],
        cau_truc: { '1': [] },
        position: 5,
        vectorScore: 0.72,
        ftsScore: 0.5,
      },
      // 67/2026 Điều 5 đã tách 2 Khoản -> KHÔNG được chiếm 2 suất!
      {
        chunk_id: 11,
        chunk_key: '67-2026-ND-CP#d5#k1',
        document_id: 2,
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[1].ten_van_ban,
        ten_ngan: MULTI_DOCS[1].ten_ngan,
        heading_path: 'NĐ 67/2026/NĐ-CP – Điều 5 – Khoản 1',
        level: 'khoan',
        dieu_so: '5',
        dieu_ten: 'Nhiệm vụ khảo sát',
        khoan_so: '1',
        diem: null,
        content: '1. Nhiệm vụ khảo sát lập thiết kế FEED.',
        embed_text: 'Nhiệm vụ khảo sát 1',
        token_count: 100,
        flags: [],
        cau_truc: { '1': [] },
        position: 5,
        vectorScore: 0.7,
        ftsScore: 0.4,
      },
      {
        chunk_id: 12,
        chunk_key: '67-2026-ND-CP#d5#k2',
        document_id: 2,
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[1].ten_van_ban,
        ten_ngan: MULTI_DOCS[1].ten_ngan,
        heading_path: 'NĐ 67/2026/NĐ-CP – Điều 5 – Khoản 2',
        level: 'khoan',
        dieu_so: '5',
        dieu_ten: 'Nhiệm vụ khảo sát',
        khoan_so: '2',
        diem: null,
        content: '2. Nhiệm vụ khảo sát phải đáp ứng mức độ chi tiết.',
        embed_text: 'Nhiệm vụ khảo sát 2',
        token_count: 100,
        flags: [],
        cau_truc: { '2': [] },
        position: 6,
        vectorScore: 0.69,
        ftsScore: 0.3,
      },
      // 123/2025 Điều 5
      {
        chunk_id: 13,
        chunk_key: '123-2025-ND-CP#d5',
        document_id: 1,
        so_hieu: '123/2025/NĐ-CP',
        ten_van_ban: MULTI_DOCS[0].ten_van_ban,
        ten_ngan: MULTI_DOCS[0].ten_ngan,
        heading_path: 'NĐ 123/2025/NĐ-CP – Điều 5',
        level: 'dieu',
        dieu_so: '5',
        dieu_ten: 'Thiết kế FEED đường sắt đặc thù',
        khoan_so: null,
        diem: null,
        content: 'Điều 5. Thiết kế FEED\n\n1. Yêu cầu chung.',
        embed_text: 'Điều 5. Thiết kế FEED',
        token_count: 120,
        flags: [],
        cau_truc: { '1': [] },
        position: 5,
        vectorScore: 0.71,
        ftsScore: 0.4,
      },
      // Điều 3 có Khoản 2 ở cả 67/2026 và 123/2025
      {
        chunk_id: 14,
        chunk_key: '67-2026-ND-CP#d3',
        document_id: 2,
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[1].ten_van_ban,
        ten_ngan: MULTI_DOCS[1].ten_ngan,
        heading_path: 'NĐ 67/2026/NĐ-CP – Điều 3',
        level: 'dieu',
        dieu_so: '3',
        dieu_ten: 'Giải thích từ ngữ',
        khoan_so: null,
        diem: null,
        content: 'Điều 3. Giải thích từ ngữ\n\n1. Thiết kế FEED.\n\n2. Báo cáo giữa kỳ là báo cáo thực hiện trong quá trình lập BCNCKT.',
        embed_text: 'Điều 3. Giải thích từ ngữ 67',
        token_count: 140,
        flags: [],
        cau_truc: { '1': [], '2': [] },
        position: 3,
        vectorScore: 0.75,
        ftsScore: 0.5,
      },
      {
        chunk_id: 15,
        chunk_key: '123-2025-ND-CP#d3',
        document_id: 1,
        so_hieu: '123/2025/NĐ-CP',
        ten_van_ban: MULTI_DOCS[0].ten_van_ban,
        ten_ngan: MULTI_DOCS[0].ten_ngan,
        heading_path: 'NĐ 123/2025/NĐ-CP – Điều 3',
        level: 'dieu',
        dieu_so: '3',
        dieu_ten: 'Giải thích từ ngữ',
        khoan_so: null,
        diem: null,
        content: 'Điều 3. Giải thích từ ngữ\n\n1. Dự án đường sắt.\n\n2. Thiết kế kỹ thuật tổng thể.',
        embed_text: 'Điều 3. Giải thích từ ngữ 123',
        token_count: 140,
        flags: [],
        cau_truc: { '1': [], '2': [] },
        position: 3,
        vectorScore: 0.74,
        ftsScore: 0.5,
      },
    ];

    const db = new MockL27Db(MULTI_DOCS, chunks);
    const llm = new FakeLlmClient();

    // 1) "Điều 5" -> can_lam_ro, mỗi VB đúng 1 chunk đại diện, thứ tự so_hieu ổn định (67, 123, 217), KHÔNG gọi LLM
    const resD5 = await chatLegal('Điều 5', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      debug: true,
      retrieveOpts: { dfStatsOverride: { totalChunks: 10, docFreq: new Map() } },
    });
    expect(resD5.status).toBe('can_lam_ro');
    expect(resD5.gateBranch).toBe('clarify');
    expect(llm.calls).toBe(0);
    expect(resD5.clarificationDocs?.map((d) => d.so_hieu)).toEqual([
      '67/2026/NĐ-CP',
      '123/2025/NĐ-CP',
      '217/2026/NĐ-CP',
    ]);
    // 67/2026 tách 2 khoản nhưng chỉ chiếm ĐÚNG 1 suất!
    expect(resD5.debug?.chunks.map((c) => c.so_hieu)).toEqual([
      '67/2026/NĐ-CP',
      '123/2025/NĐ-CP',
      '217/2026/NĐ-CP',
    ]);
    expect(resD5.answer).toContain('67/2026/NĐ-CP');
    expect(resD5.answer).toContain('Vui lòng cho biết');

    // 2) "Khoản 2 Điều 3" -> can_lam_ro (khớp cả 67 và 123), KHÔNG gọi LLM
    const resK2D3 = await chatLegal('Khoản 2 Điều 3', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      retrieveOpts: { dfStatsOverride: { totalChunks: 10, docFreq: new Map() } },
    });
    expect(resK2D3.status).toBe('can_lam_ro');
    expect(llm.calls).toBe(0);
    expect(resK2D3.clarificationDocs?.map((d) => d.so_hieu)).toEqual(['67/2026/NĐ-CP', '123/2025/NĐ-CP']);

    // 3) "Điều 999" -> reference_not_found, KHÔNG gọi LLM
    const res999 = await chatLegal('Điều 999', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      retrieveOpts: { dfStatsOverride: { totalChunks: 10, docFreq: new Map() } },
    });
    expect(res999.status).toBe('reference_not_found');
    expect(res999.gateBranch).toBe('a');
    expect(llm.calls).toBe(0);

    // 4) Có tên văn bản ("Khoản 2 Điều 3 Nghị định 67/2026") -> status='ok', gọi LLM bình thường!
    const resNamed = await chatLegal('Khoản 2 Điều 3 Nghị định 67/2026', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      retrieveOpts: { dfStatsOverride: { totalChunks: 10, docFreq: new Map() } },
    });
    expect(resNamed.status).toBe('ok');
    expect(resNamed.gateBranch).toBe('d');
    expect(llm.calls).toBe(1);
    expect(resNamed.citations[0]?.so_hieu).toBe('67/2026/NĐ-CP');
  });

  it('Mục 1c & 1d: gắn amended_by/repealed_by, bơm chunk sửa đổi ưu tiên hơn hybrid thấp nhất (không vượt trần), gắn nhãn prompt & warnings', async () => {
    const chunks: MockChunk[] = [
      {
        chunk_id: 20,
        chunk_key: '123-2025-ND-CP#d8',
        document_id: 1,
        so_hieu: '123/2025/NĐ-CP',
        ten_van_ban: MULTI_DOCS[0].ten_van_ban,
        ten_ngan: MULTI_DOCS[0].ten_ngan,
        heading_path: 'NĐ 123/2025/NĐ-CP – Điều 8',
        level: 'dieu',
        dieu_so: '8',
        dieu_ten: 'Phê duyệt báo cáo kết quả khảo sát',
        khoan_so: null,
        diem: null,
        content: 'Điều 8. Phê duyệt\n\n2. Nhà thầu khảo sát chịu trách nhiệm về chất lượng khảo sát xây dựng do mình thực hiện.',
        embed_text: 'nha thau khao sat chat luong',
        token_count: 200,
        flags: [],
        cau_truc: { '2': [] },
        position: 8,
        vectorScore: 0.82,
        ftsScore: 2.0,
      },
      {
        chunk_id: 21,
        chunk_key: '67-2026-ND-CP#d30',
        document_id: 2,
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[1].ten_van_ban,
        ten_ngan: MULTI_DOCS[1].ten_ngan,
        heading_path: 'NĐ 67/2026/NĐ-CP – Điều 30',
        level: 'dieu',
        dieu_so: '30',
        dieu_ten: 'Sửa đổi NĐ 175',
        khoan_so: null,
        diem: null,
        content: 'Điều 30. Sửa đổi NĐ 175/2024/NĐ-CP.',
        embed_text: 'dieu 30 sua doi 175',
        token_count: 200,
        flags: [],
        cau_truc: {},
        position: 30,
        vectorScore: 0.78,
        ftsScore: 1.5,
      },
      // Chunk hybrid thứ hạng thấp hơn -> sẽ bị đẩy ra khi maxChunks=3 để nhường chỗ cho chunk sửa đổi/bãi bỏ!
      {
        chunk_id: 22,
        chunk_key: '123-2025-ND-CP#d99',
        document_id: 1,
        so_hieu: '123/2025/NĐ-CP',
        ten_van_ban: MULTI_DOCS[0].ten_van_ban,
        ten_ngan: MULTI_DOCS[0].ten_ngan,
        heading_path: 'NĐ 123/2025/NĐ-CP – Điều 99',
        level: 'dieu',
        dieu_so: '99',
        dieu_ten: 'Quy định phụ',
        khoan_so: null,
        diem: null,
        content: 'Điều 99. Nội dung phụ kém liên quan.',
        embed_text: 'noi dung phu',
        token_count: 200,
        flags: [],
        cau_truc: {},
        position: 99,
        vectorScore: 0.66,
        ftsScore: 0.1,
      },
      // Chunk sửa đổi KHÔNG nằm trong top 3 hybrid ban đầu (vectorScore thấp hơn) -> phải được bơm vào từ legal_amendments!
      {
        chunk_id: 23,
        chunk_key: '67-2026-ND-CP#d32#k2',
        document_id: 2,
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[1].ten_van_ban,
        ten_ngan: MULTI_DOCS[1].ten_ngan,
        heading_path: 'NĐ 67/2026/NĐ-CP – Điều 32 – Khoản 2',
        level: 'khoan',
        dieu_so: '32',
        dieu_ten: 'Sửa đổi 123/2025/NĐ-CP',
        khoan_so: '2',
        diem: null,
        content: '2. Sửa đổi, bổ sung khoản 2 Điều 8 như sau:\n\n> “2. Nhà thầu khảo sát chịu trách nhiệm toàn diện trước pháp luật.”.',
        embed_text: 'sua doi khoan 2 dieu 8',
        token_count: 150,
        flags: [],
        cau_truc: { '2': [] },
        position: 32,
        vectorScore: 0.5,
        ftsScore: 0,
      },
      {
        chunk_id: 24,
        chunk_key: '217-2026-ND-CP#d75',
        document_id: 3,
        so_hieu: '217/2026/NĐ-CP',
        ten_van_ban: MULTI_DOCS[2].ten_van_ban,
        ten_ngan: MULTI_DOCS[2].ten_ngan,
        heading_path: 'NĐ 217/2026/NĐ-CP – Điều 75',
        level: 'dieu',
        dieu_so: '75',
        dieu_ten: 'Hiệu lực thi hành',
        khoan_so: null,
        diem: null,
        content: 'Điều 75. Hiệu lực thi hành\n\n3. Bãi bỏ:\n\na) Điều 30, khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP.',
        embed_text: 'hieu luc thi hanh bai bo dieu 30',
        token_count: 150,
        flags: [],
        cau_truc: { '3': ['a'] },
        position: 75,
        vectorScore: 0.45,
        ftsScore: 0,
      },
    ];

    const amendments: StoredAmendmentRow[] = [
      {
        source_chunk_key: '67-2026-ND-CP#d32#k2',
        source_so_hieu: '67/2026/NĐ-CP',
        source_dieu_so: '32',
        source_khoan_so: '2',
        target_so_hieu: '123/2025/NĐ-CP',
        target_dieu: '8',
        target_khoan: '2',
        target_diem: null,
        action: 'sua_doi',
        raw_text: '2. Sửa đổi, bổ sung khoản 2 Điều 8 và khoản 2 Điều 36 như sau:',
        effective_date: '2026-03-04',
        confidence: 'parsed',
      },
      {
        source_chunk_key: '217-2026-ND-CP#d75',
        source_so_hieu: '217/2026/NĐ-CP',
        source_dieu_so: '75',
        source_khoan_so: null,
        target_so_hieu: '67/2026/NĐ-CP',
        target_dieu: '30',
        target_khoan: null,
        target_diem: null,
        action: 'bai_bo',
        raw_text: 'a) Điều 30, khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP',
        effective_date: '2026-07-01',
        confidence: 'parsed',
      },
    ];

    const db = new MockL27Db(MULTI_DOCS, chunks, amendments);

    // Đặt maxChunks=4: 3 hybrid đầu (123#d8, 67#d30, 123#d99) -> bơm 2 chunk sửa đổi (67#d32#k2, 217#d75),
    // buộc loại hybrid thấp nhất (123#d99) để không vượt trần 4 chunk!
    const ret = await retrieveLegal('trách nhiệm nhà thầu khảo sát chất lượng', {
      pool: db,
      embedder,
      maxChunks: 4,
      maxContextTokens: 6000,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
    });

    expect(ret.chunks.length).toBeLessThanOrEqual(4);
    const keys = ret.chunks.map((c) => c.chunk_key);
    expect(keys).toContain('123-2025-ND-CP#d8');
    expect(keys).toContain('67-2026-ND-CP#d30');
    expect(keys).toContain('67-2026-ND-CP#d32#k2');
    expect(keys).toContain('217-2026-ND-CP#d75');
    expect(keys).not.toContain('123-2025-ND-CP#d99');

    const d8 = ret.chunks.find((c) => c.chunk_key === '123-2025-ND-CP#d8')!;
    expect(d8.amended_by?.[0]?.source_chunk_key).toBe('67-2026-ND-CP#d32#k2');
    const d30 = ret.chunks.find((c) => c.chunk_key === '67-2026-ND-CP#d30')!;
    expect(d30.repealed_by?.[0]?.source_chunk_key).toBe('217-2026-ND-CP#d75');

    // Kiểm tra nhãn ngữ cảnh gửi LLM
    const ctxPrompt = buildLegalContextPrompt(ret.chunks);
    expect(ctxPrompt).toContain('[ĐÃ BỊ SỬA ĐỔI bởi 67/2026/NĐ-CP Điều 32 Khoản 2]');
    expect(ctxPrompt).toContain('[ĐÃ BỊ BÃI BỎ bởi 217/2026/NĐ-CP Điều 75]');

    // Kiểm tra warnings sửa đổi, bãi bỏ và cảnh báo phụ lục chưa nạp cho các văn bản có trong citations hợp lệ (L2.8 mục 2)
    const llm = new FakeLlmClient(async () => ({
      insufficient: false,
      answer:
        'Nhà thầu khảo sát chịu trách nhiệm toàn diện trước pháp luật (đã sửa bởi NĐ 67/2026); Điều 30 NĐ 67/2026 đã bị bãi bỏ bởi Đ75 NĐ 217/2026.',
      citations: [
        {
          chunk: ret.chunks.findIndex((c) => c.chunk_key === '123-2025-ND-CP#d8') + 1,
          quote: 'Nhà thầu khảo sát chịu trách nhiệm về chất lượng khảo sát xây dựng',
        },
        {
          chunk: ret.chunks.findIndex((c) => c.chunk_key === '67-2026-ND-CP#d32#k2') + 1,
          quote: 'Nhà thầu khảo sát chịu trách nhiệm toàn diện trước pháp luật.',
        },
        {
          chunk: ret.chunks.findIndex((c) => c.chunk_key === '67-2026-ND-CP#d30') + 1,
          quote: 'Điều 30. Sửa đổi NĐ 175/2024/NĐ-CP.',
        },
        {
          chunk: ret.chunks.findIndex((c) => c.chunk_key === '217-2026-ND-CP#d75') + 1,
          quote: 'Điều 30, khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP.',
        },
      ],
    }));

    const chatRes = await chatLegal('trách nhiệm nhà thầu khảo sát chất lượng', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      debug: true,
      retrieveResultOverride: ret,
    });

    expect(chatRes.warnings).toContain('quy_dinh_da_bi_sua_doi:123/2025/NĐ-CP');
    expect(chatRes.warnings).toContain('quy_dinh_da_bi_bai_bo:67/2026/NĐ-CP');
    expect(chatRes.warnings).toContain('phu_luc_chua_nap:217/2026/NĐ-CP:Phụ lục I, II, III, IV');
    expect(chatRes.answer).toContain('Lưu ý: các Phụ lục I, II, III, IV của 217/2026/NĐ-CP chưa được nạp.');
    expect(chatRes.debug?.contextPrompt).toContain('[ĐÃ BỊ SỬA ĐỔI bởi 67/2026/NĐ-CP Điều 32 Khoản 2]');
  });

  it('Mục 5 & 6: cảnh báo phu_luc_chua_nap khi từ chối (gate b) và kiểm tra quy tắc mới trong system prompt', async () => {
    const prompt = loadLegalSystemPrompt();
    expect(prompt).toContain('ĐÃ BỊ SỬA ĐỔI');
    expect(prompt).toContain('ĐÃ BỊ BÃI BỎ');
    expect(prompt).toContain('KHÔNG tự nêu số lượng');
    expect(prompt).toContain('liệt kê theo từng văn bản');

    const notes = collectUnloadedAppendixNotes(MULTI_DOCS);
    expect(notes.warnings).toEqual(['phu_luc_chua_nap:217/2026/NĐ-CP:Phụ lục I, II, III, IV']);
    expect(notes.noteLines).toEqual([
      'Lưu ý: các Phụ lục I, II, III, IV của 217/2026/NĐ-CP chưa được nạp.',
    ]);

    // Từ chối (gate b) cũng gắn warning và dòng Lưu ý
    const lowRet = {
      chunks: [] as RetrievedLegalChunk[],
      direct: { matched: false },
      signals: {
        maxCosine: 0.55,
        ftsHitTokens: 0,
        ftsTokensUsed: [],
        status: 'ok' as const,
        confidence: 'low' as const,
      },
      availableDocs: MULTI_DOCS.map((d) => ({
        so_hieu: d.so_hieu,
        ten_van_ban: d.ten_van_ban,
        ten_ngan: d.ten_ngan,
        phu_luc_khong_nap: d.phu_luc_khong_nap,
      })),
    };
    const db = new MockL27Db(MULTI_DOCS, []);
    const llm = new FakeLlmClient();
    const refused = await chatLegal('thuế thu nhập cá nhân', {
      pool: db,
      embedder,
      llm,
      skipDbLog: true,
      retrieveResultOverride: lowRet,
    });
    expect(refused.gateBranch).toBe('b');
    expect(llm.calls).toBe(0);
    expect(refused.warnings).toContain('phu_luc_chua_nap:217/2026/NĐ-CP:Phụ lục I, II, III, IV');
    expect(refused.answer).toContain(
      'Lưu ý: một số phụ lục chưa được nạp (217/2026/NĐ-CP: Phụ lục I, II, III, IV).'
    );

    // Kiểm tra buildClarificationAnswer format
    const clar = buildClarificationAnswer(
      { matched: true, dieu: '5', exists: true },
      [
        {
          so_hieu: '67/2026/NĐ-CP',
          ten_van_ban: 'Nghị định 67',
          ten_ngan: 'NĐ FEED 67',
          dieu_so: '5',
          dieu_ten: 'Nhiệm vụ khảo sát',
        },
      ]
    );
    expect(clar).toContain('67/2026/NĐ-CP (NĐ FEED 67) — Điều 5. Nhiệm vụ khảo sát');
  });
});
