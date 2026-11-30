import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  assertEmbeddingColumnDimMatches,
  ChunkTokenLimitError,
  DEFAULT_LEGAL_EMBED_DIM,
  DeterministicFakeEmbedder,
  GeminiEmbedder,
  l2Normalize,
} from '../src/legal/embeddings.js';
import {
  applySkipLevels,
  enforceTokenLimitsWithAutoSplit,
  extractCauTruc,
  ingestLegalMarkdownFile,
  ingestLegalTarget,
  parseLegalMarkdown,
  parseSkipLevelsArg,
  soHieuToSlug,
  validateClaim,
  type CauTrucMap,
  type LegalDbClient,
  type LegalDbPool,
} from '../src/legal/ingest.js';
import { parseLegalBackfillArgs } from '../src/scripts/backfill-legal.js';

interface StoredDoc {
  id: number;
  so_hieu: string;
  dev_only: boolean;
  md_sha256: string;
  embed_model: string;
}

interface StoredChunk {
  document_id: number;
  chunk_key: string;
  position: number;
  level: string;
  heading_path: string;
  content: string;
  embed_text: string;
  flags: string[];
  cau_truc: CauTrucMap;
  embedding: string;
}

/**
 * In-memory transactional mock DB (hỗ trợ BEGIN/COMMIT/ROLLBACK, upsert legal_documents,
 * delete+insert legal_chunks) để test idempotency, rebuild và transaction không cần Docker.
 */
class InMemoryLegalDb implements LegalDbPool {
  public docs = new Map<string, StoredDoc>();
  public chunks: StoredChunk[] = [];
  public nextDocId = 1;
  public transactionsCommitted = 0;

  private runQuery(
    sql: string,
    params: unknown[] = [],
    state: { docs: Map<string, StoredDoc>; chunks: StoredChunk[] }
  ): { rows: Record<string, unknown>[]; rowCount: number } {
    const q = sql.trim();

    if (/^SELECT id, md_sha256, embed_model FROM legal_documents WHERE so_hieu = \$1/i.test(q)) {
      const doc = state.docs.get(String(params[0]));
      return doc
        ? { rows: [{ id: doc.id, md_sha256: doc.md_sha256, embed_model: doc.embed_model }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (/^INSERT INTO legal_documents/i.test(q)) {
      const soHieu = String(params[0]);
      const devOnly = Boolean(params[12]);
      const mdSha256 = String(params[13]);
      const embedModel = String(params[14]);
      const existing = state.docs.get(soHieu);
      const id = existing ? existing.id : this.nextDocId++;
      state.docs.set(soHieu, { id, so_hieu: soHieu, dev_only: devOnly, md_sha256: mdSha256, embed_model: embedModel });
      return { rows: [{ id }], rowCount: 1 };
    }

    if (/^DELETE FROM legal_chunks WHERE document_id = \$1/i.test(q)) {
      const docId = Number(params[0]);
      const before = state.chunks.length;
      state.chunks = state.chunks.filter((c) => c.document_id !== docId);
      return { rows: [], rowCount: before - state.chunks.length };
    }

    if (/^INSERT INTO legal_chunks/i.test(q)) {
      state.chunks.push({
        document_id: Number(params[0]),
        chunk_key: String(params[1]),
        position: Number(params[2]),
        level: String(params[3]),
        heading_path: String(params[10]),
        content: String(params[11]),
        embed_text: String(params[12]),
        flags: Array.isArray(params[14]) ? (params[14] as string[]) : [],
        cau_truc: typeof params[15] === 'string' ? (JSON.parse(params[15]) as CauTrucMap) : {},
        embedding: String(params[16]),
      });
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }

  async query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }> {
    const res = this.runQuery(text, values, { docs: this.docs, chunks: this.chunks });
    return { rows: res.rows as R[], rowCount: res.rowCount };
  }

  async connect(): Promise<LegalDbClient> {
    let txState: { docs: Map<string, StoredDoc>; chunks: StoredChunk[] } | null = null;
    const self = this;
    return {
      async query<R = Record<string, unknown>>(text: string, values?: unknown[]) {
        const trimmed = text.trim().toUpperCase();
        if (trimmed === 'BEGIN') {
          txState = {
            docs: new Map(self.docs),
            chunks: self.chunks.slice(),
          };
          return { rows: [] as R[], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          if (txState) {
            self.docs = txState.docs;
            self.chunks = txState.chunks;
            self.transactionsCommitted += 1;
            txState = null;
          }
          return { rows: [] as R[], rowCount: 0 };
        }
        if (trimmed === 'ROLLBACK') {
          txState = null;
          return { rows: [] as R[], rowCount: 0 };
        }
        const target = txState ?? { docs: self.docs, chunks: self.chunks };
        const res = self.runQuery(text, values, target);
        return { rows: res.rows as R[], rowCount: res.rowCount };
      },
      release() {
        txState = null;
      },
    };
  }
}

const SAMPLE_TEST_MD = `---
so_hieu: "TEST/0000/NĐ-CP"
fixture: true
loai_van_ban: "Nghị định"
ten_van_ban: "Quy định chi tiết kiểm thử đường sắt"
ten_ngan: "Nghị định kiểm thử Đường sắt"
ban_hop_nhat: "TEST/0000/VBHN-VPQH"
co_quan_ban_hanh: "Chính phủ"
ngay_ban_hanh: "2026-01-01"
ngay_hieu_luc: "2026-02-01"
trang_thai: "con_hieu_luc"
sua_doi_van_ban:
  - "06/2017/QH14"
bi_danh: ["NĐ Kiểm thử", "NĐ TEST 0000"]
nguon: "https://example.invalid/test"
---

# Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP — Quy định chi tiết kiểm thử đường sắt

## Văn bản hợp nhất – nguồn sửa đổi

Nghị định kiểm thử số TEST/0000/NĐ-CP được sửa đổi, bổ sung bởi:

1. Nghị định sửa đổi số TEST/0001/NĐ-CP.

## Căn cứ ban hành

Căn cứ Hiến pháp nước Cộng hòa xã hội chủ nghĩa Việt Nam;

Chính phủ ban hành Nghị định kiểm thử[1].

Chú thích: [1] Chú thích căn cứ ban hành của bản hợp nhất kiểm thử.

## Chương I. NHỮNG QUY ĐỊNH CHUNG

## Chương I – Mục 1. Phạm vi áp dụng

### Điều 3a. Quy định bổ sung về kết cấu hạ tầng [TEST/0000/NĐ-CP]
Ngữ cảnh: DÒNG NGỮ CẢNH CỐ TÌNH SAI ĐỂ KIỂM TRA KHÔNG PHỤ THUỘC NGỮ CẢNH

1. Khoản thứ nhất có dòng trống chen giữa với khoản thứ hai[2].


2. Khoản thứ hai sau nhiều dòng trống:

a) Điểm a của khoản hai;


đ) Điểm đ của khoản hai sau dòng trống.

Chú thích: [2] Chú thích [2] đi kèm cùng chunk Điều 3a.

### Điều 4. Điều dài tách theo Khoản và Điểm [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4

#### Khoản 1 – Điều 4 [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4 – Khoản 1

1. Khoản một được tách riêng và có các điểm:

##### Điểm a – Khoản 1 – Điều 4 [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4 – Khoản 1 – Điểm a

a) Nội dung điểm a dài cần tách thành chunk mức điểm.

##### Điểm đ – Khoản 1 – Điều 4 [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4 – Khoản 1 – Điểm đ

đ) Nội dung điểm đ có chữ đ tiếng Việt.

#### Khoản 2 – Điều 4 [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4 – Khoản 2

2. Khoản hai nguyên khối không tách điểm.

## Chương II. SỬA ĐỔI LUẬT LIÊN QUAN

### Điều 5. Sửa đổi, bổ sung một số điều của Luật Phí và lệ phí [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương II – Điều 5

1. Sửa đổi, bổ sung Điều 10 của Luật Phí và lệ phí số 97/2015/QH13 như sau:

> “Điều 10. Quy định trích dẫn sửa đổi
>
> 1. Khoản một nằm trong blockquote KHÔNG được tạo chunk #k1.
>
> 2. Khoản hai nằm trong blockquote KHÔNG được tạo chunk #k2.”

2. Sửa đổi, bổ sung tiểu mục 3 Phụ lục số 01 của Luật Phí và lệ phí như sau:

<!-- bang-khong-co-tieu-de trang 32 -->
|   |   |   |
| --- | --- | --- |
| 3 | Phí thuộc lĩnh vực đường sắt |  |
| 3.1 | Phí sử dụng kết cấu hạ tầng đường sắt | Bộ Tài chính |

## PHỤ LỤC I. DANH MỤC HẠNG MỤC KIỂM THỬ

### Phụ lục I [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Phụ lục I

| STT | Hạng mục | Ghi chú |
| --- | --- | --- |
| 1 | Tuyến thử nghiệm | Áp dụng chung |
`;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('L2.2 Parser — parseLegalMarkdown & soHieuToSlug', () => {
  it('chuyển đổi so_hieu sang ASCII slug đúng chuẩn SPEC.md', () => {
    expect(soHieuToSlug('95/2025/QH15')).toBe('95-2025-QH15');
    expect(soHieuToSlug('67/2026/NĐ-CP')).toBe('67-2026-ND-CP');
    expect(soHieuToSlug('TEST/0000/NĐ-CP')).toBe('TEST-0000-ND-CP');
  });

  it('parse đúng Điều 3a, Điều dài tách Khoản/Điểm, Phụ lục, Căn cứ, bảng, blockquote, chú thích và dòng trống', () => {
    const parsed = parseLegalMarkdown(SAMPLE_TEST_MD, { allowTestFixtures: true });

    expect(parsed.frontmatter.so_hieu).toBe('TEST/0000/NĐ-CP');
    expect(parsed.frontmatter.ten_ngan).toBe('Nghị định kiểm thử Đường sắt');
    expect(parsed.frontmatter.sua_doi_van_ban).toEqual(['06/2017/QH14']);
    expect(parsed.frontmatter.bi_danh).toEqual(['NĐ Kiểm thử', 'NĐ TEST 0000']);

    const byKey = new Map(parsed.chunks.map((c) => [c.chunkKey, c]));

    // 1. Kiểm tra chunk_key & level counts
    expect(Array.from(byKey.keys())).toEqual([
      'TEST-0000-ND-CP#hn',
      'TEST-0000-ND-CP#cc',
      'TEST-0000-ND-CP#d3a',
      'TEST-0000-ND-CP#d4#k1',
      'TEST-0000-ND-CP#d4#k1#pa',
      'TEST-0000-ND-CP#d4#k1#pđ',
      'TEST-0000-ND-CP#d4#k2',
      'TEST-0000-ND-CP#d5',
      'TEST-0000-ND-CP#plI',
    ]);
    expect(parsed.levelCounts).toEqual({
      can_cu: 2,
      dieu: 2,
      khoan: 2,
      diem: 2,
      phu_luc: 1,
    });

    // 2. Điều 3a: heading_path dựng từ FRONTMATTER + heading (KHÔNG phụ thuộc dòng Ngữ cảnh bị sửa sai!)
    const d3a = byKey.get('TEST-0000-ND-CP#d3a')!;
    expect(d3a.headingPath).toBe('Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 3a');
    expect(d3a.embedText).toBe(`${d3a.headingPath}\n${d3a.content}`);
    expect(d3a.content).not.toContain('DÒNG NGỮ CẢNH CỐ TÌNH SAI');
    expect(d3a.content).toContain('[2]');
    expect(d3a.content).toContain('Chú thích: [2] Chú thích [2] đi kèm cùng chunk Điều 3a.');
    expect(d3a.flags).toContain('co_chu_thich');
    // Chịu được dòng trống chen giữa Khoản 1, 2 và Điểm a, đ
    expect(d3a.detectedKhoanNumbers).toEqual(['1', '2']);
    expect(d3a.detectedDiemLetters).toEqual(['a', 'đ']);

    // 3. Điều 4 tách #### Khoản và ##### Điểm
    const d4k1pD = byKey.get('TEST-0000-ND-CP#d4#k1#pđ')!;
    expect(d4k1pD.level).toBe('diem');
    expect(d4k1pD.chuong).toBe('Chương I');
    expect(d4k1pD.muc).toBe('Mục 1');
    expect(d4k1pD.dieuSo).toBe('4');
    expect(d4k1pD.khoanSo).toBe('1');
    expect(d4k1pD.diem).toBe('đ');
    expect(d4k1pD.headingPath).toBe(
      'Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 4 – Khoản 1 – Điểm đ'
    );

    // 4. Điều 5: blockquote Khoản KHÔNG tạo #d5#k1/#d5#k2; bảng không tiêu đề bỏ HTML comment + gắn flag
    const d5 = byKey.get('TEST-0000-ND-CP#d5')!;
    expect(byKey.has('TEST-0000-ND-CP#d5#k1')).toBe(false);
    expect(byKey.has('TEST-0000-ND-CP#d5#k2')).toBe(false);
    expect(d5.detectedKhoanNumbers).toEqual(['1', '2']); // chỉ 2 khoản ngoài blockquote, KHÔNG đếm > 1., > 2.
    expect(d5.content).not.toContain('<!--');
    expect(d5.embedText).not.toContain('<!--');
    expect(d5.content).toContain('| 3.1 | Phí sử dụng kết cấu hạ tầng đường sắt | Bộ Tài chính |');
    expect(d5.flags).toEqual(['bang', 'bang_khong_co_tieu_de', 'sua_doi_luat_khac']);

    // 5. Phụ lục I
    const plI = byKey.get('TEST-0000-ND-CP#plI')!;
    expect(plI.level).toBe('phu_luc');
    expect(plI.headingPath).toBe('Nghị định kiểm thử Đường sắt TEST/0000/NĐ-CP – Phụ lục I');
    expect(plI.flags).toContain('bang');
  });
});

describe('L2.2 Gating — từ chối TEST/fixture và dev_only đúng điều kiện', () => {
  it('từ chối fixture:true hoặc so_hieu bắt đầu TEST khi không bật allowTestFixtures', () => {
    expect(() => parseLegalMarkdown(SAMPLE_TEST_MD)).toThrow(/Từ chối ingest văn bản kiểm thử\/fixture/);

    const testWithoutFixtureFlag = SAMPLE_TEST_MD.replace('fixture: true\n', '');
    expect(() => parseLegalMarkdown(testWithoutFixtureFlag)).toThrow(/Từ chối ingest văn bản kiểm thử\/fixture/);
  });

  it('từ chối dev_only:true hoặc đường dẫn dev_normalized nếu thiếu --dev, thiếu ELIB_ALLOW_DEV_ONLY=1, hoặc NODE_ENV=production', () => {
    const devMd = SAMPLE_TEST_MD
      .replace('so_hieu: "TEST/0000/NĐ-CP"', 'so_hieu: "95/2025/QH15"')
      .replace('fixture: true', 'dev_only: true');

    // Thiếu --dev
    expect(() =>
      parseLegalMarkdown(devMd, { dev: false, env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' } })
    ).toThrow(/thiếu cờ --dev/);

    // Có --dev nhưng thiếu ELIB_ALLOW_DEV_ONLY=1
    expect(() =>
      parseLegalMarkdown(devMd, { dev: true, env: { ELIB_ALLOW_DEV_ONLY: '0', NODE_ENV: 'development' } })
    ).toThrow(/ELIB_ALLOW_DEV_ONLY=1/);

    // Có cả --dev và ELIB_ALLOW_DEV_ONLY=1 nhưng NODE_ENV=production -> PHẢI TỪ CHỐI!
    expect(() =>
      parseLegalMarkdown(devMd, { dev: true, env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'production' } })
    ).toThrow(/NODE_ENV=production/);

    // Đủ cả 3 điều kiện -> cho phép và gắn devOnly = true
    const ok = parseLegalMarkdown(devMd, {
      dev: true,
      env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' },
    });
    expect(ok.devOnly).toBe(true);

    // File không gắn dev_only trong frontmatter nhưng nằm trong dev_normalized/ vẫn bị chặn khi thiếu cờ
    const cleanFromDevDir = devMd.replace('dev_only: true\n', '');
    expect(() =>
      parseLegalMarkdown(cleanFromDevDir, {
        dev: false,
        filePath: '/repo/tools/legalmd/data/dev_normalized/95-2025-QH15.md',
        env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' },
      })
    ).toThrow(/thiếu cờ --dev/);
  });
});

describe('L2.2 Idempotency, --rebuild, --dry-run (với Embedder giả deterministic)', () => {
  it('chạy lại cùng file không nhân đôi và không gọi lại Embedder; đổi nội dung hoặc --rebuild thay chunk trong 1 transaction', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'elib-legal-ingest-'));
    tempDirs.push(tmp);
    const mdFile = path.join(tmp, 'TEST-0000-ND-CP.md');
    await writeFile(mdFile, SAMPLE_TEST_MD, 'utf8');

    const db = new InMemoryLegalDb();
    const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

    // 0. Dry-run không ghi DB, không gọi Embedder
    const dryRes = await ingestLegalMarkdownFile(db, embedder, mdFile, {
      allowTestFixtures: true,
      dryRun: true,
    });
    expect(dryRes.status).toBe('dry_run');
    expect(db.docs.size).toBe(0);
    expect(db.chunks.length).toBe(0);
    expect(embedder.documentCalls).toBe(0);

    // 1. Lần nạp đầu tiên
    const first = await ingestLegalMarkdownFile(db, embedder, mdFile, {
      allowTestFixtures: true,
    });
    expect(first.status).toBe('ingested');
    expect(first.chunkCount).toBe(9);
    expect(db.docs.size).toBe(1);
    expect(db.chunks.length).toBe(9);
    expect(embedder.documentCalls).toBe(1);
    expect(db.transactionsCommitted).toBe(1);

    // 2. Chạy lại cùng file -> bỏ qua (idempotent theo md_sha256), không nhân đôi, không gọi Embedder
    const second = await ingestLegalMarkdownFile(db, embedder, mdFile, {
      allowTestFixtures: true,
    });
    expect(second.status).toBe('skipped');
    expect(db.chunks.length).toBe(9);
    expect(embedder.documentCalls).toBe(1);
    expect(db.transactionsCommitted).toBe(1);

    // 3. Chạy --rebuild trên cùng file -> bắt buộc tạo lại embeddings và thay chunk (vẫn đúng 9 chunk)
    const rebuilt = await ingestLegalMarkdownFile(db, embedder, mdFile, {
      allowTestFixtures: true,
      rebuild: true,
    });
    expect(rebuilt.status).toBe('updated');
    expect(db.chunks.length).toBe(9);
    expect(embedder.documentCalls).toBe(2);
    expect(db.transactionsCommitted).toBe(2);

    // 4. Sửa nội dung file -> md_sha256 đổi -> xóa chunk cũ và tạo mới
    const updatedMd = SAMPLE_TEST_MD.replace(
      'Nội dung điểm đ có chữ đ tiếng Việt.',
      'Nội dung điểm đ đã cập nhật nội dung mới.'
    );
    await writeFile(mdFile, updatedMd, 'utf8');
    const updated = await ingestLegalMarkdownFile(db, embedder, mdFile, {
      allowTestFixtures: true,
    });
    expect(updated.status).toBe('updated');
    expect(db.chunks.length).toBe(9);
    expect(embedder.documentCalls).toBe(3);
    const updatedChunk = db.chunks.find((c) => c.chunk_key === 'TEST-0000-ND-CP#d4#k1#pđ')!;
    expect(updatedChunk.content).toContain('đã cập nhật nội dung mới.');
  });

  it('parseLegalBackfillArgs nhận diện đúng thư mục và các cờ CLI', () => {
    expect(parseLegalBackfillArgs(['tools/legalmd/data/dev_normalized', '--dev', '--dry-run', '--rebuild'])).toEqual({
      targetPath: 'tools/legalmd/data/dev_normalized',
      dev: true,
      dryRun: true,
      rebuild: true,
      fakeEmbedder: false,
      skipLevels: [],
    });
  });
});

describe('L2.2 GeminiEmbedder & kiểm tra dim cột vector', () => {
  it('gọi đúng endpoint v1beta batchEmbedContents/embedContent, header x-goog-api-key, taskType, outputDimensionality, retry 429 và L2 normalize', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    let attempt = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, headers, body });
      attempt += 1;

      // Mô phỏng HTTP 429 ở lần gọi đầu tiên để kiểm tra retry backoff
      if (attempt === 1) {
        return new Response('rate limit exceeded', {
          status: 429,
          headers: { 'retry-after': '0.01' },
        });
      }

      if (url.endsWith(':countTokens')) {
        return new Response(
          JSON.stringify({ totalTokens: 12 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.endsWith(':batchEmbedContents')) {
        const reqs = (body as { requests: unknown[] }).requests;
        return new Response(
          JSON.stringify({
            embeddings: reqs.map((_, i) => ({ values: [3 + i, 4, 0, 0] })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({ embedding: { values: [0, 3, 4, 0] } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const sleepLog: number[] = [];
    const embedder = new GeminiEmbedder({
      apiKey: 'dummy-test-key',
      model: 'gemini-embedding-001',
      dim: 4,
      maxTokens: 2048,
      batchSize: 2,
      rpm: 6000,
      baseDelayMs: 10,
      fetchImpl: fakeFetch,
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
    });

    const docVecs = await embedder.embedDocuments(['doc1', 'doc2', 'doc3'], ['k1', 'k2', 'k3']);
    expect(docVecs).toHaveLength(3);
    const countCalls = calls.filter((c) => c.url.endsWith(':countTokens'));
    const batchCalls = calls.filter((c) => c.url.endsWith(':batchEmbedContents'));
    // Lần 1 gọi countTokens bị 429 -> retry -> tổng 4 lần countTokens cho 3 text, + 2 lần batchEmbedContents
    expect(countCalls.length).toBe(4);
    expect(batchCalls.length).toBe(2);
    expect(sleepLog.length).toBeGreaterThanOrEqual(1);
    expect(batchCalls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents'
    );
    expect(batchCalls[0].headers['x-goog-api-key']).toBe('dummy-test-key');
    const firstReq = (batchCalls[0].body as { requests: Array<Record<string, unknown>> }).requests[0];
    expect(firstReq.model).toBe('models/gemini-embedding-001');
    expect(firstReq.taskType).toBe('RETRIEVAL_DOCUMENT');
    expect(firstReq.outputDimensionality).toBe(4);
    // Kiểm tra chuẩn hóa L2: [3, 4, 0, 0] -> [0.6, 0.8, 0, 0]
    expect(docVecs[0][0]).toBeCloseTo(0.6, 6);
    expect(docVecs[0][1]).toBeCloseTo(0.8, 6);

    const qVec = await embedder.embedQuery('Luật Đường sắt quy định gì?');
    const queryCalls = calls.filter((c) => c.url.endsWith(':embedContent'));
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent'
    );
    expect((queryCalls[0].body as Record<string, unknown>).taskType).toBe('RETRIEVAL_QUERY');
    expect(qVec).toEqual(l2Normalize([0, 3, 4, 0]));
  });

  it('embedDocuments ném ChunkTokenLimitError kèm chunk_key & số token khi vượt giới hạn (không cắt ngầm), và countTokens fallback khi 404', async () => {
    // 1. Model hỗ trợ countTokens và trả vượt giới hạn -> ném ChunkTokenLimitError
    const overEmbedder = new GeminiEmbedder({
      apiKey: 'dummy',
      model: 'gemini-embedding-001',
      dim: 4,
      maxTokens: 100,
      fetchImpl: async () =>
        new Response(JSON.stringify({ totalTokens: 150 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      sleepImpl: async () => undefined,
    });
    await expect(
      overEmbedder.embedDocuments(['văn bản vượt giới hạn'], ['95-2025-QH15#d56'])
    ).rejects.toThrow(ChunkTokenLimitError);
    await expect(
      overEmbedder.embedDocuments(['văn bản vượt giới hạn'], ['95-2025-QH15#d56'])
    ).rejects.toThrow(/95-2025-QH15#d56.*150.*100/);

    // 2. Endpoint :countTokens trả 404 -> fallback sang ước lượng + biên an toàn và ghi rõ lý do
    const fallbackEmbedder = new GeminiEmbedder({
      apiKey: 'dummy',
      model: 'custom-embed-no-count',
      dim: 4,
      maxTokens: 2048,
      fetchImpl: async () => new Response('Method countTokens not supported', { status: 404 }),
      sleepImpl: async () => undefined,
    });
    const estCounts = await fallbackEmbedder.countTokens(['Xin chào Luật Đường sắt']);
    expect(fallbackEmbedder.countTokensSupported).toBe(false);
    expect(fallbackEmbedder.countTokensFallbackReason).toContain('custom-embed-no-count');
    expect(estCounts[0]).toBeGreaterThan(0);
  });

  it('assertEmbeddingColumnDimMatches phát hiện lệch số chiều vector lúc khởi động', async () => {
    const okDb = {
      async query<R = Record<string, unknown>>() {
        return { rows: [{ col_type: 'vector(768)' }] as R[], rowCount: 1 };
      },
    };
    expect(await assertEmbeddingColumnDimMatches(okDb, 768)).toBe(768);

    const mismatchDb = {
      async query<R = Record<string, unknown>>() {
        return { rows: [{ col_type: 'vector(1536)' }] as R[], rowCount: 1 };
      },
    };
    await expect(assertEmbeddingColumnDimMatches(mismatchDb, 768)).rejects.toThrow(/Lệch số chiều vector/);
  });

  it('tái sử dụng cache đĩa theo hash nội dung khi batch sau gặp HTTP 429 và chạy lại', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'elib-legal-embed-cache-'));
    tempDirs.push(cacheDir);

    const batchRequestsFirstRun: string[][] = [];
    let failSecondBatch = true;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith(':countTokens')) {
        return new Response(JSON.stringify({ totalTokens: 10 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith(':batchEmbedContents')) {
        const reqs = body.requests as Array<{ content: { parts: Array<{ text: string }> } }>;
        const batchTexts = reqs.map((r) => r.content.parts[0].text);
        batchRequestsFirstRun.push(batchTexts);
        if (failSecondBatch && batchRequestsFirstRun.length === 2) {
          return new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            embeddings: batchTexts.map((t) =>
              t === 'docA' ? { values: [3, 4, 0, 0] } : t === 'docB' ? { values: [0, 3, 4, 0] } : { values: [0, 0, 3, 4] }
            ),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected endpoint: ${url}`);
    };

    const embedder1 = new GeminiEmbedder({
      apiKey: 'dummy',
      model: 'gemini-embedding-001',
      dim: 4,
      maxTokens: 2048,
      batchSize: 2,
      rpm: 6000,
      maxRetries: 0,
      cacheDir,
      fetchImpl: fakeFetch,
      sleepImpl: async () => undefined,
    });

    await expect(embedder1.embedDocuments(['docA', 'docB', 'docC'], ['k1', 'k2', 'k3'])).rejects.toThrow(/429/);
    expect(batchRequestsFirstRun).toEqual([['docA', 'docB'], ['docC']]);

    // Chạy lại với cache cũ: batch 1 phải hit cache, chỉ gọi batchEmbedContents đúng 1 lần cho ['docC']
    failSecondBatch = false;
    const batchRequestsSecondRun: string[][] = [];
    const embedder2 = new GeminiEmbedder({
      apiKey: 'dummy',
      model: 'gemini-embedding-001',
      dim: 4,
      maxTokens: 2048,
      batchSize: 2,
      rpm: 6000,
      maxRetries: 0,
      cacheDir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url.endsWith(':countTokens')) {
          return new Response(JSON.stringify({ totalTokens: 10 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const reqs = body.requests as Array<{ content: { parts: Array<{ text: string }> } }>;
        const batchTexts = reqs.map((r) => r.content.parts[0].text);
        batchRequestsSecondRun.push(batchTexts);
        return new Response(
          JSON.stringify({
            embeddings: batchTexts.map(() => ({ values: [0, 0, 3, 4] })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
      sleepImpl: async () => undefined,
    });

    const vecs = await embedder2.embedDocuments(['docA', 'docB', 'docC'], ['k1', 'k2', 'k3']);
    expect(batchRequestsSecondRun).toEqual([['docC']]);
    expect(embedder2.lastEmbedCacheStats).toEqual({ hits: 2, misses: 1, cacheDir });
    expect(vecs[0]).toEqual(l2Normalize([3, 4, 0, 0]));
    expect(vecs[1]).toEqual(l2Normalize([0, 3, 4, 0]));
    expect(vecs[2]).toEqual(l2Normalize([0, 0, 3, 4]));
  });
});

const REAL_DEV_95_PATH = path.resolve(
  process.cwd(),
  'tools',
  'legalmd',
  'data',
  'dev_normalized',
  '95-2025-QH15.md'
);

describe.skipIf(!existsSync(REAL_DEV_95_PATH))(
  'L2.2 Kiểm chứng trên bản dev_normalized thật của 95/2025/QH15',
  () => {
    it('đếm đúng 59 Điều + 4 can_cu (gồm #hn, #cc và 2 chú thích cấp Chương/Mục), gắn đủ flag cho Điều 9 và Điều 56, nạp idempotent với FakeEmbedder', async () => {
      const db = new InMemoryLegalDb();
      const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

      const results = await ingestLegalTarget(db, embedder, REAL_DEV_95_PATH, {
        dev: true,
        env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' },
      });
      expect(results).toHaveLength(1);
      const res = results[0];
      expect(res.soHieu).toBe('95/2025/QH15');
      expect(res.devOnly).toBe(true);
      expect(res.status).toBe('ingested');
      expect(res.levelCounts).toEqual({
        dieu: 58,
        khoan: 5,
        diem: 0,
        phu_luc: 0,
        can_cu: 4,
      });
      expect(res.chunkCount).toBe(67);
      // Mọi chunk đều nằm gọn dưới giới hạn 2040 token của gemini-embedding-001
      expect(Math.max(...res.parsed.chunks.map((c) => c.tokenCount))).toBeLessThanOrEqual(2040);

      const byKey = new Map(res.parsed.chunks.map((c) => [c.chunkKey, c]));

      // Điều 9: có chú thích [2] và cau_truc 2 khoản không điểm
      const d9 = byKey.get('95-2025-QH15#d9')!;
      expect(d9.headingPath).toBe('Luật Đường sắt 95/2025/QH15 – Chương I – Điều 9');
      expect(d9.flags).toContain('co_chu_thich');
      expect(d9.content).toContain('[2]');
      expect(d9.content).toContain('Chú thích: [2]');
      expect(d9.cauTruc).toEqual({ '1': [], '2': [] });

      // Điều 56 (đã tách theo Khoản ở ngưỡng mặc định 1100): kiểm tra từng Khoản #d56#k1..#k5
      const d56k1 = byKey.get('95-2025-QH15#d56#k1')!;
      const d56k2 = byKey.get('95-2025-QH15#d56#k2')!;
      const d56k3 = byKey.get('95-2025-QH15#d56#k3')!;
      const d56k4 = byKey.get('95-2025-QH15#d56#k4')!;
      const d56k5 = byKey.get('95-2025-QH15#d56#k5')!;
      expect(d56k1.headingPath).toBe('Luật Đường sắt 95/2025/QH15 – Chương IV – Điều 56 – Khoản 1');
      expect(d56k1.cauTruc).toEqual({ '1': [] });
      expect(d56k2.cauTruc).toEqual({ '2': [] });
      expect(d56k2.flags).toContain('bang');
      expect(d56k2.flags).toContain('bang_khong_co_tieu_de');
      expect(d56k2.content).not.toContain('<!--');
      expect(d56k2.content).toContain('|   |   |   |');
      expect(d56k3.cauTruc).toEqual({ '3': ['a', 'b', 'c'] });
      expect(d56k4.cauTruc).toEqual({ '4': ['a', 'b'] });
      expect(d56k5.cauTruc).toEqual({ '5': [] });
      expect(validateClaim(d56k1, '1')).toBe(true);
      expect(validateClaim(d56k2, '2', 'a')).toBe(false);
      expect(validateClaim(d56k3, '3', 'c')).toBe(true);
      expect(validateClaim(d56k4, '4', 'c')).toBe(false);

      // Chú thích cấp Chương/Mục có flag chu_thich_cap_chuong
      const ccChapIV = byKey.get('95-2025-QH15#cc-Chuong-IV')!;
      expect(ccChapIV.flags).toEqual(['chu_thich_cap_chuong', 'co_chu_thich']);
      const ccMuc2 = byKey.get('95-2025-QH15#cc-Chuong-II-Muc-2')!;
      expect(ccMuc2.flags).toEqual(['chu_thich_cap_chuong', 'co_chu_thich']);

      // Kiểm tra toàn bộ chunk không còn comment HTML
      for (const ch of res.parsed.chunks) {
        expect(ch.content).not.toContain('<!--');
        expect(ch.embedText).not.toContain('<!--');
      }

      // Chạy lại -> skipped
      const rerun = await ingestLegalTarget(db, embedder, REAL_DEV_95_PATH, {
        dev: true,
        env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' },
      });
      expect(rerun[0].status).toBe('skipped');
      expect(db.chunks.length).toBe(67);
      expect(embedder.documentCalls).toBe(1);
    });
  }
);

describe('L2.2b Phần B — cau_truc & validateClaim', () => {
  it('trích đúng cau_truc cho Điều 56 ("1.[10]"), Điểm a..d,đ,e đúng thứ tự, Điều không Khoản, blockquote bị loại trừ', () => {
    // 1. Điều kiểu Điều 56 có "1.[10] (được bãi bỏ)" + blockquote chứa "> 5. ..." và "> a) ..."
    const d56Content = [
      'Điều 56. Sửa đổi luật liên quan',
      '',
      '1.[10] (được bãi bỏ)',
      '',
      '2. Sửa đổi mục 3 như sau:',
      '',
      '|   |   |   |',
      '| --- | --- | --- |',
      '| 3 | Phí đường sắt | Bộ Tài chính |',
      '',
      '3. Sửa đổi Luật Giá:',
      '',
      'a)[11] Mục 3;',
      'b) Mục 17;',
      'c) Mục 36.',
      '',
      '4. Sửa đổi Luật Đất đai:',
      '',
      '> “a) Điểm trích dẫn trong blockquote không được vào cau_truc;',
      '> 9. Khoản trích dẫn trong blockquote không được vào cau_truc.”',
      '',
      'Chú thích: [10] Bãi bỏ theo Luật Xây dựng.',
    ].join('\n');

    expect(extractCauTruc(d56Content, { level: 'dieu' })).toEqual({
      '1': [],
      '2': [],
      '3': ['a', 'b', 'c'],
      '4': [],
    });

    // 2. Điều có đủ Điểm a, b, c, d, đ, e đúng thứ tự xuất hiện
    const fullPoints = [
      'Điều 10. Trách nhiệm',
      '1. Thực hiện các nhiệm vụ:',
      'a) Điểm a;',
      'b) Điểm b;',
      'c) Điểm c;',
      'd) Điểm d;',
      'đ) Điểm đ;',
      'e) Điểm e.',
    ].join('\n');
    const ctFull = extractCauTruc(fullPoints, { level: 'dieu' });
    expect(ctFull).toEqual({ '1': ['a', 'b', 'c', 'd', 'đ', 'e'] });
    expect(ctFull['1']).toEqual(['a', 'b', 'c', 'd', 'đ', 'e']);

    // 3. Điều không có Khoản (chỉ đoạn thường) -> {}
    const plainArticle = 'Điều 1. Phạm vi điều chỉnh\n\nLuật này quy định về hoạt động đường sắt.';
    expect(extractCauTruc(plainArticle, { level: 'dieu' })).toEqual({});

    // 4. Chunk level khoan / diem chỉ chứa phần mình có
    expect(
      extractCauTruc('2. Khoản hai gồm:\na) Điểm a;\nb) Điểm b.', { level: 'khoan', khoanSo: '2' })
    ).toEqual({ '2': ['a', 'b'] });
    expect(
      extractCauTruc('đ) Nội dung điểm đ.', { level: 'diem', khoanSo: '1', diem: 'đ' })
    ).toEqual({ '1': ['đ'] });
  });

  it('validateClaim kiểm tra đúng/sai mọi tổ hợp (có khoan, có diem, chỉ diem không khoan, DB snake_case)', () => {
    const chunkWithKhoan = {
      cau_truc: { '1': [], '2': ['a', 'b', 'c', 'd', 'đ', 'e'] } as CauTrucMap,
    };
    expect(validateClaim(chunkWithKhoan)).toBe(true);
    expect(validateClaim(chunkWithKhoan, '1')).toBe(true);
    expect(validateClaim(chunkWithKhoan, 2)).toBe(true);
    expect(validateClaim(chunkWithKhoan, '3')).toBe(false);
    expect(validateClaim(chunkWithKhoan, '2', 'đ')).toBe(true);
    expect(validateClaim(chunkWithKhoan, '2', 'Đ')).toBe(true);
    expect(validateClaim(chunkWithKhoan, '2', 'g')).toBe(false);
    expect(validateClaim(chunkWithKhoan, '1', 'a')).toBe(false);
    // Có Khoản đánh số mà chỉ truyền diem (thiếu khoan) -> PHẢI sai
    expect(validateClaim(chunkWithKhoan, undefined, 'a')).toBe(false);

    // Chunk không có Khoản nào, chỉ có Điểm trực tiếp
    const chunkDirectDiem = {
      cauTruc: extractCauTruc('Điều 7. Danh sách\na) Mục a;\nđ) Mục đ.', { level: 'dieu' }),
    };
    expect(chunkDirectDiem.cauTruc).toEqual({ '': ['a', 'đ'] });
    expect(validateClaim(chunkDirectDiem, undefined, 'a')).toBe(true);
    expect(validateClaim(chunkDirectDiem, undefined, 'đ')).toBe(true);
    expect(validateClaim(chunkDirectDiem, undefined, 'b')).toBe(false);
    expect(validateClaim(chunkDirectDiem, '1', 'a')).toBe(false);

    // Chunk Điều trơn (cau_truc = {})
    const chunkPlain = { cauTruc: {} as CauTrucMap };
    expect(validateClaim(chunkPlain)).toBe(true);
    expect(validateClaim(chunkPlain, '1')).toBe(false);
    expect(validateClaim(chunkPlain, undefined, 'a')).toBe(false);
  });
});

describe('L2.2b Phần C — Tự tách Điều vượt giới hạn token thật & FAIL nếu không tách được', () => {
  it('tự tách chunk level=dieu vượt maxTokens sang các chunk level=khoan (kèm cau_truc và phân phối chú thích)', async () => {
    const longArticleMd = `---
so_hieu: "TEST/0001/NĐ-CP"
fixture: true
loai_van_ban: "Nghị định"
ten_van_ban: "Kiểm thử tự tách theo ngưỡng token thật"
ngay_ban_hanh: "2026-01-01"
trang_thai: "con_hieu_luc"
---

# Nghị định TEST/0001/NĐ-CP — Kiểm thử tự tách

## Chương I. QUY ĐỊNH CHUNG

### Điều 1. Điều dài vượt giới hạn token thật [TEST/0001/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0001/NĐ-CP – Chương I – Điều 1

1. ${'Nội dung khoản một khá dài nhưng nằm dưới giới hạn khi tách riêng[1]. '.repeat(4)}

2. ${'Nội dung khoản hai khá dài nhưng nằm dưới giới hạn khi tách riêng. '.repeat(4)}

a) Điểm a thuộc khoản hai;

đ) Điểm đ thuộc khoản hai.

Chú thích: [1] Chú thích thuộc khoản 1.
`;

    const parsed = parseLegalMarkdown(longArticleMd, { allowTestFixtures: true });
    expect(parsed.levelCounts.dieu).toBe(1);
    expect(parsed.levelCounts.khoan).toBe(0);

    // Đặt maxTokens = 160 (nhỏ hơn tổng Điều ~250 tok, nhưng lớn hơn từng Khoản ~110 tok)
    const tightEmbedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM, 'fake-tight', 160);
    const resolved = await enforceTokenLimitsWithAutoSplit(parsed, tightEmbedder);

    expect(resolved.autoSplitArticles).toEqual(['TEST-0001-ND-CP#d1']);
    expect(resolved.parsed.levelCounts.dieu).toBe(0);
    expect(resolved.parsed.levelCounts.khoan).toBe(2);
    expect(resolved.parsed.chunks.map((c) => c.chunkKey)).toEqual([
      'TEST-0001-ND-CP#d1#k1',
      'TEST-0001-ND-CP#d1#k2',
    ]);
    // Chú thích [1] được phân phối về Khoản 1
    expect(resolved.parsed.chunks[0].content).toContain('Chú thích: [1] Chú thích thuộc khoản 1.');
    expect(resolved.parsed.chunks[0].cauTruc).toEqual({ '1': [] });
    expect(resolved.parsed.chunks[1].cauTruc).toEqual({ '2': ['a', 'đ'] });
  });

  it('FAIL rõ ràng với ChunkTokenLimitError nếu Điều vượt giới hạn nhưng không có Khoản để tách', async () => {
    const unsplittableMd = `---
so_hieu: "TEST/0002/NĐ-CP"
fixture: true
loai_van_ban: "Nghị định"
ten_van_ban: "Điều dài không có Khoản"
ngay_ban_hanh: "2026-01-01"
trang_thai: "con_hieu_luc"
---

# Nghị định TEST/0002/NĐ-CP — Điều dài không có Khoản

### Điều 1. Đoạn văn dài không có khoản [TEST/0002/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0002/NĐ-CP – Điều 1

${'Một đoạn văn bản rất dài không hề có số khoản đánh số nào để có thể tách nhỏ ra được. '.repeat(12)}
`;
    const parsed = parseLegalMarkdown(unsplittableMd, { allowTestFixtures: true });
    const tightEmbedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM, 'fake-tight', 100);
    await expect(enforceTokenLimitsWithAutoSplit(parsed, tightEmbedder)).rejects.toThrow(
      ChunkTokenLimitError
    );
    await expect(enforceTokenLimitsWithAutoSplit(parsed, tightEmbedder)).rejects.toThrow(
      /TEST-0002-ND-CP#d1.*không có Khoản/
    );
  });
});

describe('L2.6 Tùy chọn --skip-levels phu_luc & ghi nhận phu_luc_khong_nap', () => {
  it('parseLegalBackfillArgs nhận --skip-levels phu_luc, --skip-levels=phu_luc,can_cu và báo lỗi giá trị sai', () => {
    expect(parseLegalBackfillArgs(['file.md', '--dev', '--skip-levels', 'phu_luc']).skipLevels).toEqual(['phu_luc']);
    expect(parseLegalBackfillArgs(['file.md', '--skip-levels=phu_luc,can_cu,phu_luc']).skipLevels).toEqual([
      'phu_luc',
      'can_cu',
    ]);
    expect(parseSkipLevelsArg('phu_luc')).toEqual(['phu_luc']);
    expect(() => parseLegalBackfillArgs(['--skip-levels'])).toThrow(/Thiếu giá trị/);
    expect(() => parseLegalBackfillArgs(['--skip-levels', 'khong_hop_le'])).toThrow(/không hợp lệ/);
  });

  it('bỏ qua chunk phu_luc quá dài không gây ChunkTokenLimitError, đánh lại position, ghi rõ vào metadata và log', async () => {
    const hugeAppendixBody = 'Mẫu số 01 tờ trình thẩm định dự án đầu tư xây dựng có nội dung rất dài. '.repeat(80);
    const mdWithHugeAppendix = `---
so_hieu: "TEST/0217/NĐ-CP"
fixture: true
loai_van_ban: "Nghị định"
ten_van_ban: "Nghị định kiểm thử bỏ qua phụ lục"
ngay_ban_hanh: "2026-06-19"
trang_thai: "con_hieu_luc"
phu_luc_khong_nap:
  - "Phụ lục V (trang 196-201): Ảnh scan"
---

# Nghị định TEST/0217/NĐ-CP — Nghị định kiểm thử bỏ qua phụ lục

## Chương I. QUY ĐỊNH CHUNG

### Điều 1. Phạm vi điều chỉnh [TEST/0217/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0217/NĐ-CP – Chương I – Điều 1

1. Quy định chi tiết về quản lý hoạt động xây dựng.

### Điều 2. Đối tượng áp dụng [TEST/0217/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0217/NĐ-CP – Chương I – Điều 2

Nghị định này áp dụng đối với tổ chức, cá nhân có liên quan.

## PHỤ LỤC I. MẪU TỜ TRÌNH

### Phụ lục I [TEST/0217/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0217/NĐ-CP – Phụ lục I

${hugeAppendixBody}
`;

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'elib-legal-skip-'));
    tempDirs.push(tmp);
    const mdFile = path.join(tmp, 'TEST-0217-ND-CP.md');
    await writeFile(mdFile, mdWithHugeAppendix, 'utf8');

    // Không có --skip-levels phu_luc -> gặp ChunkTokenLimitError với maxTokens=200
    const db = new InMemoryLegalDb();
    const tightEmbedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM, 'fake-tight', 200);
    await expect(
      ingestLegalMarkdownFile(db, tightEmbedder, mdFile, { allowTestFixtures: true })
    ).rejects.toThrow(ChunkTokenLimitError);

    // Có --skip-levels phu_luc -> thành công, chỉ nạp 2 Điều, ghi rõ Phụ lục I vào metadata & log
    const logs: string[] = [];
    const results = await ingestLegalTarget(
      db,
      tightEmbedder,
      mdFile,
      { allowTestFixtures: true, skipLevels: ['phu_luc'] },
      (msg) => logs.push(msg)
    );

    expect(results).toHaveLength(1);
    const r = results[0];
    expect(r.status).toBe('ingested');
    expect(r.chunkCount).toBe(2);
    expect(r.levelCounts).toEqual({ dieu: 2, khoan: 0, diem: 0, phu_luc: 0, can_cu: 0 });
    expect(r.skippedLevels).toEqual(['phu_luc']);
    expect(r.skippedChunks).toHaveLength(1);
    expect(r.skippedChunks[0].chunkKey).toBe('TEST-0217-ND-CP#plI');
    expect(r.skippedChunks[0].level).toBe('phu_luc');
    expect(r.skippedChunks[0].chars).toBeGreaterThan(2000);
    expect(r.ingestMetadata.phuLucKhongNap).toHaveLength(2);
    expect(r.ingestMetadata.phuLucKhongNap[0]).toContain('Phụ lục V (trang 196-201)');
    expect(r.ingestMetadata.phuLucKhongNap[1]).toContain('TEST-0217-ND-CP#plI');

    // DB chỉ chứa 2 chunk dieu, position đánh lại 0, 1
    expect(db.chunks).toHaveLength(2);
    expect(db.chunks.map((c) => c.position)).toEqual([0, 1]);
    expect(db.chunks.every((c) => c.level === 'dieu')).toBe(true);

    // Log tường minh cả [SKIP-LEVELS] lẫn [PHU_LUC_KHONG_NAP]
    expect(logs.some((l) => l.includes('[SKIP-LEVELS]') && l.includes('TEST-0217-ND-CP#plI'))).toBe(true);
    expect(logs.some((l) => l.includes('[PHU_LUC_KHONG_NAP]') && l.includes('Phụ lục V'))).toBe(true);

    // applySkipLevels trực tiếp giữ nguyên khi skipLevels rỗng
    const parsed = parseLegalMarkdown(mdWithHugeAppendix, { allowTestFixtures: true });
    expect(applySkipLevels(parsed, []).parsed.chunks).toHaveLength(3);
  });
});

const hasDb = !!(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL) && process.env.ELIB_RUN_DB_TESTS === '1';

describe.skipIf(!hasDb)('L2.2 Ingest tích hợp trên PostgreSQL TEST riêng', () => {
  it('nạp fixture TEST vào DB test, xác nhận idempotent và --rebuild hoạt động', async () => {
    const { createPool } = await import('../src/db.js');
    const { assertSafeTestDatabase, resolveTestDatabaseUrl } = await import('../src/legal/db-safety.js');
    const dbUrl = resolveTestDatabaseUrl()!;
    const pool = createPool(dbUrl);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'elib-legal-db-'));
    tempDirs.push(tmp);
    const mdFile = path.join(tmp, 'TEST-0000-ND-CP.md');
    await writeFile(mdFile, SAMPLE_TEST_MD, 'utf8');

    const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);
    try {
      await assertSafeTestDatabase(pool, dbUrl);
      await assertEmbeddingColumnDimMatches(pool, embedder.dim);
      const r1 = await ingestLegalMarkdownFile(pool, embedder, mdFile, {
        allowTestFixtures: true,
        rebuild: true,
      });
      expect(['ingested', 'updated']).toContain(r1.status);
      const r2 = await ingestLegalMarkdownFile(pool, embedder, mdFile, {
        allowTestFixtures: true,
      });
      expect(r2.status).toBe('skipped');

      // Dọn dữ liệu fixture sau test
      await pool.query("DELETE FROM legal_documents WHERE so_hieu = 'TEST/0000/NĐ-CP'");
    } finally {
      await pool.end();
    }
  });
});

// Kiểm tra phụ trợ cho việc đọc báo cáo validate của tools/legalmd nếu tồn tại
const REAL_VALIDATE_JSON = path.resolve(
  process.cwd(),
  'tools',
  'legalmd',
  'data',
  'reports',
  '95-2025-QH15.json'
);
describe.skipIf(!existsSync(REAL_DEV_95_PATH) || !existsSync(REAL_VALIDATE_JSON))(
  'L2.2 Đối chiếu số Điều với báo cáo validate của tools/legalmd',
  () => {
    it('số chunk level=dieu khớp chính xác md_article_count (59) trong báo cáo validate', () => {
      const validateReport = JSON.parse(readFileSync(REAL_VALIDATE_JSON, 'utf8')) as {
        metrics: { md_article_count: number };
      };
      const mdText = readFileSync(REAL_DEV_95_PATH, 'utf8');
      const parsed = parseLegalMarkdown(mdText, {
        dev: true,
        filePath: REAL_DEV_95_PATH,
        env: { ELIB_ALLOW_DEV_ONLY: '1', NODE_ENV: 'development' },
      });
      const distinctArticles = new Set(
        parsed.chunks
          .filter((c) => (c.level === 'dieu' || c.level === 'khoan' || c.level === 'diem') && c.dieuSo)
          .map((c) => c.dieuSo)
      );
      expect(distinctArticles.size).toBe(validateReport.metrics.md_article_count);
      expect(distinctArticles.size).toBe(59);
    });
  }
);
