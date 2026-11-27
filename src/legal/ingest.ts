import crypto from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { z } from 'zod';
import {
  ChunkTokenLimitError,
  formatPgVector,
  type Embedder,
  type Queryable,
} from './embeddings.js';

export const VALID_TRANG_THAI = [
  'con_hieu_luc',
  'het_hieu_luc_mot_phan',
  'het_hieu_luc',
  'chua_co_hieu_luc',
] as const;

export type TrangThai = (typeof VALID_TRANG_THAI)[number];
export const VALID_LEGAL_CHUNK_LEVELS = ['dieu', 'khoan', 'diem', 'phu_luc', 'can_cu'] as const;
export type LegalChunkLevel = (typeof VALID_LEGAL_CHUNK_LEVELS)[number];

export const LegalFrontmatterSchema = z.object({
  so_hieu: z.string().min(1),
  loai_van_ban: z.string().min(1),
  ten_van_ban: z.string().min(1),
  ten_ngan: z.string().min(1).optional(),
  ban_hop_nhat: z.string().min(1).optional(),
  co_quan_ban_hanh: z.string().min(1).optional(),
  ngay_ban_hanh: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ngay_ban_hanh phải theo định dạng YYYY-MM-DD'),
  ngay_hieu_luc: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ngay_hieu_luc phải theo định dạng YYYY-MM-DD').optional(),
  trang_thai: z.enum(VALID_TRANG_THAI),
  sua_doi_van_ban: z.array(z.string()).optional().default([]),
  huong_dan: z.array(z.string()).optional().default([]),
  bi_danh: z.array(z.string()).optional().default([]),
  phu_luc_khong_nap: z.array(z.string()).optional().default([]),
  nguon: z.string().optional(),
  nguon_url: z.string().optional(),
  fixture: z.boolean().optional().default(false),
  dev_only: z.boolean().optional().default(false),
  dev_only_ly_do: z.union([z.array(z.string()), z.string()]).optional(),
});

export type LegalFrontmatter = z.infer<typeof LegalFrontmatterSchema>;

/** Cấu trúc Khoản -> danh sách Điểm theo thứ tự xuất hiện (ví dụ { "1": [], "3": ["a", "b", "c"] }). */
export type CauTrucMap = Record<string, string[]>;

export interface ParsedLegalChunk {
  chunkKey: string;
  position: number;
  level: LegalChunkLevel;
  chuong: string | null;
  muc: string | null;
  dieuSo: string | null;
  dieuTen: string | null;
  khoanSo: string | null;
  diem: string | null;
  headingPath: string;
  content: string;
  embedText: string;
  tokenCount: number;
  flags: string[];
  cauTruc: CauTrucMap;
  /** Danh sách số Khoản ngoài blockquote phát hiện được trong chunk (phục vụ kiểm tra parser). */
  detectedKhoanNumbers: string[];
  /** Danh sách chữ cái Điểm ngoài blockquote phát hiện được trong chunk. */
  detectedDiemLetters: string[];
}

export interface ParsedLegalDocument {
  frontmatter: LegalFrontmatter;
  soHieuSlug: string;
  mdSha256: string;
  devOnly: boolean;
  chunks: ParsedLegalChunk[];
  levelCounts: Record<LegalChunkLevel, number>;
}

export interface IngestGateOptions {
  /** Cho phép đọc file từ dev_normalized/ hoặc có dev_only: true (cần kèm ELIB_ALLOW_DEV_ONLY=1 và NODE_ENV != production). */
  dev?: boolean;
  /** CHỈ dùng trong unit test để cho phép nạp fixture: true hoặc so_hieu bắt đầu bằng "TEST". */
  allowTestFixtures?: boolean;
  /** Đường dẫn file gốc (dùng để kiểm tra thư mục dev_normalized). */
  filePath?: string;
  /** Biến môi trường để kiểm tra ELIB_ALLOW_DEV_ONLY và NODE_ENV (mặc định process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface SkippedChunkMeta {
  chunkKey: string;
  level: LegalChunkLevel;
  headingPath: string;
  chars: number;
  estTokens: number;
}

export interface IngestSkipMetadata {
  skipLevels: LegalChunkLevel[];
  skippedChunks: SkippedChunkMeta[];
  phuLucKhongNap: string[];
}

export interface IngestRunOptions extends IngestGateOptions {
  dryRun?: boolean;
  rebuild?: boolean;
  /** Bỏ qua các chunk thuộc level chỉ định (vd ['phu_luc']) trước khi kiểm tra token và embed. Ghi tường minh vào log và metadata. */
  skipLevels?: LegalChunkLevel[];
}

export interface IngestFileResult {
  filePath: string;
  soHieu: string;
  mdSha256: string;
  devOnly: boolean;
  status: 'ingested' | 'updated' | 'skipped' | 'dry_run';
  documentId: number | null;
  chunkCount: number;
  levelCounts: Record<LegalChunkLevel, number>;
  autoSplitArticles: string[];
  skippedLevels: LegalChunkLevel[];
  skippedChunks: SkippedChunkMeta[];
  ingestMetadata: IngestSkipMetadata;
  totalEmbedTokens: number;
  embedDurationMs: number;
  parsed: ParsedLegalDocument;
}

/** Giao diện tối thiểu cho pg.Pool (hỗ trợ cả PostgreSQL thật và mock trong unit test). */
export interface LegalDbPool extends Queryable {
  connect(): Promise<LegalDbClient>;
}

export interface LegalDbClient extends Queryable {
  release(): void;
}

/**
 * Chuyển số hiệu văn bản sang ASCII slug theo đúng quy ước SPEC.md mục 2:
 *   "95/2025/QH15"    -> "95-2025-QH15"
 *   "67/2026/NĐ-CP"   -> "67-2026-ND-CP"
 *   "TEST/0000/NĐ-CP" -> "TEST-0000-ND-CP"
 */
export function soHieuToSlug(soHieu: string): string {
  const mapped = soHieu
    .normalize('NFC')
    .trim()
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .replace(/Ð/g, 'D')
    .replace(/ð/g, 'd')
    .replace(/\//g, '-')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return mapped || 'unknown';
}

function estimateTokens(text: string, charsPerToken = 3.5): number {
  if (!text) return 0;
  return Math.ceil(text.length / charsPerToken);
}

/** Unquote một scalar YAML đơn giản (hỗ trợ '...', "...", boolean, ISO date, plain string). */
function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;

  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\');
  }
  return s;
}

/** Parse mảng inline YAML dạng ["a", "b"] hoặc [] (tôn trọng dấu phẩy trong ngoặc kép). */
function parseYamlInlineList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[++i];
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          cur += "''";
          i++;
        } else {
          quote = null;
          cur += ch;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ',') {
        const val = parseYamlScalar(cur);
        if (val !== null && val !== '') items.push(String(val));
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  if (cur.trim()) {
    const val = parseYamlScalar(cur);
    if (val !== null && val !== '') items.push(String(val));
  }
  return items;
}

/** Bỏ comment `# ...` ở cuối dòng YAML nếu nằm ngoài chuỗi ngoặc. */
function stripYamlInlineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line;
}

/**
 * Tách và parse YAML frontmatter theo chuẩn SPEC.md (không cần phụ thuộc ngoài).
 */
export function parseFrontmatterYaml(mdText: string): {
  frontmatter: LegalFrontmatter;
  body: string;
} {
  const normalized = mdText.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('File Markdown thiếu dấu mở YAML frontmatter "---" ở dòng 1.');
  }
  const lines = normalized.split('\n');
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    throw new Error('File Markdown thiếu dấu đóng YAML frontmatter "---".');
  }

  const rawMap: Record<string, unknown> = {};
  let activeListKey: string | null = null;

  for (let i = 1; i < endIdx; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Phần tử của block list: "- giá trị" hoặc "  - giá trị"
    const listItemMatch = /^\s*-\s+(.*)$/.exec(rawLine);
    if (listItemMatch && activeListKey) {
      const cleaned = stripYamlInlineComment(listItemMatch[1]);
      const val = parseYamlScalar(cleaned);
      const arr = (rawMap[activeListKey] as string[]) ?? [];
      arr.push(String(val ?? ''));
      rawMap[activeListKey] = arr;
      continue;
    }

    const kvMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kvMatch) {
      throw new Error(`Dòng YAML frontmatter không hợp lệ tại dòng ${i + 1}: "${rawLine}"`);
    }
    const key = kvMatch[1];
    const valRaw = stripYamlInlineComment(kvMatch[2]).trim();
    if (valRaw === '') {
      rawMap[key] = [];
      activeListKey = key;
    } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      rawMap[key] = parseYamlInlineList(valRaw);
      activeListKey = null;
    } else {
      rawMap[key] = parseYamlScalar(valRaw);
      activeListKey = null;
    }
  }

  // Chuẩn hóa nếu field chuỗi không phải mảng vô tình để rỗng thành []
  const scalarKeys = new Set([
    'so_hieu', 'loai_van_ban', 'ten_van_ban', 'ten_ngan', 'ban_hop_nhat',
    'co_quan_ban_hanh', 'ngay_ban_hanh', 'ngay_hieu_luc', 'trang_thai',
    'nguon', 'nguon_url',
  ]);
  for (const k of scalarKeys) {
    if (Array.isArray(rawMap[k]) && (rawMap[k] as unknown[]).length === 0) {
      delete rawMap[k];
    }
  }

  const parsed = LegalFrontmatterSchema.safeParse(rawMap);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((iss) => `${iss.path.join('.')}: ${iss.message}`).join('; ');
    throw new Error(`Frontmatter không hợp lệ theo SPEC.md: ${msg}`);
  }

  const body = lines.slice(endIdx + 1).join('\n');
  return { frontmatter: parsed.data, body };
}

function isPathInsideDevNormalized(filePath?: string): boolean {
  if (!filePath) return false;
  const segments = path.resolve(filePath).split(/[\\/]+/).map((s) => s.toLowerCase());
  return segments.includes('dev_normalized');
}

/**
 * Kiểm tra cổng an toàn trước khi nạp văn bản:
 * 1. Từ chối `fixture: true` hoặc `so_hieu` bắt đầu bằng "TEST" (trừ khi `allowTestFixtures: true`).
 * 2. Từ chối văn bản `dev_only: true` hoặc nằm trong `dev_normalized/` trừ khi ĐỒNG THỜI thỏa:
 *    - cờ `--dev` (`options.dev === true`)
 *    - biến môi trường `ELIB_ALLOW_DEV_ONLY=1`
 *    - `NODE_ENV !== 'production'`
 */
export function enforceIngestGates(
  frontmatter: LegalFrontmatter,
  options: IngestGateOptions = {}
): { devOnly: boolean } {
  const env = options.env ?? process.env;

  const isTestDoc =
    frontmatter.fixture === true ||
    frontmatter.so_hieu.trim().toUpperCase().startsWith('TEST');
  if (isTestDoc && !options.allowTestFixtures) {
    throw new Error(
      `Từ chối ingest văn bản kiểm thử/fixture (so_hieu="${frontmatter.so_hieu}", fixture=${frontmatter.fixture}). ` +
        'Theo SPEC.md mục 3.2, dữ liệu TEST/fixture không được đưa vào CSDL.'
    );
  }

  const fromDevDir = isPathInsideDevNormalized(options.filePath);
  const isDevDoc = frontmatter.dev_only === true || fromDevDir;
  if (isDevDoc) {
    const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
    if (nodeEnv === 'production') {
      throw new Error(
        `Từ chối ingest văn bản dev_only ("${frontmatter.so_hieu}") khi NODE_ENV=production.`
      );
    }
    if (!options.dev) {
      throw new Error(
        `Từ chối ingest văn bản dev_only ("${frontmatter.so_hieu}") khi thiếu cờ --dev.`
      );
    }
    if ((env.ELIB_ALLOW_DEV_ONLY ?? '').trim() !== '1') {
      throw new Error(
        `Từ chối ingest văn bản dev_only ("${frontmatter.so_hieu}") khi thiếu biến môi trường ELIB_ALLOW_DEV_ONLY=1.`
      );
    }
  }

  return { devOnly: isDevDoc };
}

// --- Regex cấu trúc Markdown theo tools/legalmd/SPEC.md ---

const RE_H1 = /^#\s+(.*)$/;
const RE_H2 = /^##\s+(.*)$/;
const RE_H3 = /^###\s+(.*)$/;
const RE_H4 = /^####\s+(.*)$/;
const RE_H5 = /^#####\s+(.*)$/;

const RE_H2_CHAPTER_MUC = /^Chương\s+([IVXLCDM]+|\d+)\s*[–-]\s*Mục\s+([IVXLCDM]+|\d+)(?:[\.:–-]\s*(.*)|\s*)$/i;
const RE_H2_CHAPTER = /^Chương\s+([IVXLCDM]+|\d+)(?:[\.:–-]\s*(.*)|\s*)$/i;
const RE_H2_MUC = /^Mục\s+([IVXLCDM]+|\d+)(?:[\.:–-]\s*(.*)|\s*)$/i;
const RE_H2_APPENDIX = /^PHỤ\s+LỤC(?:\s+([IVXLCDM]+|\d+|[A-Z]))?(?:[\.:–-]\s*(.*)|\s*)$/i;

const RE_H3_DIEU = /^Điều\s+(\d+[a-zđ]?)(?:\.\s*(.*))?$/;
const RE_H3_PHU_LUC = /^Phụ\s+lục(?:\s+([IVXLCDM]+|\d+|[A-Z]))?$/i;
const RE_H4_KHOAN = /^Khoản\s+(\d+[a-zđ]?)\s*[–-]\s*Điều\s+(\d+[a-zđ]?)$/i;
const RE_H5_DIEM = /^Điểm\s+([a-zđ])\s*[–-]\s*Khoản\s+(\d+[a-zđ]?)\s*[–-]\s*Điều\s+(\d+[a-zđ]?)$/i;

// Khoản bắt đầu ở cột 0 ("1. ", "1.[10] ", "1a. ") và Điểm ("a) ", "đ) ", "a)[3] ") — KHÔNG khớp blockquote ">"
const RE_KHOAN_LINE = /^(\d+[a-zđ]?)\.(?=\s|\[)/;
const RE_DIEM_LINE = /^([a-zđ])\)(?=\s|\[)/;
const RE_HTML_COMMENT = /^<!--\s*(.*?)\s*-->$/;
const RE_GFM_SEP = /^\|[\s:\-|]+\|$/;
const RE_CHU_THICH_LINE = /^Chú\s+thích\s*:/i;
const RE_CHU_THICH_NUM = /^Chú\s+thích\s*:\s*\[(\d+)\]/i;
const RE_AMEND_OTHER_LAW =
  /(?:sửa\s+đổi|bổ\s+sung|thay\s+thế|bãi\s+bỏ)[^\n]{0,220}?(?:của|tại)[^\n]{0,160}?(?:Luật|Bộ\s+luật|Nghị\s+định|Thông\s+tư|Pháp\s+lệnh|Nghị\s+quyết|các\s+luật\s+có\s+liên\s+quan)[^\n]{0,280}?(?:như\s+sau\s*:|$)/i;

/**
 * Tính `cau_truc` (bản đồ `khoan -> [diem theo thứ tự xuất hiện]`) từ nội dung chunk.
 * - Chỉ tính dòng NGOÀI blockquote (`>`), ngoài bảng GFM/HTML và ngoài dòng `Chú thích:`.
 * - Chịu được chú thích dính liền sau số/chữ: `1.[10]`, `a)[3]`.
 * - Chunk level `khoan`/`diem`: chỉ chứa phần Khoản/Điểm mà chunk đó sở hữu.
 * - Điều không có Khoản/Điểm (chỉ đoạn thường) hoặc chunk `can_cu`/`phu_luc`: trả `{}`.
 */
export function extractCauTruc(
  content: string,
  context: {
    level?: LegalChunkLevel;
    khoanSo?: string | null;
    diem?: string | null;
  } = {}
): CauTrucMap {
  if (context.level === 'can_cu' || context.level === 'phu_luc') {
    return {};
  }

  const cauTruc: CauTrucMap = {};
  let currentKhoan: string | null =
    context.level === 'diem' && context.khoanSo ? context.khoanSo : null;
  let inHtmlTable = false;

  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('<table')) {
      inHtmlTable = true;
    }
    if (inHtmlTable) {
      if (trimmed.includes('</table>')) {
        inHtmlTable = false;
      }
      continue;
    }

    // Tuyệt đối bỏ qua dòng blockquote (>), bảng GFM (|), dòng Chú thích
    if (rawLine.startsWith('>') || trimmed.startsWith('|') || RE_CHU_THICH_LINE.test(trimmed)) {
      continue;
    }

    const mk = RE_KHOAN_LINE.exec(rawLine);
    if (mk) {
      currentKhoan = mk[1];
      if (!Object.prototype.hasOwnProperty.call(cauTruc, currentKhoan)) {
        cauTruc[currentKhoan] = [];
      }
      continue;
    }

    const md = RE_DIEM_LINE.exec(rawLine);
    if (md) {
      const letter = md[1];
      const key =
        currentKhoan !== null
          ? currentKhoan
          : context.level === 'khoan' && context.khoanSo
            ? context.khoanSo
            : '';
      if (!Object.prototype.hasOwnProperty.call(cauTruc, key)) {
        cauTruc[key] = [];
      }
      if (!cauTruc[key].includes(letter)) {
        cauTruc[key].push(letter);
      }
    }
  }

  // Nếu là chunk level='diem' mà không khớp được dòng điểm (vd văn bản rút gọn), vẫn bảo toàn metadata diem nếu có
  if (
    context.level === 'diem' &&
    context.khoanSo &&
    context.diem &&
    Object.keys(cauTruc).length === 0
  ) {
    cauTruc[context.khoanSo] = [context.diem];
  }

  return cauTruc;
}

/**
 * Kiểm tra trích dẫn (claim) Khoản / Điểm có thực sự tồn tại trong `cau_truc` của chunk hay không.
 * - Không truyền cả `khoan` lẫn `diem`: hợp lệ (chỉ trích dẫn cấp Điều/chunk).
 * - Chỉ truyền `khoan`: `khoan` phải là khóa tồn tại trong `cau_truc`.
 * - Truyền cả `khoan` và `diem`: `khoan` phải tồn tại và `diem` phải nằm trong danh sách Điểm của Khoản đó.
 * - Chỉ truyền `diem` (không có `khoan`): hợp lệ CHỈ KHI chunk không có bất kỳ Khoản đánh số nào
 *   và `diem` tồn tại trong danh sách Điểm trực tiếp (`cau_truc[""]`).
 */
export function validateClaim(
  chunk: { cauTruc?: CauTrucMap; cau_truc?: CauTrucMap },
  khoan?: string | number | null,
  diem?: string | null
): boolean {
  const cauTruc = chunk.cauTruc ?? chunk.cau_truc ?? {};
  const k =
    khoan !== undefined && khoan !== null && String(khoan).trim() !== ''
      ? String(khoan).trim()
      : null;
  const d =
    diem !== undefined && diem !== null && String(diem).trim() !== ''
      ? String(diem).trim().toLowerCase()
      : null;

  if (k === null && d === null) {
    return true;
  }

  if (k !== null) {
    if (!Object.prototype.hasOwnProperty.call(cauTruc, k)) {
      return false;
    }
    if (d === null) {
      return true;
    }
    const points = cauTruc[k];
    return Array.isArray(points) && points.includes(d);
  }

  // Chỉ có diem mà không có khoan -> hợp lệ CHỈ KHI chunk không có Khoản nào
  const numberedKhoans = Object.keys(cauTruc).filter((key) => key !== '');
  if (numberedKhoans.length > 0) {
    return false;
  }
  const directPoints = cauTruc[''];
  return Array.isArray(directPoints) && directPoints.includes(d!);
}

function stripSoHieuSuffix(headingText: string, soHieu: string): string {
  const suffix = `[${soHieu}]`;
  const trimmed = headingText.trim();
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, -suffix.length).trim();
  }
  // Fallback: bỏ hậu tố [...] cuối dòng nếu có
  return trimmed.replace(/\s*\[[^\]]+\]\s*$/, '').trim();
}

interface RawChunkDraft {
  chunkKey: string;
  level: LegalChunkLevel;
  chuong: string | null;
  muc: string | null;
  dieuSo: string | null;
  dieuTen: string | null;
  khoanSo: string | null;
  diem: string | null;
  headingPath: string;
  rawLines: string[];
  hasChildren: boolean;
  /** Tiêu đề hiển thị ở đầu content cho chunk level='dieu' (giúp FTS & embedding khớp tên Điều). */
  titleLead: string | null;
  /** Các flag bổ sung từ bước phân tích cấu trúc (vd 'chu_thich_cap_chuong'). */
  extraFlags?: string[];
}

function buildHeadingPath(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p ?? '').trim())
    .filter((p) => p.length > 0)
    .join(' – ');
}

function finalizeDraft(
  draft: RawChunkDraft,
  position: number
): ParsedLegalChunk {
  const flagsSet = new Set<string>();
  const cleanLines: string[] = [];
  const detectedKhoanNumbers: string[] = [];
  const detectedDiemLetters: string[] = [];

  // Quét dòng, bỏ HTML comment (ghi nhận flag), nhận diện bảng, chú thích, Khoản/Điểm ngoài blockquote
  let prevWasPipe = false;
  for (let i = 0; i < draft.rawLines.length; i++) {
    const rawLine = draft.rawLines[i];
    const trimmed = rawLine.trim();

    // Bỏ qua dòng Ngữ cảnh: (dự phòng nếu có dòng lạc) — heading_path đã dựng từ frontmatter + heading
    if (trimmed.startsWith('Ngữ cảnh:')) {
      continue;
    }

    // HTML comment: bỏ khỏi content/embed_text nhưng ghi flag tương ứng
    const cm = RE_HTML_COMMENT.exec(trimmed);
    if (cm) {
      const commentBody = cm[1].toLowerCase();
      if (commentBody.startsWith('bang-khong-co-tieu-de')) {
        flagsSet.add('bang');
        flagsSet.add('bang_khong_co_tieu_de');
      } else if (commentBody.startsWith('bang-can-ra-soat')) {
        flagsSet.add('bang');
        flagsSet.add('bang_can_ra_soat');
      } else if (commentBody.startsWith('table-continuation')) {
        flagsSet.add('bang');
      }
      continue;
    }

    // Nhận diện bảng GFM hoặc HTML <table>
    if (trimmed.startsWith('<table')) {
      flagsSet.add('bang');
    }
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      if (prevWasPipe && RE_GFM_SEP.test(trimmed) && trimmed.includes('-')) {
        flagsSet.add('bang');
      }
      prevWasPipe = true;
    } else {
      prevWasPipe = false;
    }

    // Nhận diện Chú thích
    if (RE_CHU_THICH_LINE.test(trimmed)) {
      flagsSet.add('co_chu_thich');
    }

    // Khoản / Điểm ngoài blockquote (cột 0 — dòng bắt đầu ">" KHÔNG phải Khoản/Điểm của Điều chứa nó!)
    if (!rawLine.startsWith('>') && !trimmed.startsWith('|') && !RE_CHU_THICH_LINE.test(trimmed)) {
      const mk = RE_KHOAN_LINE.exec(rawLine);
      if (mk) {
        detectedKhoanNumbers.push(mk[1]);
      } else {
        const md = RE_DIEM_LINE.exec(rawLine);
        if (md) {
          detectedDiemLetters.push(md[1]);
        }
      }
    }

    cleanLines.push(rawLine);
  }

  // Gọn các dòng trống thừa (đầu/cuối và > 2 dòng trống liên tiếp), vẫn giữ phân đoạn sạch
  const compacted: string[] = [];
  for (const ln of cleanLines) {
    if (ln.trim() === '') {
      if (compacted.length > 0 && compacted[compacted.length - 1] !== '') {
        compacted.push('');
      }
    } else {
      compacted.push(ln.trimEnd());
    }
  }
  while (compacted.length > 0 && compacted[compacted.length - 1] === '') {
    compacted.pop();
  }

  let bodyText = compacted.join('\n').trim();
  let content: string;
  if (draft.titleLead) {
    content = bodyText ? `${draft.titleLead}\n\n${bodyText}` : draft.titleLead;
  } else {
    content = bodyText;
  }

  // Phát hiện Điều/Khoản/Điểm sửa đổi/bổ sung luật/nghị định khác (không gán cho can_cu)
  if (draft.level !== 'can_cu') {
    const checkAmendText = `${draft.dieuTen ?? ''}\n${content}`;
    if (
      RE_AMEND_OTHER_LAW.test(checkAmendText) &&
      (/như\s+sau\s*:/i.test(content) ||
        /(?:sửa\s+đổi|bổ\s+sung|bãi\s+bỏ)[^\n]*(?:của\s+các\s+luật|của\s+Luật|của\s+Nghị\s+định)/i.test(
          draft.dieuTen ?? ''
        ))
    ) {
      flagsSet.add('sua_doi_luat_khac');
    }
  }

  for (const f of draft.extraFlags ?? []) {
    flagsSet.add(f);
  }

  const embedText = content ? `${draft.headingPath}\n${content}` : draft.headingPath;
  const tokenCount = estimateTokens(embedText);
  const flags = Array.from(flagsSet).sort();
  const cauTruc = extractCauTruc(content, {
    level: draft.level,
    khoanSo: draft.khoanSo,
    diem: draft.diem,
  });

  return {
    chunkKey: draft.chunkKey,
    position,
    level: draft.level,
    chuong: draft.chuong,
    muc: draft.muc,
    dieuSo: draft.dieuSo,
    dieuTen: draft.dieuTen,
    khoanSo: draft.khoanSo,
    diem: draft.diem,
    headingPath: draft.headingPath,
    content,
    embedText,
    tokenCount,
    flags,
    cauTruc,
    detectedKhoanNumbers,
    detectedDiemLetters,
  };
}

/**
 * Parse một file `.md` theo chuẩn `tools/legalmd/SPEC.md` thành `ParsedLegalDocument`
 * (frontmatter + danh sách chunks có `heading_path`, `embed_text`, `chunk_key`, `flags`).
 */
export function parseLegalMarkdown(
  mdText: string,
  options: IngestGateOptions = {}
): ParsedLegalDocument {
  const { frontmatter, body } = parseFrontmatterYaml(mdText);
  const { devOnly } = enforceIngestGates(frontmatter, options);

  const mdSha256 = crypto.createHash('sha256').update(mdText, 'utf8').digest('hex');
  const slug = soHieuToSlug(frontmatter.so_hieu);
  const docPrefix = (frontmatter.ten_ngan?.trim() || frontmatter.loai_van_ban.trim());
  const docLabel = `${docPrefix} ${frontmatter.so_hieu.trim()}`;

  const lines = body.split('\n');
  const drafts: RawChunkDraft[] = [];

  let currentDraft: RawChunkDraft | null = null;
  let currentArticleDraft: RawChunkDraft | null = null;
  let currentClauseDraft: RawChunkDraft | null = null;

  let currentChuong: string | null = null;
  let currentMuc: string | null = null;
  let currentDieuSo: string | null = null;
  let currentDieuTen: string | null = null;
  let currentKhoanSo: string | null = null;
  let currentAppendixId: string | null = null;
  let unnumberedAppendixCount = 0;

  // Lưu các đoạn chú thích gắn ở cấp Chương/Mục (vd `## Chương IV[9]\n\nChú thích: [9] ...`)
  // thành chunk riêng level='can_cu' thay vì dồn vào Điều kế tiếp (tránh làm phình token vượt 2048).
  let pendingChapterFootnotes: Array<{
    chuong: string | null;
    muc: string | null;
    line: string;
  }> = [];

  let skipImmediateContextLine = false;
  const seenChunkKeys = new Set<string>();

  function uniqueKey(baseKey: string): string {
    if (!seenChunkKeys.has(baseKey)) {
      seenChunkKeys.add(baseKey);
      return baseKey;
    }
    let idx = 2;
    while (seenChunkKeys.has(`${baseKey}_${idx}`)) idx++;
    const k = `${baseKey}_${idx}`;
    seenChunkKeys.add(k);
    return k;
  }

  function pushDraft(draft: RawChunkDraft): void {
    drafts.push(draft);
    currentDraft = draft;
  }

  function flushPendingChapterFootnotes(): void {
    if (pendingChapterFootnotes.length === 0) return;
    const first = pendingChapterFootnotes[0];
    const scopeSlug = soHieuToSlug(
      [first.chuong, first.muc].filter(Boolean).join('-') || 'chuong'
    );
    pushDraft({
      chunkKey: uniqueKey(`${slug}#cc-${scopeSlug}`),
      level: 'can_cu',
      chuong: first.chuong,
      muc: first.muc,
      dieuSo: null,
      dieuTen: null,
      khoanSo: null,
      diem: null,
      headingPath: buildHeadingPath([docLabel, first.chuong, first.muc, 'Chú thích']),
      rawLines: pendingChapterFootnotes.map((x) => x.line),
      hasChildren: false,
      titleLead: null,
      extraFlags: ['chu_thich_cap_chuong'],
    });
    pendingChapterFootnotes = [];
  }

  function appendToCurrentDraft(line: string): void {
    if (currentDraft !== null) {
      currentDraft.rawLines.push(line);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (skipImmediateContextLine) {
      skipImmediateContextLine = false;
      if (trimmed.startsWith('Ngữ cảnh:')) {
        continue;
      }
    }

    // Dòng bên trong blockquote KHÔNG BAO GIỜ mở heading/chunk mới
    if (rawLine.startsWith('>')) {
      appendToCurrentDraft(rawLine);
      continue;
    }

    // H1: bỏ qua (tiêu đề lấy từ frontmatter)
    if (RE_H1.test(rawLine)) {
      continue;
    }

    // H2: Căn cứ, Nguồn hợp nhất, Chương, Mục, PHỤ LỤC
    const mH2 = RE_H2.exec(rawLine);
    if (mH2) {
      flushPendingChapterFootnotes();
      const h2Text = mH2[1].trim();
      currentArticleDraft = null;
      currentClauseDraft = null;
      currentDieuSo = null;
      currentDieuTen = null;
      currentKhoanSo = null;

      if (/^Văn\s+bản\s+hợp\s+nhất/i.test(h2Text)) {
        currentChuong = null;
        currentMuc = null;
        pushDraft({
          chunkKey: uniqueKey(`${slug}#hn`),
          level: 'can_cu',
          chuong: null,
          muc: null,
          dieuSo: null,
          dieuTen: null,
          khoanSo: null,
          diem: null,
          headingPath: buildHeadingPath([docLabel, h2Text]),
          rawLines: [],
          hasChildren: false,
          titleLead: null,
        });
        continue;
      }

      if (/^Căn\s+cứ\s+ban\s+hành$/i.test(h2Text)) {
        currentChuong = null;
        currentMuc = null;
        pushDraft({
          chunkKey: uniqueKey(`${slug}#cc`),
          level: 'can_cu',
          chuong: null,
          muc: null,
          dieuSo: null,
          dieuTen: null,
          khoanSo: null,
          diem: null,
          headingPath: buildHeadingPath([docLabel, 'Căn cứ ban hành']),
          rawLines: [],
          hasChildren: false,
          titleLead: null,
        });
        continue;
      }

      const mChapMuc = RE_H2_CHAPTER_MUC.exec(h2Text);
      if (mChapMuc) {
        currentChuong = `Chương ${mChapMuc[1]}`;
        currentMuc = `Mục ${mChapMuc[2]}`;
        currentDraft = null;
        continue;
      }

      const mChap = RE_H2_CHAPTER.exec(h2Text);
      if (mChap) {
        currentChuong = `Chương ${mChap[1]}`;
        currentMuc = null;
        currentDraft = null;
        continue;
      }

      const mMuc = RE_H2_MUC.exec(h2Text);
      if (mMuc) {
        currentMuc = `Mục ${mMuc[1]}`;
        currentDraft = null;
        continue;
      }

      const mAppH2 = RE_H2_APPENDIX.exec(h2Text);
      if (mAppH2) {
        currentChuong = null;
        currentMuc = null;
        currentAppendixId = mAppH2[1]?.trim() || null;
        currentDraft = null;
        continue;
      }

      // H2 khác không xác định -> ngắt draft hiện tại
      currentDraft = null;
      continue;
    }

    // H3: Điều hoặc Phụ lục
    const mH3 = RE_H3.exec(rawLine);
    if (mH3) {
      flushPendingChapterFootnotes();
      const stripped = stripSoHieuSuffix(mH3[1], frontmatter.so_hieu);
      skipImmediateContextLine = true;
      currentClauseDraft = null;
      currentKhoanSo = null;

      const mDieu = RE_H3_DIEU.exec(stripped);
      if (mDieu) {
        const dieuSo = mDieu[1];
        const dieuTen = (mDieu[2] ?? '').trim() || null;
        currentDieuSo = dieuSo;
        currentDieuTen = dieuTen;

        const headingPath = buildHeadingPath([
          docLabel,
          currentChuong,
          currentMuc,
          `Điều ${dieuSo}`,
        ]);
        const titleLead = dieuTen ? `Điều ${dieuSo}. ${dieuTen}` : `Điều ${dieuSo}`;
        const draft: RawChunkDraft = {
          chunkKey: uniqueKey(`${slug}#d${dieuSo}`),
          level: 'dieu',
          chuong: currentChuong,
          muc: currentMuc,
          dieuSo,
          dieuTen,
          khoanSo: null,
          diem: null,
          headingPath,
          rawLines: [],
          hasChildren: false,
          titleLead,
        };
        currentArticleDraft = draft;
        pushDraft(draft);
        continue;
      }

      const mPl = RE_H3_PHU_LUC.exec(stripped);
      if (mPl) {
        const appId = mPl[1]?.trim() || currentAppendixId || '';
        const plLabel = appId ? `Phụ lục ${appId}` : 'Phụ lục';
        let plSuffix: string;
        if (appId) {
          plSuffix = soHieuToSlug(appId);
        } else {
          unnumberedAppendixCount += 1;
          plSuffix = unnumberedAppendixCount === 1 ? '' : String(unnumberedAppendixCount);
        }
        const draft: RawChunkDraft = {
          chunkKey: uniqueKey(`${slug}#pl${plSuffix}`),
          level: 'phu_luc',
          chuong: null,
          muc: null,
          dieuSo: null,
          dieuTen: null,
          khoanSo: null,
          diem: null,
          headingPath: buildHeadingPath([docLabel, plLabel]),
          rawLines: [],
          hasChildren: false,
          titleLead: null,
        };
        currentArticleDraft = null;
        pushDraft(draft);
        continue;
      }

      continue;
    }

    // H4: Khoản (khi Điều dài đã được legalmd tách thành #### Khoản N – Điều X)
    const mH4 = RE_H4.exec(rawLine);
    if (mH4) {
      const stripped = stripSoHieuSuffix(mH4[1], frontmatter.so_hieu);
      skipImmediateContextLine = true;
      const mKhoan = RE_H4_KHOAN.exec(stripped);
      if (mKhoan) {
        const khoanSo: string = mKhoan[1];
        const dieuSo: string = mKhoan[2] || currentDieuSo || '';
        currentDieuSo = dieuSo;
        currentKhoanSo = khoanSo;
        if (currentArticleDraft) {
          currentArticleDraft.hasChildren = true;
        }
        const draft: RawChunkDraft = {
          chunkKey: uniqueKey(`${slug}#d${dieuSo}#k${khoanSo}`),
          level: 'khoan',
          chuong: currentChuong,
          muc: currentMuc,
          dieuSo,
          dieuTen: currentDieuTen,
          khoanSo,
          diem: null,
          headingPath: buildHeadingPath([
            docLabel,
            currentChuong,
            currentMuc,
            `Điều ${dieuSo}`,
            `Khoản ${khoanSo}`,
          ]),
          rawLines: [],
          hasChildren: false,
          titleLead: null,
        };
        currentClauseDraft = draft;
        pushDraft(draft);
      }
      continue;
    }

    // H5: Điểm (khi Khoản dài đã được legalmd tách thành ##### Điểm c – Khoản N – Điều X)
    const mH5 = RE_H5.exec(rawLine);
    if (mH5) {
      const stripped = stripSoHieuSuffix(mH5[1], frontmatter.so_hieu);
      skipImmediateContextLine = true;
      const mDiem = RE_H5_DIEM.exec(stripped);
      if (mDiem) {
        const diem: string = mDiem[1];
        const khoanSo: string = mDiem[2] || currentKhoanSo || '';
        const dieuSo: string = mDiem[3] || currentDieuSo || '';
        currentDieuSo = dieuSo;
        currentKhoanSo = khoanSo;
        if (currentArticleDraft) currentArticleDraft.hasChildren = true;
        if (currentClauseDraft) currentClauseDraft.hasChildren = true;
        const draft: RawChunkDraft = {
          chunkKey: uniqueKey(`${slug}#d${dieuSo}#k${khoanSo}#p${diem}`),
          level: 'diem',
          chuong: currentChuong,
          muc: currentMuc,
          dieuSo,
          dieuTen: currentDieuTen,
          khoanSo,
          diem,
          headingPath: buildHeadingPath([
            docLabel,
            currentChuong,
            currentMuc,
            `Điều ${dieuSo}`,
            `Khoản ${khoanSo}`,
            `Điểm ${diem}`,
          ]),
          rawLines: [],
          hasChildren: false,
          titleLead: null,
        };
        pushDraft(draft);
      }
      continue;
    }

    // Nội dung thường thuộc draft hiện tại (hoặc chú thích cấp Chương)
    if (currentDraft !== null) {
      appendToCurrentDraft(rawLine);
    } else if (trimmed && RE_CHU_THICH_LINE.test(trimmed)) {
      pendingChapterFootnotes.push({
        chuong: currentChuong,
        muc: currentMuc,
        line: rawLine,
      });
    }
  }

  flushPendingChapterFootnotes();

  // Hậu xử lý: bỏ qua parent shell rỗng hoàn toàn khi đã có chunk con (####/#####)
  const chunks: ParsedLegalChunk[] = [];
  const levelCounts: Record<LegalChunkLevel, number> = {
    dieu: 0,
    khoan: 0,
    diem: 0,
    phu_luc: 0,
    can_cu: 0,
  };

  for (const draft of drafts) {
    // Nếu là Điều/Khoản cha đã tách thành chunk con (hasChildren) mà bản thân không có phần dẫn nhập
    const hasMeaningfulBody = draft.rawLines.some((l) => {
      const t = l.trim();
      return t !== '' && !t.startsWith('Ngữ cảnh:') && !RE_HTML_COMMENT.test(t);
    });
    if (draft.hasChildren && !hasMeaningfulBody) {
      continue;
    }

    // Đối với chunk can_cu rỗng hoàn toàn thì bỏ qua
    if (draft.level === 'can_cu' && !hasMeaningfulBody) {
      continue;
    }

    const chunk = finalizeDraft(draft, chunks.length);
    chunks.push(chunk);
    levelCounts[chunk.level] += 1;
  }

  return {
    frontmatter,
    soHieuSlug: slug,
    mdSha256,
    devOnly,
    chunks,
    levelCounts,
  };
}

/**
 * Tách một chunk cấp `dieu` vượt giới hạn token thật thành các chunk cấp `khoan`.
 * Trả `null` nếu Điều không có Khoản đánh số (cột 0 ngoài blockquote) để tách.
 */
export function splitOversizedArticleChunk(
  chunk: ParsedLegalChunk,
  slug: string
): ParsedLegalChunk[] | null {
  if (chunk.level !== 'dieu' || !chunk.dieuSo) {
    return null;
  }

  const lines = chunk.content.split('\n');
  // Bỏ dòng titleLead ("Điều N. Tên điều") ở dòng 0 nếu khớp
  let startIdx = 0;
  if (lines.length > 0 && /^Điều\s+\d+[a-zđ]?(?:\.|\s|$)/.test(lines[0].trim())) {
    startIdx = 1;
    while (startIdx < lines.length && lines[startIdx].trim() === '') startIdx++;
  }

  const introLines: string[] = [];
  const footnoteLines: string[] = [];
  const clauseGroups: Array<{ khoanSo: string; lines: string[] }> = [];
  let activeClause: { khoanSo: string; lines: string[] } | null = null;
  let inHtmlTable = false;

  for (let i = startIdx; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('<table')) inHtmlTable = true;
    if (inHtmlTable) {
      if (activeClause) activeClause.lines.push(rawLine);
      else introLines.push(rawLine);
      if (trimmed.includes('</table>')) inHtmlTable = false;
      continue;
    }

    if (RE_CHU_THICH_LINE.test(trimmed)) {
      footnoteLines.push(rawLine);
      continue;
    }

    if (!rawLine.startsWith('>') && !trimmed.startsWith('|')) {
      const mk = RE_KHOAN_LINE.exec(rawLine);
      if (mk) {
        activeClause = { khoanSo: mk[1], lines: [rawLine] };
        clauseGroups.push(activeClause);
        continue;
      }
    }

    if (activeClause) {
      activeClause.lines.push(rawLine);
    } else {
      introLines.push(rawLine);
    }
  }

  if (clauseGroups.length === 0) {
    return null;
  }

  // Bảo toàn flag bang_khong_co_tieu_de / bang_can_ra_soat nếu bảng gốc có cờ này (comment đã bị gỡ ở lượt parse đầu)
  const inheritedTableFlags = chunk.flags.filter(
    (f) => f === 'bang_khong_co_tieu_de' || f === 'bang_can_ra_soat'
  );

  const result: ParsedLegalChunk[] = [];
  const cleanIntro = introLines.join('\n').trim();
  if (cleanIntro) {
    const introDraft: RawChunkDraft = {
      chunkKey: chunk.chunkKey,
      level: 'dieu',
      chuong: chunk.chuong,
      muc: chunk.muc,
      dieuSo: chunk.dieuSo,
      dieuTen: chunk.dieuTen,
      khoanSo: null,
      diem: null,
      headingPath: chunk.headingPath,
      rawLines: introLines,
      hasChildren: true,
      titleLead: chunk.dieuTen ? `Điều ${chunk.dieuSo}. ${chunk.dieuTen}` : `Điều ${chunk.dieuSo}`,
    };
    result.push(finalizeDraft(introDraft, 0));
  }

  // Phân phối chú thích về các Khoản có tham chiếu `[n]` tương ứng
  const matchedFootnotes = new Set<number>();
  for (const grp of clauseGroups) {
    const grpText = grp.lines.join('\n');
    const attachedFns: string[] = [];
    footnoteLines.forEach((fnLine, fnIdx) => {
      const mNum = RE_CHU_THICH_NUM.exec(fnLine.trim());
      if (mNum && grpText.includes(`[${mNum[1]}]`)) {
        attachedFns.push(fnLine);
        matchedFootnotes.add(fnIdx);
      }
    });
    const combinedLines = attachedFns.length > 0 ? [...grp.lines, '', ...attachedFns] : [...grp.lines];
    const hasTableInClause = grp.lines.some((l) => l.trim().startsWith('|') || l.trim().startsWith('<table'));
    const clauseDraft: RawChunkDraft = {
      chunkKey: `${slug}#d${chunk.dieuSo}#k${grp.khoanSo}`,
      level: 'khoan',
      chuong: chunk.chuong,
      muc: chunk.muc,
      dieuSo: chunk.dieuSo,
      dieuTen: chunk.dieuTen,
      khoanSo: grp.khoanSo,
      diem: null,
      headingPath: buildHeadingPath([chunk.headingPath, `Khoản ${grp.khoanSo}`]),
      rawLines: combinedLines,
      hasChildren: false,
      titleLead: null,
      extraFlags: hasTableInClause ? inheritedTableFlags : undefined,
    };
    result.push(finalizeDraft(clauseDraft, result.length));
  }

  // Chú thích còn sót chưa khớp tham chiếu trong Khoản nào -> gắn vào chunk cuối để không mất dữ liệu
  const leftoverFns = footnoteLines.filter((_, idx) => !matchedFootnotes.has(idx));
  if (leftoverFns.length > 0 && result.length > 0) {
    const last = result[result.length - 1];
    const mergedContent = `${last.content}\n\n${leftoverFns.join('\n\n')}`.trim();
    const mergedEmbed = `${last.headingPath}\n${mergedContent}`;
    const mergedFlags = Array.from(new Set([...last.flags, 'co_chu_thich'])).sort();
    result[result.length - 1] = {
      ...last,
      content: mergedContent,
      embedText: mergedEmbed,
      tokenCount: estimateTokens(mergedEmbed),
      flags: mergedFlags,
    };
  }

  return result;
}

/**
 * Kiểm tra giới hạn token thật bằng `embedder.countTokens`:
 * - Nếu chunk cấp `dieu` vượt `embedder.maxTokens`: tự tách theo `khoan` và đếm lại.
 * - Nếu không tách được (không có Khoản) hoặc chunk sau tách / chunk không phải `dieu` vẫn vượt giới hạn:
 *   ném `ChunkTokenLimitError` (FAIL ingest văn bản, KHÔNG cắt ngầm, KHÔNG bỏ qua).
 */
export async function enforceTokenLimitsWithAutoSplit(
  parsed: ParsedLegalDocument,
  embedder: Embedder
): Promise<{
  parsed: ParsedLegalDocument;
  realTokenCounts: number[];
  autoSplitArticles: string[];
}> {
  const initialCounts = await embedder.countTokens(parsed.chunks.map((c) => c.embedText));
  const finalChunks: ParsedLegalChunk[] = [];
  const finalCounts: number[] = [];
  const autoSplitArticles: string[] = [];

  for (let i = 0; i < parsed.chunks.length; i++) {
    const ch = parsed.chunks[i];
    const realTok = initialCounts[i];
    if (realTok <= embedder.maxTokens) {
      finalChunks.push({ ...ch, position: finalChunks.length, tokenCount: realTok });
      finalCounts.push(realTok);
      continue;
    }

    // Vượt giới hạn thật!
    if (ch.level === 'dieu') {
      const splitChunks = splitOversizedArticleChunk(ch, parsed.soHieuSlug);
      if (!splitChunks || splitChunks.length === 0) {
        throw new ChunkTokenLimitError(
          ch.chunkKey,
          realTok,
          embedder.maxTokens,
          `văn bản ${parsed.frontmatter.so_hieu}: Điều không có Khoản đánh số để tự tách`
        );
      }
      const splitCounts = await embedder.countTokens(splitChunks.map((s) => s.embedText));
      for (let j = 0; j < splitChunks.length; j++) {
        if (splitCounts[j] > embedder.maxTokens) {
          throw new ChunkTokenLimitError(
            splitChunks[j].chunkKey,
            splitCounts[j],
            embedder.maxTokens,
            `văn bản ${parsed.frontmatter.so_hieu}: đã tự tách theo Khoản nhưng Khoản vẫn vượt giới hạn`
          );
        }
        finalChunks.push({ ...splitChunks[j], position: finalChunks.length, tokenCount: splitCounts[j] });
        finalCounts.push(splitCounts[j]);
      }
      autoSplitArticles.push(ch.chunkKey);
      continue;
    }

    throw new ChunkTokenLimitError(
      ch.chunkKey,
      realTok,
      embedder.maxTokens,
      `văn bản ${parsed.frontmatter.so_hieu}, level=${ch.level} không thể tự tách theo Khoản`
    );
  }

  const levelCounts: Record<LegalChunkLevel, number> = {
    dieu: 0,
    khoan: 0,
    diem: 0,
    phu_luc: 0,
    can_cu: 0,
  };
  for (const c of finalChunks) {
    levelCounts[c.level] += 1;
  }

  return {
    parsed: {
      ...parsed,
      chunks: finalChunks,
      levelCounts,
    },
    realTokenCounts: finalCounts,
    autoSplitArticles,
  };
}

export function parseSkipLevelsArg(raw: string): LegalChunkLevel[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error('--skip-levels không được để trống (ví dụ: --skip-levels phu_luc)');
  }
  const validSet = new Set<string>(VALID_LEGAL_CHUNK_LEVELS);
  const out: LegalChunkLevel[] = [];
  for (const p of parts) {
    if (!validSet.has(p)) {
      throw new Error(
        `Giá trị --skip-levels không hợp lệ: "${p}". Chỉ chấp nhận: ${VALID_LEGAL_CHUNK_LEVELS.join(', ')}`
      );
    }
    const lv = p as LegalChunkLevel;
    if (!out.includes(lv)) out.push(lv);
  }
  return out;
}

/**
 * Lọc bỏ tường minh các chunk thuộc danh sách `skipLevels` (vd `['phu_luc']`),
 * đồng thời đánh lại `position`, tính lại `levelCounts` và trả về danh sách chunk bị bỏ để ghi log/metadata.
 */
export function applySkipLevels(
  parsed: ParsedLegalDocument,
  skipLevels?: LegalChunkLevel[]
): {
  parsed: ParsedLegalDocument;
  skippedLevels: LegalChunkLevel[];
  skippedChunks: SkippedChunkMeta[];
} {
  const normalizedLevels: LegalChunkLevel[] = [];
  for (const lv of skipLevels ?? []) {
    if (!normalizedLevels.includes(lv)) normalizedLevels.push(lv);
  }
  if (normalizedLevels.length === 0) {
    return { parsed, skippedLevels: [], skippedChunks: [] };
  }

  const skipSet = new Set<LegalChunkLevel>(normalizedLevels);
  const kept: ParsedLegalChunk[] = [];
  const skippedChunks: SkippedChunkMeta[] = [];
  const levelCounts: Record<LegalChunkLevel, number> = {
    dieu: 0,
    khoan: 0,
    diem: 0,
    phu_luc: 0,
    can_cu: 0,
  };

  for (const ch of parsed.chunks) {
    if (skipSet.has(ch.level)) {
      skippedChunks.push({
        chunkKey: ch.chunkKey,
        level: ch.level,
        headingPath: ch.headingPath,
        chars: ch.embedText.length,
        estTokens: ch.tokenCount,
      });
      continue;
    }
    kept.push({ ...ch, position: kept.length });
    levelCounts[ch.level] += 1;
  }

  return {
    parsed: {
      ...parsed,
      chunks: kept,
      levelCounts,
    },
    skippedLevels: normalizedLevels,
    skippedChunks,
  };
}

/**
 * Nạp 1 file Markdown pháp luật vào PostgreSQL (idempotent theo md_sha256 + embed_model).
 * - Nếu md_sha256 & embed_model không đổi (và không truyền `--rebuild`): bỏ qua, không gọi Embedder.
 * - Nếu thay đổi hoặc `--rebuild`: lọc skipLevels (nếu có), kiểm tra token thật (tự tách Điều vượt ngưỡng nếu có Khoản),
 *   tạo embedding mới rồi xóa chunk cũ + ghi chunk mới trong 1 transaction.
 */
export async function ingestLegalMarkdownFile(
  pool: LegalDbPool,
  embedder: Embedder,
  filePath: string,
  options: IngestRunOptions = {}
): Promise<IngestFileResult> {
  const mdText = await readFile(filePath, 'utf8');
  const parsedInitial = parseLegalMarkdown(mdText, { ...options, filePath });
  const {
    parsed: parsedRaw,
    skippedLevels,
    skippedChunks,
  } = applySkipLevels(parsedInitial, options.skipLevels);
  const fm = parsedRaw.frontmatter;
  const ingestMetadata: IngestSkipMetadata = {
    skipLevels: skippedLevels,
    skippedChunks,
    phuLucKhongNap: [
      ...(fm.phu_luc_khong_nap ?? []),
      ...skippedChunks
        .filter((s) => s.level === 'phu_luc')
        .map((s) => `${s.chunkKey} (${s.headingPath}; ${s.chars} chars, ~${s.estTokens} est_tok) — bỏ qua bằng --skip-levels phu_luc`),
    ],
  };

  const existingRes = await pool.query<{
    id: string | number;
    md_sha256: string;
    embed_model: string;
  }>('SELECT id, md_sha256, embed_model FROM legal_documents WHERE so_hieu = $1', [fm.so_hieu]);

  const existing = existingRes.rows[0];
  if (
    existing &&
    existing.md_sha256 === parsedRaw.mdSha256 &&
    existing.embed_model === embedder.model &&
    !options.rebuild
  ) {
    return {
      filePath,
      soHieu: fm.so_hieu,
      mdSha256: parsedRaw.mdSha256,
      devOnly: parsedRaw.devOnly,
      status: 'skipped',
      documentId: Number(existing.id),
      chunkCount: parsedRaw.chunks.length,
      levelCounts: parsedRaw.levelCounts,
      autoSplitArticles: [],
      skippedLevels,
      skippedChunks,
      ingestMetadata,
      totalEmbedTokens: 0,
      embedDurationMs: 0,
      parsed: parsedRaw,
    };
  }

  if (options.dryRun) {
    return {
      filePath,
      soHieu: fm.so_hieu,
      mdSha256: parsedRaw.mdSha256,
      devOnly: parsedRaw.devOnly,
      status: 'dry_run',
      documentId: existing ? Number(existing.id) : null,
      chunkCount: parsedRaw.chunks.length,
      levelCounts: parsedRaw.levelCounts,
      autoSplitArticles: [],
      skippedLevels,
      skippedChunks,
      ingestMetadata,
      totalEmbedTokens: 0,
      embedDurationMs: 0,
      parsed: parsedRaw,
    };
  }

  // Đếm token thật & tự tách Điều nếu vượt giới hạn (ném lỗi nếu không tách được)
  const t0 = Date.now();
  const { parsed, realTokenCounts, autoSplitArticles } = await enforceTokenLimitsWithAutoSplit(
    parsedRaw,
    embedder
  );

  // Tạo embeddings NGOÀI transaction để không giữ khóa DB khi gọi API mạng
  const vectors = await embedder.embedDocuments(
    parsed.chunks.map((c) => c.embedText),
    parsed.chunks.map((c) => c.chunkKey),
    realTokenCounts
  );
  const embedDurationMs = Date.now() - t0;
  const totalEmbedTokens = realTokenCounts.reduce((acc, n) => acc + n, 0);

  if (vectors.length !== parsed.chunks.length) {
    throw new Error(
      `Embedder trả ${vectors.length} vector nhưng có ${parsed.chunks.length} chunk cho ${fm.so_hieu}`
    );
  }

  const client = await pool.connect();
  let documentId: number;
  try {
    await client.query('BEGIN');

    const nguonUrl = fm.nguon_url ?? fm.nguon ?? null;
    const upsertDocRes = await client.query<{ id: string | number }>(
      `INSERT INTO legal_documents (
         so_hieu, loai_van_ban, ten_van_ban, ten_ngan, ban_hop_nhat,
         co_quan_ban_hanh, ngay_ban_hanh, ngay_hieu_luc, trang_thai,
         sua_doi_van_ban, bi_danh, nguon_url, dev_only,
         md_sha256, embed_model, phu_luc_khong_nap, huong_dan, ingested_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now())
       ON CONFLICT (so_hieu) DO UPDATE SET
         loai_van_ban      = EXCLUDED.loai_van_ban,
         ten_van_ban       = EXCLUDED.ten_van_ban,
         ten_ngan          = EXCLUDED.ten_ngan,
         ban_hop_nhat      = EXCLUDED.ban_hop_nhat,
         co_quan_ban_hanh  = EXCLUDED.co_quan_ban_hanh,
         ngay_ban_hanh     = EXCLUDED.ngay_ban_hanh,
         ngay_hieu_luc     = EXCLUDED.ngay_hieu_luc,
         trang_thai        = EXCLUDED.trang_thai,
         sua_doi_van_ban   = EXCLUDED.sua_doi_van_ban,
         bi_danh           = EXCLUDED.bi_danh,
         nguon_url         = EXCLUDED.nguon_url,
         dev_only          = EXCLUDED.dev_only,
         md_sha256         = EXCLUDED.md_sha256,
         embed_model       = EXCLUDED.embed_model,
         phu_luc_khong_nap = EXCLUDED.phu_luc_khong_nap,
         huong_dan         = EXCLUDED.huong_dan,
         ingested_at       = now()
       RETURNING id`,
      [
        fm.so_hieu,
        fm.loai_van_ban,
        fm.ten_van_ban,
        fm.ten_ngan ?? null,
        fm.ban_hop_nhat ?? null,
        fm.co_quan_ban_hanh ?? null,
        fm.ngay_ban_hanh,
        fm.ngay_hieu_luc ?? null,
        fm.trang_thai,
        fm.sua_doi_van_ban ?? [],
        fm.bi_danh ?? [],
        nguonUrl,
        parsed.devOnly,
        parsed.mdSha256,
        embedder.model,
        ingestMetadata.phuLucKhongNap,
        fm.huong_dan ?? [],
      ]
    );

    documentId = Number(upsertDocRes.rows[0].id);

    // Xóa toàn bộ chunk cũ rồi chèn lại trong cùng 1 transaction
    await client.query('DELETE FROM legal_chunks WHERE document_id = $1', [documentId]);

    for (let i = 0; i < parsed.chunks.length; i++) {
      const ch = parsed.chunks[i];
      const vecLiteral = formatPgVector(vectors[i], embedder.dim);
      await client.query(
        `INSERT INTO legal_chunks (
           document_id, chunk_key, position, level,
           chuong, muc, dieu_so, dieu_ten, khoan_so, diem,
           heading_path, content, embed_text, token_count, flags, cau_truc, embedding
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::vector)`,
        [
          documentId,
          ch.chunkKey,
          ch.position,
          ch.level,
          ch.chuong,
          ch.muc,
          ch.dieuSo,
          ch.dieuTen,
          ch.khoanSo,
          ch.diem,
          ch.headingPath,
          ch.content,
          ch.embedText,
          ch.tokenCount,
          ch.flags,
          JSON.stringify(ch.cauTruc),
          vecLiteral,
        ]
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  return {
    filePath,
    soHieu: fm.so_hieu,
    mdSha256: parsed.mdSha256,
    devOnly: parsed.devOnly,
    status: existing ? 'updated' : 'ingested',
    documentId,
    chunkCount: parsed.chunks.length,
    levelCounts: parsed.levelCounts,
    autoSplitArticles,
    skippedLevels,
    skippedChunks,
    ingestMetadata,
    totalEmbedTokens,
    embedDurationMs,
    parsed,
  };
}

/**
 * Tìm tất cả file `.md` trong một thư mục (hoặc 1 file `.md` cụ thể) và nạp tuần tự.
 */
export async function ingestLegalTarget(
  pool: LegalDbPool,
  embedder: Embedder,
  targetPath: string,
  options: IngestRunOptions = {},
  log: (msg: string) => void = () => undefined
): Promise<IngestFileResult[]> {
  const resolved = path.resolve(targetPath);
  const env = options.env ?? process.env;

  // Chặn sớm thư mục dev_normalized nếu chưa đủ điều kiện
  if (isPathInsideDevNormalized(resolved)) {
    const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
    if (nodeEnv === 'production') {
      throw new Error('Từ chối đọc thư mục dev_normalized/ khi NODE_ENV=production.');
    }
    if (!options.dev || (env.ELIB_ALLOW_DEV_ONLY ?? '').trim() !== '1') {
      throw new Error(
        'Từ chối đọc thư mục dev_normalized/: cần đồng thời cờ --dev VÀ ELIB_ALLOW_DEV_ONLY=1 (và NODE_ENV != production).'
      );
    }
  }

  const st = await stat(resolved);
  let mdFiles: string[];
  if (st.isFile()) {
    mdFiles = [resolved];
  } else {
    const entries = await readdir(resolved);
    mdFiles = entries
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort()
      .map((f) => path.join(resolved, f));
  }

  const results: IngestFileResult[] = [];
  for (const fp of mdFiles) {
    const res = await ingestLegalMarkdownFile(pool, embedder, fp, options);
    results.push(res);
    const lv = res.levelCounts;
    log(
      `[${res.status.toUpperCase()}] ${path.basename(fp)} (so_hieu=${res.soHieu}, dev_only=${res.devOnly}) ` +
        `chunks=${res.chunkCount} (dieu=${lv.dieu}, khoan=${lv.khoan}, diem=${lv.diem}, phu_luc=${lv.phu_luc}, can_cu=${lv.can_cu})`
    );
    if (res.skippedChunks.length > 0) {
      const detail = res.skippedChunks
        .map((s) => `${s.chunkKey} (${s.level}, ${s.chars} chars, ~${s.estTokens} est_tok)`)
        .join('; ');
      log(
        `  [SKIP-LEVELS] ${res.soHieu}: đã bỏ qua ${res.skippedChunks.length} chunk thuộc level=[${res.skippedLevels.join(',')}]: ${detail}`
      );
    }
    if (res.ingestMetadata.phuLucKhongNap.length > 0) {
      log(`  [PHU_LUC_KHONG_NAP] ${res.soHieu}: ${res.ingestMetadata.phuLucKhongNap.join(' | ')}`);
    }
  }
  return results;
}

export type { pg };
