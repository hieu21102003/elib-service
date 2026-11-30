import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LEGAL_EMBED_DIM,
  DEFAULT_LEGAL_EMBED_MAX_TOKENS,
  DeterministicFakeEmbedder,
  type Queryable,
} from '../src/legal/embeddings.js';
import { ingestLegalMarkdownFile, type CauTrucMap } from '../src/legal/ingest.js';
import {
  buildOrTsQuery,
  clearDocumentFrequencyCache,
  DEFAULT_LEGAL_FTS_RANK_NORM,
  DEFAULT_LEGAL_HIGH_COSINE,
  DEFAULT_LEGAL_MIN_COSINE,
  filterTokensByDocumentFrequency,
  normalizeUnaccent,
  parseDirectReference,
  resolveAllowDevOnly,
  retrieveLegal,
  tokenizeForFts,
  type DocumentFrequencyStats,
  type LegalDocRefInfo,
} from '../src/legal/retrieve.js';
import { formatHumanResult, parseLegalSearchArgs } from '../src/scripts/legal-search.js';

const tempDirs: string[] = [];
afterEach(async () => {
  clearDocumentFrequencyCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_DOCS: LegalDocRefInfo[] = [
  {
    id: 1,
    so_hieu: '95/2025/QH15',
    ten_ngan: 'Luật Đường sắt',
    ten_van_ban: 'Luật Đường sắt 2025',
    bi_danh: ['Luật Đường sắt 2025', 'LDS 2025'],
    dev_only: true,
  },
  {
    id: 2,
    so_hieu: 'TEST/0001/NĐ-CP',
    ten_ngan: 'Nghị định an toàn đường sắt',
    ten_van_ban: 'Nghị định quy định về an toàn giao thông đường sắt',
    bi_danh: ['NĐ an toàn đường sắt'],
    dev_only: false,
  },
];

interface MockChunkRow {
  chunk_key: string;
  document_id: number;
  so_hieu: string;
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
  cau_truc: CauTrucMap;
  position: number;
  vectorScore?: number;
  ftsScore?: number;
}

class MockRetrieveDb implements Queryable {
  public lastSqls: string[] = [];
  public lastCalls: Array<{ sql: string; params: unknown[] }> = [];
  constructor(
    private readonly docs: LegalDocRefInfo[],
    private readonly chunks: MockChunkRow[],
    private readonly dfMap?: Map<string, number>
  ) {}

  async query<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = []
  ): Promise<{ rows: T[]; rowCount: number | null }> {
    const sql = text.trim();
    this.lastSqls.push(sql);
    this.lastCalls.push({ sql, params });
    const excludeDevOnly = /d\.dev_only\s*=\s*false/i.test(sql);

    const visibleDocIds = new Set(
      this.docs.filter((d) => !excludeDevOnly || !d.dev_only).map((d) => d.id)
    );
    const visibleChunks = this.chunks.filter((c) => visibleDocIds.has(c.document_id));

    // 1) Danh sách legal_documents
    if (/FROM legal_documents d/i.test(sql) && !/FROM legal_chunks/i.test(sql)) {
      const rows = this.docs.filter((d) => !excludeDevOnly || !d.dev_only);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // 2) Đếm tổng chunk cho DF
    if (/SELECT count\(\*\)::int AS total/i.test(sql)) {
      return {
        rows: [{ total: visibleChunks.length }] as unknown as T[],
        rowCount: 1,
      };
    }

    // 3) ts_stat
    if (/FROM ts_stat\(\$1\)/i.test(sql)) {
      const map = new Map<string, number>();
      if (this.dfMap) {
        for (const [k, v] of this.dfMap) map.set(k, v);
      } else {
        for (const ch of visibleChunks) {
          const words = new Set(
            normalizeUnaccent(ch.embed_text)
              .split(/[^a-z0-9]+/)
              .filter((w) => w.length > 0)
          );
          for (const w of words) map.set(w, (map.get(w) ?? 0) + 1);
        }
      }
      const rows = Array.from(map.entries()).map(([word, ndoc]) => ({ word, ndoc }));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // 4) Direct lookup by document_id + dieu_so
    if (/AND c\.document_id = \$1\s+AND lower\(c\.dieu_so\) = \$2/i.test(sql)) {
      const docId = Number(params[0]);
      const dieu = String(params[1]).toLowerCase();
      const rows = visibleChunks
        .filter((c) => c.document_id === docId && (c.dieu_so ?? '').toLowerCase() === dieu)
        .sort((a, b) => a.position - b.position);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // 5) Direct lookup across all visible docs by dieu_so
    if (/AND lower\(c\.dieu_so\) = \$1/i.test(sql)) {
      const dieu = String(params[0]).toLowerCase();
      const rows = visibleChunks
        .filter((c) => (c.dieu_so ?? '').toLowerCase() === dieu)
        .sort((a, b) => a.document_id - b.document_id || a.position - b.position);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // 6) Vector search
    if (/c\.embedding <=>/i.test(sql)) {
      const limit = Number(params[1] ?? 30);
      const rows = visibleChunks
        .filter((c) => c.vectorScore !== undefined)
        .sort((a, b) => (b.vectorScore ?? 0) - (a.vectorScore ?? 0) || a.position - b.position)
        .slice(0, limit)
        .map((c) => ({ ...c, score: c.vectorScore }));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }

    // 7) FTS search
    if (/ts_rank_cd\(c\.tsv/i.test(sql)) {
      const tsQuery = String(params[0] ?? '');
      const limit = Number(params[1] ?? 30);
      const queryTokens = tsQuery
        .split('|')
        .map((t) => t.trim())
        .filter(Boolean);
      const matched = visibleChunks
        .map((c) => {
          const words = new Set(
            normalizeUnaccent(c.embed_text)
              .split(/[^a-z0-9]+/)
              .filter(Boolean)
          );
          const hits = queryTokens.filter((qt) => words.has(qt)).length;
          if (hits === 0) return null;
          const score = c.ftsScore !== undefined ? c.ftsScore : hits * 0.1;
          return { ...c, score };
        })
        .filter((x): x is MockChunkRow & { score: number } => x !== null)
        .sort((a, b) => b.score - a.score || a.position - b.position)
        .slice(0, limit);
      return { rows: matched as unknown as T[], rowCount: matched.length };
    }

    throw new Error(`MockRetrieveDb không hỗ trợ SQL: ${sql}`);
  }
}

describe('L2.3 Config & CLI defaults', () => {
  it('mặc định LEGAL_EMBED_MAX_TOKENS=2040, LEGAL_MIN_COSINE=0.65, LEGAL_HIGH_COSINE=0.70, LEGAL_FTS_RANK_NORM=0', () => {
    expect(DEFAULT_LEGAL_EMBED_MAX_TOKENS).toBe(2040);
    expect(DEFAULT_LEGAL_MIN_COSINE).toBe(0.65);
    expect(DEFAULT_LEGAL_HIGH_COSINE).toBe(0.7);
    expect(DEFAULT_LEGAL_FTS_RANK_NORM).toBe(0);
  });

  it('parseLegalSearchArgs đọc câu hỏi và các cờ --json, --explain, --fake-embedder', () => {
    const parsed = parseLegalSearchArgs([
      'Quy hoạch mạng lưới đường sắt do ai lập?',
      '--json',
      '--explain',
    ]);
    expect(parsed).toEqual({
      question: 'Quy hoạch mạng lưới đường sắt do ai lập?',
      json: true,
      explain: true,
      fakeEmbedder: false,
    });
    expect(() => parseLegalSearchArgs(['--json'])).toThrow(/Thiếu câu hỏi/);
    expect(() => parseLegalSearchArgs(['câu hỏi', '--unknown'])).toThrow(/không hỗ trợ/);
  });
});

describe('L2.3 Shortcut tham chiếu trực tiếp (parseDirectReference)', () => {
  it('nhận dạng Điều + tên văn bản (ten_ngan, so_hieu, bi_danh)', () => {
    const r1 = parseDirectReference('Điều 9 Luật Đường sắt quy định gì?', SAMPLE_DOCS);
    expect(r1.matched).toBe(true);
    expect(r1.dieu).toBe('9');
    expect(r1.khoan).toBeUndefined();
    expect(r1.diem).toBeUndefined();
    expect(r1.matchedDoc?.so_hieu).toBe('95/2025/QH15');

    const r2 = parseDirectReference('xem điều 19 của 95/2025/QH15', SAMPLE_DOCS);
    expect(r2.matched).toBe(true);
    expect(r2.dieu).toBe('19');
    expect(r2.matchedDoc?.so_hieu).toBe('95/2025/QH15');

    const r3 = parseDirectReference('Điều 5 LDS 2025 quy định thế nào?', SAMPLE_DOCS);
    expect(r3.matched).toBe(true);
    expect(r3.dieu).toBe('5');
    expect(r3.matchedDoc?.so_hieu).toBe('95/2025/QH15');
  });

  it('nhận dạng Điều không có tên văn bản và hậu tố 3a / 3đ', () => {
    const r1 = parseDirectReference('Điều 19 khoản 7 quy định gì?', SAMPLE_DOCS);
    expect(r1.matched).toBe(true);
    expect(r1.dieu).toBe('19');
    expect(r1.khoan).toBe('7');
    expect(r1.matchedDoc).toBeUndefined();

    const r2 = parseDirectReference('Điều 3a quy định nội dung gì?', SAMPLE_DOCS);
    expect(r2.matched).toBe(true);
    expect(r2.dieu).toBe('3a');

    const r3 = parseDirectReference('điểm đ khoản 2 điều 3a', SAMPLE_DOCS);
    expect(r3.matched).toBe(true);
    expect(r3.dieu).toBe('3a');
    expect(r3.khoan).toBe('2');
    expect(r3.diem).toBe('đ');
  });

  it('nhận dạng không dấu và đảo thứ tự "khoản 2 điều 19", "điểm c khoản 2 điều 19"', () => {
    const r1 = parseDirectReference('khoan 2 dieu 19 luat duong sat', SAMPLE_DOCS);
    expect(r1.matched).toBe(true);
    expect(r1.dieu).toBe('19');
    expect(r1.khoan).toBe('2');
    expect(r1.matchedDoc?.so_hieu).toBe('95/2025/QH15');

    const r2 = parseDirectReference('điểm c khoản 2 điều 19 luật đường sắt', SAMPLE_DOCS);
    expect(r2.matched).toBe(true);
    expect(r2.dieu).toBe('19');
    expect(r2.khoan).toBe('2');
    expect(r2.diem).toBe('c');
    expect(r2.matchedDoc?.so_hieu).toBe('95/2025/QH15');

    const r3 = parseDirectReference('DIEU 19 KHOAN 2 DIEM C', SAMPLE_DOCS);
    expect(r3.matched).toBe(true);
    expect(r3.dieu).toBe('19');
    expect(r3.khoan).toBe('2');
    expect(r3.diem).toBe('c');
  });

  it('KHÔNG hiểu nhầm số không phải tham chiếu ("mức 100 triệu", "năm 2025", "điều kiện")', () => {
    expect(parseDirectReference('Mức phạt 100 triệu đồng năm 2025', SAMPLE_DOCS).matched).toBe(false);
    expect(parseDirectReference('Điều kiện cấp giấy phép xây dựng là gì?', SAMPLE_DOCS).matched).toBe(false);
    expect(parseDirectReference('Khổ đường sắt 1435 mm áp dụng khi nào?', SAMPLE_DOCS).matched).toBe(false);
    expect(parseDirectReference('Điểm dừng tàu khách quốc tế năm 2025', SAMPLE_DOCS).matched).toBe(false);
    expect(parseDirectReference('Ai định giá dịch vụ điều hành giao thông vận tải đường sắt?', SAMPLE_DOCS).matched).toBe(false);
  });
});

describe('L2.3 FTS tokenization, stopword và lọc DF cao', () => {
  it('tách từ câu dài, bỏ dấu, bỏ stopword, bỏ token < 2 ký tự, khử trùng và ghép OR', () => {
    const tok = tokenizeForFts(
      'Quy hoạch mạng lưới đường sắt quốc gia do ai lập và phê duyệt ở cấp nào? (năm 2025, 1)'
    );
    expect(tok.droppedStopwords).toContain('do');
    expect(tok.droppedStopwords).toContain('ai');
    expect(tok.droppedStopwords).toContain('va');
    expect(tok.droppedStopwords).toContain('nao');
    expect(tok.keptTokens).not.toContain('o');
    expect(tok.keptTokens).not.toContain('1');
    expect(tok.keptTokens).toContain('quy');
    expect(tok.keptTokens).toContain('hoach');
    expect(tok.keptTokens).toContain('mang');
    expect(tok.keptTokens).toContain('luoi');

    const q = buildOrTsQuery(tok.keptTokens);
    expect(q).toBe(tok.keptTokens.join(' | '));
    expect(q).toContain(' | ');

    // Không đánh rơi từ chuyên ngành đồng âm khi bỏ dấu ("vận tải" != "vẫn tại", "đăng ký" != "đang")
    const tokLegal = tokenizeForFts('Đầu tư vận tải đường sắt đô thị và đăng ký tại cơ quan');
    expect(tokLegal.keptTokens).toContain('dau'); // đầu
    expect(tokLegal.keptTokens).toContain('tu'); // tư
    expect(tokLegal.keptTokens).toContain('van'); // vận
    expect(tokLegal.keptTokens).toContain('tai'); // tải
    expect(tokLegal.keptTokens).toContain('do'); // đô
    expect(tokLegal.keptTokens).toContain('thi'); // thị
    expect(tokLegal.keptTokens).toContain('dang'); // đăng
    expect(tokLegal.keptTokens).toContain('co'); // cơ
    expect(tokLegal.droppedStopwords).toContain('va');
    expect(tokLegal.droppedStopwords).not.toContain('van');
    // Trong khi "vẫn tại đang" (stopword có dấu thật) bị loại:
    const tokStop = tokenizeForFts('vẫn đang tại ở đâu');
    expect(tokStop.keptTokens).toEqual([]);
    expect(tokStop.droppedStopwords).toEqual(['van', 'dang', 'tai', 'dau']);
  });

  it('loại token có DF > LEGAL_FTS_MAX_DF (0.6) như duong, sat, dieu; giữ token DF thấp nhất nếu loại hết', () => {
    const stats: DocumentFrequencyStats = {
      totalChunks: 63,
      docFreq: new Map([
        ['duong', 63], // 1.00 > 0.6 -> drop
        ['sat', 63], // 1.00 > 0.6 -> drop
        ['dieu', 60], // 0.95 > 0.6 -> drop
        ['hoach', 5], // 0.08 <= 0.6 -> keep
        ['mang', 3], // 0.05 <= 0.6 -> keep
      ]),
    };

    const res1 = filterTokensByDocumentFrequency(['dieu', 'duong', 'sat', 'hoach', 'mang'], stats, 0.6);
    expect(res1.ftsTokensUsed).toEqual(['hoach', 'mang']);
    expect(res1.droppedHighDf.map((d) => d.token)).toEqual(['dieu', 'duong', 'sat']);
    expect(res1.keptLowestDfFallback).toBe(false);

    // Nếu mọi token đều vượt 0.6 -> giữ token có DF thấp nhất ("dieu", df=60)
    const res2 = filterTokensByDocumentFrequency(['duong', 'sat', 'dieu'], stats, 0.6);
    expect(res2.ftsTokensUsed).toEqual(['dieu']);
    expect(res2.keptLowestDfFallback).toBe(true);
    expect(res2.droppedHighDf.map((d) => d.token)).toEqual(['duong', 'sat']);
  });

  it('escape ký tự đặc biệt trong buildOrTsQuery', () => {
    expect(buildOrTsQuery(['quy&hoach', 'mang|luoi', '!sat', 'a'])).toBe('quyhoach | mangluoi | sat');
    expect(buildOrTsQuery(['!', '&', 'a'])).toBeNull();
  });
});

describe('L2.3 retrieveLegal với Mock DB & DeterministicFakeEmbedder', () => {
  const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

  const mockChunks: MockChunkRow[] = [
    {
      chunk_key: '95-2025-QH15#d19',
      document_id: 1,
      so_hieu: '95/2025/QH15',
      heading_path: 'Luật Đường sắt > Chương II > Điều 19. Quy hoạch mạng lưới đường sắt',
      level: 'dieu',
      dieu_so: '19',
      dieu_ten: 'Quy hoạch mạng lưới đường sắt',
      khoan_so: null,
      diem: null,
      content: '### Điều 19. Quy hoạch mạng lưới đường sắt\n1. Quy hoạch mạng lưới đường sắt.\n2. Nội dung:\na) Điểm a;\nb) Điểm b;\nc) Điểm c.',
      embed_text: 'Luật Đường sắt > Điều 19. Quy hoạch mạng lưới đường sắt\nQuy hoạch mạng lưới đường sắt do Bộ Xây dựng lập.',
      token_count: 400,
      flags: [],
      cau_truc: { '1': [], '2': ['a', 'b', 'c'] },
      position: 19,
      vectorScore: 0.72,
      ftsScore: 0.5,
    },
    {
      chunk_key: '95-2025-QH15#d9',
      document_id: 1,
      so_hieu: '95/2025/QH15',
      heading_path: 'Luật Đường sắt > Chương I > Điều 9. Các hành vi bị nghiêm cấm',
      level: 'dieu',
      dieu_so: '9',
      dieu_ten: 'Các hành vi bị nghiêm cấm',
      khoan_so: null,
      diem: null,
      content: '### Điều 9. Các hành vi bị nghiêm cấm\n1. Phá hoại công trình đường sắt.',
      embed_text: 'Luật Đường sắt > Điều 9. Các hành vi bị nghiêm cấm\nPhá hoại công trình đường sắt.',
      token_count: 350,
      flags: [],
      cau_truc: { '1': [] },
      position: 9,
      vectorScore: 0.81,
      ftsScore: 0.2,
    },
    {
      chunk_key: '95-2025-QH15#d37#k2',
      document_id: 1,
      so_hieu: '95/2025/QH15',
      heading_path: 'Luật Đường sắt > Chương III > Điều 37 > Khoản 2',
      level: 'khoan',
      dieu_so: '37',
      dieu_ten: 'Yêu cầu phát triển công nghiệp đường sắt',
      khoan_so: '2',
      diem: null,
      content: '2. Phát triển công nghiệp đường sắt bảo đảm đồng bộ, hiện đại.',
      embed_text: 'Luật Đường sắt > Điều 37 > Khoản 2\nPhát triển công nghiệp đường sắt bảo đảm đồng bộ.',
      token_count: 300,
      flags: [],
      cau_truc: { '2': [] },
      position: 37,
      vectorScore: 0.78,
      ftsScore: 0.4,
    },
    {
      chunk_key: '95-2025-QH15#cc-Chuong-IV',
      document_id: 1,
      so_hieu: '95/2025/QH15',
      heading_path: 'Luật Đường sắt > Chương IV > Chú thích cấp chương',
      level: 'can_cu',
      dieu_so: null,
      dieu_ten: null,
      khoan_so: null,
      diem: null,
      content: 'Chú thích cấp chương IV về quy hoạch mạng lưới.',
      embed_text: 'Luật Đường sắt > Chương IV\nChú thích cấp chương IV về quy hoạch mạng lưới.',
      token_count: 250,
      flags: ['chu_thich_cap_chuong'],
      cau_truc: {},
      position: 50,
      vectorScore: 0.95, // RRF cao nhất nhưng phải bị đẩy xuống cuối!
      ftsScore: 0.9,
    },
    {
      chunk_key: 'TEST-0001-ND-CP#d1',
      document_id: 2,
      so_hieu: 'TEST/0001/NĐ-CP',
      heading_path: 'Nghị định an toàn đường sắt > Điều 1. Phạm vi',
      level: 'dieu',
      dieu_so: '1',
      dieu_ten: 'Phạm vi điều chỉnh',
      khoan_so: null,
      diem: null,
      content: '### Điều 1. Phạm vi điều chỉnh\n1. Quy định an toàn đường sắt.',
      embed_text: 'Nghị định an toàn đường sắt > Điều 1\nQuy định an toàn đường sắt.',
      token_count: 200,
      flags: [],
      cau_truc: { '1': [] },
      position: 1,
      vectorScore: 0.65,
      ftsScore: 0.1,
    },
  ];

  it('direct exists=true đưa chunk khớp lên đầu và khử trùng khỏi phần hybrid', async () => {
    const db = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const res = await retrieveLegal('điểm c khoản 2 điều 19 luật đường sắt', {
      pool: db,
      embedder,
      allowDevOnly: true,
      explain: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });

    expect(res.direct).toMatchObject({
      matched: true,
      dieu: '19',
      khoan: '2',
      diem: 'c',
      so_hieu: '95/2025/QH15',
      exists: true,
    });
    expect(res.chunks[0].chunk_key).toBe('95-2025-QH15#d19');
    expect(res.chunks[0].source).toBe('direct');
    expect(res.chunks[0].scores.direct).toBe(1);
    // Không bị lặp lại trong danh sách chunks
    expect(res.chunks.filter((c) => c.chunk_key === '95-2025-QH15#d19')).toHaveLength(1);
    // Chunk chu_thich_cap_chuong bị đẩy xuống sau cùng dù vector/fts score cao nhất
    expect(res.chunks[res.chunks.length - 1].chunk_key).toBe('95-2025-QH15#cc-Chuong-IV');
    // Mở rộng ngữ cảnh: chunk level=khoan có thêm dòng tiêu đề Điều cha
    const khoanChunk = res.chunks.find((c) => c.chunk_key === '95-2025-QH15#d37#k2');
    expect(khoanChunk?.content).toMatch(/^Điều 37\. Yêu cầu phát triển công nghiệp đường sắt\n\n2\./);
    // Kiểm tra formatHumanResult hoạt động với --explain
    const text = formatHumanResult(res, true);
    expect(text).toContain('EXPLAIN:');
    expect(text).toContain('95-2025-QH15#d19');
  });

  it('exists=false cho Khoản hoặc Điểm không tồn tại: VẪN trả chunk của Điều', async () => {
    const db = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);

    const resKhoan = await retrieveLegal('Điều 19 khoản 7', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resKhoan.direct).toMatchObject({
      matched: true,
      dieu: '19',
      khoan: '7',
      so_hieu: '95/2025/QH15',
      exists: false,
      reason: 'khoan_khong_ton_tai',
      available_khoan: ['1', '2'],
    });
    expect(resKhoan.chunks[0].chunk_key).toBe('95-2025-QH15#d19');
    expect(resKhoan.chunks[0].source).toBe('direct');

    const resDiem = await retrieveLegal('điểm z khoản 2 điều 19 luật đường sắt', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resDiem.direct).toMatchObject({
      matched: true,
      dieu: '19',
      khoan: '2',
      diem: 'z',
      so_hieu: '95/2025/QH15',
      exists: false,
      reason: 'diem_khong_ton_tai',
      available_diem: ['a', 'b', 'c'],
    });
    expect(resDiem.chunks[0].chunk_key).toBe('95-2025-QH15#d19');
    expect(resDiem.chunks[0].source).toBe('direct');
  });

  it('exists=false cho Điều không tồn tại ("Điều 999"): chunks KHÔNG chứa direct', async () => {
    const db = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const res = await retrieveLegal('Điều 999 Luật Đường sắt quy định gì?', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(res.direct).toMatchObject({
      matched: true,
      dieu: '999',
      so_hieu: '95/2025/QH15',
      exists: false,
      reason: 'dieu_khong_ton_tai',
    });
    expect(res.chunks.every((c) => c.source === 'hybrid')).toBe(true);
  });

  it('RRF gộp đúng hạng vector và FTS (chunk xuất hiện ở cả 2 được cộng 1/(k+r_v) + 1/(k+r_f))', async () => {
    const twoChunks: MockChunkRow[] = [
      {
        ...mockChunks[0],
        chunk_key: 'A',
        vectorScore: 0.9, // rank 1 -> 1/61
        ftsScore: 0.1, // rank 2 -> 1/62 => total = 1/61 + 1/62
        embed_text: 'quy hoach mang luoi',
      },
      {
        ...mockChunks[1],
        chunk_key: 'B',
        vectorScore: 0.8, // rank 2 -> 1/62
        ftsScore: 0.9, // rank 1 -> 1/61 => total = 1/62 + 1/61 (bằng A, tie-break vectorScore -> A trước B)
        embed_text: 'quy hoach mang luoi',
      },
      {
        ...mockChunks[4],
        chunk_key: 'C',
        document_id: 1,
        vectorScore: 0.95, // rank 1 nếu bỏ A, nhưng không khớp FTS -> chỉ có 1/(60+rank)
        ftsScore: undefined,
        embed_text: 'khong lien quan gi ca',
      },
    ];
    // C chỉ có vector rank 1 = 1/61 ≈ 0.01639; A có vector rank 2 (1/62) + fts rank 2 (1/62) ≈ 0.03226 > C!
    const db = new MockRetrieveDb(SAMPLE_DOCS, twoChunks);
    const res = await retrieveLegal('quy hoạch mạng lưới', {
      pool: db,
      embedder,
      allowDevOnly: true,
      rrfK: 60,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map([['quy', 2], ['hoach', 2], ['mang', 2], ['luoi', 2]]) },
      explain: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });

    // B: 1/63 + 1/61 = 124/3843 ≈ 0.032266 > A: 1/62 + 1/62 = 124/3844 ≈ 0.032258 > C: 1/61 ≈ 0.016393
    expect(res.chunks[0].chunk_key).toBe('B');
    expect(res.chunks[1].chunk_key).toBe('A');
    expect(res.chunks[2].chunk_key).toBe('C');
    expect(res.chunks[0].scores.rrf).toBeCloseTo(1 / 63 + 1 / 61, 5);
    expect(res.chunks[1].scores.rrf).toBeCloseTo(1 / 62 + 1 / 62, 5);
    expect(res.chunks[2].scores.rrf).toBeCloseTo(1 / 61, 5);
  });

  it('cắt theo trần maxChunks (6) và trần token_count (LEGAL_CONTEXT_MAX_TOKENS)', async () => {
    const manyChunks: MockChunkRow[] = Array.from({ length: 10 }, (_, idx) => ({
      ...mockChunks[0],
      chunk_key: `95-2025-QH15#d${idx + 1}`,
      dieu_so: String(idx + 1),
      position: idx + 1,
      token_count: 1500,
      vectorScore: 0.9 - idx * 0.02,
      ftsScore: 0.5 - idx * 0.01,
    }));
    const db = new MockRetrieveDb(SAMPLE_DOCS, manyChunks);

    // Trần 4000 token với mỗi chunk 1500 -> tối đa 2 chunk (3000 <= 4000)
    const resTok = await retrieveLegal('quy hoạch mạng lưới', {
      pool: db,
      embedder,
      allowDevOnly: true,
      maxChunks: 6,
      maxContextTokens: 4000,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resTok.chunks).toHaveLength(2);
    expect(resTok.chunks.reduce((s, c) => s + c.token_count, 0)).toBeLessThanOrEqual(4000);

    // Trần maxChunks = 6 khi token nhỏ
    const smallChunks = manyChunks.map((c) => ({ ...c, token_count: 100 }));
    const dbSmall = new MockRetrieveDb(SAMPLE_DOCS, smallChunks);
    const resMax = await retrieveLegal('quy hoạch mạng lưới', {
      pool: dbSmall,
      embedder,
      allowDevOnly: true,
      maxChunks: 6,
      maxContextTokens: 4000,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resMax.chunks).toHaveLength(6);
  });

  it('lọc bỏ dev_only=true khi NODE_ENV=production kể cả khi bật ELIB_ALLOW_DEV_ONLY=1', async () => {
    expect(resolveAllowDevOnly({ NODE_ENV: 'production', ELIB_ALLOW_DEV_ONLY: '1' })).toBe(false);
    expect(resolveAllowDevOnly({ NODE_ENV: 'production', ELIB_ALLOW_DEV_ONLY: '1' }, true)).toBe(false);
    expect(resolveAllowDevOnly({ NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' })).toBe(false);
    expect(resolveAllowDevOnly({ NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' })).toBe(true);

    const db = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const resProd = await retrieveLegal('Điều 19 Luật Đường sắt', {
      pool: db,
      embedder,
      allowDevOnly: true, // cố tình bật override -> production vẫn phải từ chối!
      env: { NODE_ENV: 'production', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    // 95/2025/QH15 có dev_only=true nên bị lọc hoàn toàn
    expect(resProd.chunks.every((c) => c.so_hieu !== '95/2025/QH15')).toBe(true);
    expect(resProd.direct.exists).toBe(false);
    expect(resProd.direct.reason).toBe('dieu_khong_ton_tai');
  });

  it('signals.status và signals.confidence (3 mức low/medium/high + reference_not_found, bỏ điều kiện ftsHitTokens===0)', async () => {
    // 1) Kết quả rỗng -> status='ok', confidence='low'
    const emptyDb = new MockRetrieveDb([], []);
    const resEmpty = await retrieveLegal('Công thức nấu phở bò', {
      pool: emptyDb,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resEmpty.chunks).toEqual([]);
    expect(resEmpty.direct).toEqual({ matched: false });
    expect(resEmpty.signals.maxCosine).toBe(0);
    expect(resEmpty.signals.ftsHitTokens).toBe(0);
    expect(resEmpty.signals.status).toBe('ok');
    expect(resEmpty.signals.confidence).toBe('low');

    // 2) maxCosine < LEGAL_MIN_COSINE (0.63) -> 'low' KỂ CẢ KHI ftsHitTokens > 0
    const lowSimChunks: MockChunkRow[] = [
      { ...mockChunks[0], vectorScore: 0.56, ftsScore: 1.2 },
    ];
    const lowDb = new MockRetrieveDb(SAMPLE_DOCS, lowSimChunks);
    const resLowWithFts = await retrieveLegal('quy hoạch mạng lưới', {
      pool: lowDb,
      embedder,
      allowDevOnly: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resLowWithFts.signals.maxCosine).toBeCloseTo(0.56, 4);
    expect(resLowWithFts.signals.ftsHitTokens).toBeGreaterThan(0);
    expect(resLowWithFts.signals.status).toBe('ok');
    expect(resLowWithFts.signals.confidence).toBe('low');

    // 3) LEGAL_MIN_COSINE (0.63) <= maxCosine < LEGAL_HIGH_COSINE (0.70) -> status='ok', confidence='medium'
    const medSimChunks: MockChunkRow[] = [
      { ...mockChunks[0], vectorScore: 0.66, ftsScore: 0.5 },
    ];
    const medDb = new MockRetrieveDb(SAMPLE_DOCS, medSimChunks);
    const resMed = await retrieveLegal('quy hoạch mạng lưới', {
      pool: medDb,
      embedder,
      allowDevOnly: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resMed.signals.status).toBe('ok');
    expect(resMed.signals.confidence).toBe('medium');

    // 4) maxCosine >= LEGAL_HIGH_COSINE (0.70) -> status='ok', confidence='high'
    const highSimChunks: MockChunkRow[] = [
      { ...mockChunks[0], vectorScore: 0.72, ftsScore: 0.5 },
    ];
    const highDb = new MockRetrieveDb(SAMPLE_DOCS, highSimChunks);
    const resHigh = await retrieveLegal('quy hoạch mạng lưới', {
      pool: highDb,
      embedder,
      allowDevOnly: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resHigh.signals.status).toBe('ok');
    expect(resHigh.signals.confidence).toBe('high');

    // 5) direct.matched && direct.exists -> status='ok', confidence='high' KỂ CẢ KHI cosine thấp (< 0.63)
    const resDirectExistsLowVec = await retrieveLegal('Điều 19 Luật Đường sắt', {
      pool: lowDb,
      embedder,
      allowDevOnly: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(resDirectExistsLowVec.direct.exists).toBe(true);
    expect(resDirectExistsLowVec.signals.maxCosine).toBeCloseTo(0.56, 4);
    expect(resDirectExistsLowVec.signals.status).toBe('ok');
    expect(resDirectExistsLowVec.signals.confidence).toBe('high');

    // 6) direct.matched && !direct.exists (khoan/diem/dieu) -> status='reference_not_found', confidence='low' KỂ CẢ KHI cosine cao (> 0.70)
    const highCosDb = new MockRetrieveDb(SAMPLE_DOCS, [
      { ...mockChunks[0], vectorScore: 0.91, ftsScore: 2.0 },
    ]);
    const rKhoanNotFound = await retrieveLegal('Điều 19 khoản 7', {
      pool: highCosDb,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rKhoanNotFound.direct).toMatchObject({ matched: true, exists: false, reason: 'khoan_khong_ton_tai' });
    expect(rKhoanNotFound.signals.status).toBe('reference_not_found');
    expect(rKhoanNotFound.signals.confidence).toBe('low');

    const rDiemNotFound = await retrieveLegal('điểm z khoản 2 điều 19 luật đường sắt', {
      pool: highCosDb,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rDiemNotFound.direct).toMatchObject({ matched: true, exists: false, reason: 'diem_khong_ton_tai' });
    expect(rDiemNotFound.signals.status).toBe('reference_not_found');
    expect(rDiemNotFound.signals.confidence).toBe('low');

    const rDieuNotFound = await retrieveLegal('Điều 999 Luật Đường sắt quy định gì?', {
      pool: highCosDb,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rDieuNotFound.direct).toMatchObject({ matched: true, exists: false, reason: 'dieu_khong_ton_tai' });
    expect(rDieuNotFound.signals.status).toBe('reference_not_found');
    expect(rDieuNotFound.signals.confidence).toBe('low');
  });

  it('LEGAL_FTS_RANK_NORM được truyền làm tham số thứ 3 của ts_rank_cd (mặc định 0, cấu hình qua env hoặc opts)', async () => {
    const dbDefault = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const res0 = await retrieveLegal('quy hoạch mạng lưới', {
      pool: dbDefault,
      embedder,
      allowDevOnly: true,
      explain: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    const ftsCall0 = dbDefault.lastCalls.find((c) => /ts_rank_cd\(c\.tsv/i.test(c.sql));
    expect(ftsCall0).toBeDefined();
    expect(ftsCall0!.sql).toContain("ts_rank_cd(c.tsv, to_tsquery('simple', $1), $3::int)");
    expect(ftsCall0!.params[2]).toBe(0);
    expect(res0.explain?.ftsRankNorm).toBe(0);

    // Đọc từ env LEGAL_FTS_RANK_NORM=1
    const dbEnv = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const res1 = await retrieveLegal('quy hoạch mạng lưới', {
      pool: dbEnv,
      embedder,
      allowDevOnly: true,
      explain: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1', LEGAL_FTS_RANK_NORM: '1' },
    });
    const ftsCall1 = dbEnv.lastCalls.find((c) => /ts_rank_cd\(c\.tsv/i.test(c.sql));
    expect(ftsCall1!.params[2]).toBe(1);
    expect(res1.explain?.ftsRankNorm).toBe(1);

    // Ghi đè qua opts.ftsRankNorm=2
    const dbOpt = new MockRetrieveDb(SAMPLE_DOCS, mockChunks);
    const res2 = await retrieveLegal('quy hoạch mạng lưới', {
      pool: dbOpt,
      embedder,
      allowDevOnly: true,
      ftsRankNorm: 2,
      explain: true,
      dfStatsOverride: { totalChunks: 10, docFreq: new Map() },
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1', LEGAL_FTS_RANK_NORM: '1' },
    });
    const ftsCall2 = dbOpt.lastCalls.find((c) => /ts_rank_cd\(c\.tsv/i.test(c.sql));
    expect(ftsCall2!.params[2]).toBe(2);
    expect(res2.explain?.ftsRankNorm).toBe(2);
  });

  it('Step 0b: shortcut direct trên Điều đã tách theo nhiều Khoản (tồn tại, không tồn tại, không chiếm hết trần 6 chunk)', async () => {
    const splitChunks: MockChunkRow[] = [
      ...Array.from({ length: 5 }, (_, idx) => {
        const k = String(idx + 1);
        const diemList = k === '3' ? ['a', 'b', 'c'] : k === '4' ? ['a', 'b'] : [];
        return {
          chunk_id: 100 + idx,
          chunk_key: `95-2025-QH15#d56#k${k}`,
          document_id: 1,
          so_hieu: '95/2025/QH15',
          ten_van_ban: 'Luật Đường sắt',
          ten_ngan: 'Luật Đường sắt',
          heading_path: `Luật Đường sắt 95/2025/QH15 – Chương IV – Điều 56 – Khoản ${k}`,
          level: 'khoan' as const,
          dieu_so: '56',
          dieu_ten: 'Sửa đổi, bổ sung, bãi bỏ một số điều, phụ lục của các luật có liên quan',
          khoan_so: k,
          diem: null,
          content: `${k}. Nội dung khoản ${k} của Điều 56.`,
          embed_text: `Luật Đường sắt Điều 56 Khoản ${k} nội dung`,
          token_count: 350,
          flags: [],
          cau_truc: { [k]: diemList },
          position: 560 + idx,
          vectorScore: 0.75 - idx * 0.01,
          ftsScore: 0.4,
        };
      }),
      ...mockChunks.filter((c) => c.chunk_key !== '95-2025-QH15#cc-Chuong-IV'),
    ];

    const db = new MockRetrieveDb(SAMPLE_DOCS, splitChunks);

    // 1) "Điều 56 Luật Đường sắt" (không chỉ định Khoản) -> direct capped <= 3 để không chiếm hết trần 6 chunk
    const rAll = await retrieveLegal('Điều 56 Luật Đường sắt', {
      pool: db,
      embedder,
      allowDevOnly: true,
      maxChunks: 6,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rAll.direct).toMatchObject({ matched: true, dieu: '56', so_hieu: '95/2025/QH15', exists: true });
    expect(rAll.signals).toMatchObject({ status: 'ok', confidence: 'high' });
    const directCount = rAll.chunks.filter((c) => c.source === 'direct').length;
    expect(directCount).toBeLessThanOrEqual(3);
    expect(rAll.chunks.length).toBeLessThanOrEqual(6);
    expect(rAll.chunks.some((c) => c.source === 'hybrid')).toBe(true);

    // 2) "Khoản 3 Điều 56" -> đúng chunk #d56#k3 đứng #1
    const rK3 = await retrieveLegal('Khoản 3 Điều 56', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rK3.direct).toMatchObject({ matched: true, dieu: '56', khoan: '3', exists: true });
    expect(rK3.chunks[0].chunk_key).toBe('95-2025-QH15#d56#k3');
    expect(rK3.chunks[0].source).toBe('direct');
    expect(rK3.chunks[0].content).toMatch(/^Điều 56\. Sửa đổi/);

    // 3) "Khoản 9 Điều 56" -> exists=false, khoan_khong_ton_tai, available_khoan đủ 1..5
    const rK9 = await retrieveLegal('Khoản 9 Điều 56', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rK9.direct).toMatchObject({
      matched: true,
      dieu: '56',
      khoan: '9',
      exists: false,
      reason: 'khoan_khong_ton_tai',
      available_khoan: ['1', '2', '3', '4', '5'],
    });
    expect(rK9.signals).toMatchObject({ status: 'reference_not_found', confidence: 'low' });

    // 4) "Điều 56 khoản 2 điểm a" -> Khoản 2 có nhưng không có Điểm a -> diem_khong_ton_tai, trả đúng chunk #d56#k2 đứng #1
    const rK2Da = await retrieveLegal('Điều 56 khoản 2 điểm a', {
      pool: db,
      embedder,
      allowDevOnly: true,
      env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
    });
    expect(rK2Da.direct).toMatchObject({
      matched: true,
      dieu: '56',
      khoan: '2',
      diem: 'a',
      exists: false,
      reason: 'diem_khong_ton_tai',
      available_khoan: ['1', '2', '3', '4', '5'],
      available_diem: [],
    });
    expect(rK2Da.signals).toMatchObject({ status: 'reference_not_found', confidence: 'low' });
    expect(rK2Da.chunks[0].chunk_key).toBe('95-2025-QH15#d56#k2');
  });
});

// --- DB integration tests (chỉ chạy khi ELIB_RUN_DB_TESTS=1 & TEST_DATABASE_URL / DATABASE_URL) ---
const hasDb = !!(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL) && process.env.ELIB_RUN_DB_TESTS === '1';

const FIXTURE_PROD_MD = `---
so_hieu: "TEST/8801/NĐ-CP"
fixture: true
loai_van_ban: "Nghị định"
ten_van_ban: "Nghị định thử nghiệm truy xuất"
ten_ngan: "Nghị định thử nghiệm truy xuất"
ngay_ban_hanh: "2026-01-01"
trang_thai: "con_hieu_luc"
bi_danh:
  - "NĐ thử nghiệm 8801"
---

# Nghị định TEST/8801/NĐ-CP — Nghị định thử nghiệm truy xuất

## Chương I. Quy định chung

### Điều 1. Phạm vi áp dụng [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 1

1. Quy định về tín hiệu đường sắt và kiểm định đầu máy.
2. Yêu cầu kỹ thuật đặc thù:
a) Bảo đảm an toàn chạy tàu;
b) Bảo đảm liên thông hệ thống tín hiệu;
c) Kiểm tra định kỳ phanh hãm.

### Điều 3a. Quy hoạch ga liên vận [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 3a

1. Ga liên vận quốc tế do Bộ Xây dựng phê duyệt quy hoạch chi tiết.

### Điều 56. Sửa đổi quy định liên quan [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56

#### Khoản 1 – Điều 56 [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56 – Khoản 1

1. (được bãi bỏ)

#### Khoản 2 – Điều 56 [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56 – Khoản 2

2. Sửa đổi biểu phí đường sắt (không có điểm con).

#### Khoản 3 – Điều 56 [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56 – Khoản 3

3. Sửa đổi định giá dịch vụ điều hành:
a) Đường sắt quốc gia do Bộ Xây dựng định giá tối đa;
b) Đường sắt địa phương do UBND cấp tỉnh định giá tối đa.

#### Khoản 4 – Điều 56 [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56 – Khoản 4

4. Quy định liên quan đất đai.

#### Khoản 5 – Điều 56 [TEST/8801/NĐ-CP]
Ngữ cảnh: Nghị định thử nghiệm truy xuất – Chương I – Điều 56 – Khoản 5

5. Quy định liên quan xây dựng.
`;

const FIXTURE_DEV_MD = `---
so_hieu: "TEST/8802/NĐ-CP"
fixture: true
dev_only: true
loai_van_ban: "Nghị định"
ten_van_ban: "Nghị định dev only thử nghiệm"
ten_ngan: "Nghị định dev only 8802"
ngay_ban_hanh: "2026-01-01"
trang_thai: "con_hieu_luc"
---

# Nghị định TEST/8802/NĐ-CP — Nghị định dev only thử nghiệm

### Điều 77. Bí mật thử nghiệm nội bộ [TEST/8802/NĐ-CP]
Ngữ cảnh: Nghị định dev only 8802 – Điều 77

1. Nội dung chỉ dùng trong môi trường phát triển với từ khóa độc nhất xyzdevsecret8802.
`;

describe.skipIf(!hasDb)('L2.3 Retrieve tích hợp trên PostgreSQL thật (pgvector + FTS ts_stat)', () => {
  it('truy xuất direct, hybrid, DF filtering, exists=false và chặn dev_only trong production trên Postgres thật', async () => {
    const { createPool } = await import('../src/db.js');
    const { assertSafeTestDatabase, resolveTestDatabaseUrl } = await import('../src/legal/db-safety.js');
    const dbUrl = resolveTestDatabaseUrl()!;
    const pool = createPool(dbUrl);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'elib-legal-ret-db-'));
    tempDirs.push(tmp);
    const prodFile = path.join(tmp, 'TEST-8801-ND-CP.md');
    const devFile = path.join(tmp, 'TEST-8802-ND-CP.md');
    await writeFile(prodFile, FIXTURE_PROD_MD, 'utf8');
    await writeFile(devFile, FIXTURE_DEV_MD, 'utf8');

    const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);
    try {
      await assertSafeTestDatabase(pool, dbUrl);
      await ingestLegalMarkdownFile(pool, embedder, prodFile, {
        allowTestFixtures: true,
        rebuild: true,
      });
      await ingestLegalMarkdownFile(pool, embedder, devFile, {
        allowTestFixtures: true,
        dev: true,
        rebuild: true,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
      });

      clearDocumentFrequencyCache();

      // 1) Direct ref Điều 3a + tên văn bản (không dấu)
      const rDirect = await retrieveLegal('dieu 3a nd thu nghiem 8801', {
        pool,
        embedder,
        explain: true,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rDirect.direct).toMatchObject({
        matched: true,
        dieu: '3a',
        so_hieu: 'TEST/8801/NĐ-CP',
        exists: true,
      });
      expect(rDirect.chunks[0].chunk_key).toBe('TEST-8801-ND-CP#d3a');
      expect(rDirect.chunks[0].source).toBe('direct');
      expect(rDirect.signals.status).toBe('ok');
      expect(rDirect.signals.confidence).toBe('high');

      // 2) Direct ref Khoản/Điểm tồn tại & không tồn tại
      const rDiemOk = await retrieveLegal('điểm c khoản 2 điều 1 NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rDiemOk.direct.exists).toBe(true);
      expect(rDiemOk.signals.status).toBe('ok');
      expect(rDiemOk.signals.confidence).toBe('high');

      const rKhoanMiss = await retrieveLegal('Điều 1 khoản 9 NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rKhoanMiss.direct).toMatchObject({
        matched: true,
        dieu: '1',
        khoan: '9',
        exists: false,
        reason: 'khoan_khong_ton_tai',
      });
      expect(rKhoanMiss.chunks[0].chunk_key).toBe('TEST-8801-ND-CP#d1');
      expect(rKhoanMiss.signals.status).toBe('reference_not_found');
      expect(rKhoanMiss.signals.confidence).toBe('low');

      const rDieuMiss = await retrieveLegal('Điều 999 NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rDieuMiss.direct).toMatchObject({
        matched: true,
        dieu: '999',
        exists: false,
        reason: 'dieu_khong_ton_tai',
      });
      expect(rDieuMiss.chunks.every((c) => c.source === 'hybrid')).toBe(true);
      expect(rDieuMiss.signals.status).toBe('reference_not_found');
      expect(rDieuMiss.signals.confidence).toBe('low');

      // 3) FTS thật trên Postgres với câu dài + kiểm tra LEGAL_FTS_RANK_NORM (0, 1, 2)
      const rFts = await retrieveLegal('Kiểm tra định kỳ phanh hãm và tín hiệu đường sắt ở ga liên vận', {
        pool,
        embedder,
        explain: true,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0', LEGAL_FTS_RANK_NORM: '1' },
      });
      expect(rFts.signals.ftsHitTokens).toBeGreaterThan(0);
      expect(rFts.explain?.ftsRankNorm).toBe(1);
      expect(rFts.chunks.some((c) => c.chunk_key === 'TEST-8801-ND-CP#d1')).toBe(true);

      const rFts2 = await retrieveLegal('Kiểm tra định kỳ phanh hãm và tín hiệu đường sắt ở ga liên vận', {
        pool,
        embedder,
        explain: true,
        ftsRankNorm: 2,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rFts2.explain?.ftsRankNorm).toBe(2);
      expect(rFts2.chunks.length).toBeGreaterThan(0);

      // 4) dev_only=true bị ẩn khi NODE_ENV=production kể cả khi ELIB_ALLOW_DEV_ONLY=1
      clearDocumentFrequencyCache();
      const rProdBlocked = await retrieveLegal('Điều 77 Nghị định dev only 8802 xyzdevsecret8802', {
        pool,
        embedder,
        env: { NODE_ENV: 'production', ELIB_ALLOW_DEV_ONLY: '1' },
      });
      expect(rProdBlocked.chunks.some((c) => c.so_hieu === 'TEST/8802/NĐ-CP')).toBe(false);
      expect(rProdBlocked.direct.exists).toBe(false);

      // Nhưng khi NODE_ENV=development + ELIB_ALLOW_DEV_ONLY=1 thì thấy được
      clearDocumentFrequencyCache();
      const rDevAllowed = await retrieveLegal('Điều 77 Nghị định dev only 8802', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
      });
      expect(rDevAllowed.direct.exists).toBe(true);
      expect(rDevAllowed.chunks[0].chunk_key).toBe('TEST-8802-ND-CP#d77');

      // 5) Step 0b: Direct shortcut trên Điều 56 đã tách thành 5 Khoản trên PostgreSQL thật
      const rSplitK3 = await retrieveLegal('Khoản 3 Điều 56 NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rSplitK3.direct).toMatchObject({ matched: true, dieu: '56', khoan: '3', exists: true });
      expect(rSplitK3.chunks[0].chunk_key).toBe('TEST-8801-ND-CP#d56#k3');

      const rSplitK9 = await retrieveLegal('Khoản 9 Điều 56 NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rSplitK9.direct).toMatchObject({
        matched: true,
        dieu: '56',
        khoan: '9',
        exists: false,
        reason: 'khoan_khong_ton_tai',
        available_khoan: ['1', '2', '3', '4', '5'],
      });
      expect(rSplitK9.signals).toMatchObject({ status: 'reference_not_found', confidence: 'low' });

      const rSplitK2Da = await retrieveLegal('Điều 56 khoản 2 điểm a NĐ thử nghiệm 8801', {
        pool,
        embedder,
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '0' },
      });
      expect(rSplitK2Da.direct).toMatchObject({
        matched: true,
        dieu: '56',
        khoan: '2',
        diem: 'a',
        exists: false,
        reason: 'diem_khong_ton_tai',
        available_diem: [],
      });
      expect(rSplitK2Da.chunks[0].chunk_key).toBe('TEST-8801-ND-CP#d56#k2');
    } finally {
      await pool.query("DELETE FROM legal_documents WHERE so_hieu IN ('TEST/8801/NĐ-CP', 'TEST/8802/NĐ-CP')");
      await pool.end();
    }
  });
});
