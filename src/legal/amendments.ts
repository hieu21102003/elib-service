import type { Queryable } from './embeddings.js';
import type { LegalDbPool } from './ingest.js';

export type AmendmentAction = 'sua_doi' | 'bo_sung' | 'bai_bo' | 'thay_the';
export type AmendmentConfidence = 'parsed' | 'doc_level';

export interface AmendmentDocInput {
  so_hieu: string;
  sua_doi_van_ban: string[];
  ngay_hieu_luc: string | Date | null;
  ngay_ban_hanh: string | Date | null;
}

export interface AmendmentChunkInput {
  chunk_key: string;
  so_hieu: string;
  dieu_so: string | null;
  dieu_ten: string | null;
  khoan_so: string | null;
  level: string;
  content: string;
}

export interface ParsedAmendmentRecord {
  source_chunk_key: string;
  source_so_hieu: string;
  target_so_hieu: string;
  target_dieu: string | null;
  target_khoan: string | null;
  target_diem: string | null;
  action: AmendmentAction;
  raw_text: string;
  effective_date: string | null;
  confidence: AmendmentConfidence;
}

export interface ParsedTargetRef {
  dieu: string;
  khoan: string | null;
  diem: string | null;
}

export interface AmendmentIndexSummary {
  total: number;
  parsedCount: number;
  docLevelCount: number;
  amendments: ParsedAmendmentRecord[];
  docLevelItems: ParsedAmendmentRecord[];
}

const RE_SO_HIEU = /(?<![\p{L}\p{N}])(\d{1,4}\/\d{4}\/[A-ZĐ0-9][A-ZĐ0-9\-]+)(?![\p{L}\p{N}])/giu;
const RE_AMENDING_ARTICLE_TITLE = /(?:sửa\s+đổi|bổ\s+sung|bãi\s+bỏ|thay\s+thế|hiệu\s+lực\s+thi\s+hành)/iu;
const RE_ACTION_BAI_BO = /(?<![\p{L}\p{N}])(?:bãi\s+bỏ|hết\s+hiệu\s+lực)(?![\p{L}\p{N}])/iu;
const RE_ACTION_THAY_THE = /(?<![\p{L}\p{N}])thay\s+thế(?![\p{L}\p{N}])/iu;
const RE_ACTION_SUA_DOI = /(?<![\p{L}\p{N}])sửa\s+đổi(?![\p{L}\p{N}])/iu;
const RE_ACTION_BO_SUNG = /(?<![\p{L}\p{N}])bổ\s+sung(?![\p{L}\p{N}])/iu;

function normalizeSoHieuKey(raw: string): string {
  return raw.normalize('NFC').trim().toUpperCase();
}

function formatDateIso(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    // pg trả cột DATE dưới dạng 00:00 giờ địa phương -> dùng getFullYear/getMonth/getDate để tránh lệch -1 ngày ở UTC+7
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

/** Trích tất cả số hiệu văn bản dạng N/YYYY/XX-YY từ chuỗi. */
export function extractAllSoHieu(text: string): string[] {
  const out: string[] = [];
  const norm = text.normalize('NFC');
  RE_SO_HIEU.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_SO_HIEU.exec(norm)) !== null) {
    out.push(m[1]);
  }
  return out;
}

/** Phát hiện loại hành động sửa đổi/bổ sung/bãi bỏ/thay thế từ câu chỉ dẫn. */
export function detectAmendmentAction(text: string): AmendmentAction | null {
  const norm = text.normalize('NFC').trim();
  if (!norm) return null;
  // Bỏ số đầu dòng ("1. ", "a) ") để nhận diện động từ đầu câu chuẩn xác
  const lead = norm.replace(/^(?:\d+[a-zđ]?\.\s*|[a-zđ]\)\s*)/iu, '');
  if (/^bãi\s+bỏ(?![\p{L}\p{N}])/iu.test(lead)) return 'bai_bo';
  if (/^thay\s+thế(?![\p{L}\p{N}])/iu.test(lead)) return 'thay_the';
  if (/^sửa\s+đổi(?![\p{L}\p{N}])/iu.test(lead)) return 'sua_doi';
  if (/^bổ\s+sung(?![\p{L}\p{N}])/iu.test(lead)) return 'bo_sung';

  if (RE_ACTION_BAI_BO.test(lead)) return 'bai_bo';
  if (RE_ACTION_THAY_THE.test(lead)) return 'thay_the';
  if (RE_ACTION_SUA_DOI.test(lead)) return 'sua_doi';
  if (RE_ACTION_BO_SUNG.test(lead)) return 'bo_sung';
  return null;
}

/**
 * Loại bỏ các đoạn trong ngoặc đơn (ghi chú lịch sử sửa đổi), cụm dẫn lịch sử
 * "đã được sửa đổi, bổ sung ... theo/bởi ..." và cụm từ trong ngoặc kép
 * (cụm từ bị thay thế/bãi bỏ) để không nhận nhầm số Điều/Khoản/số hiệu bên trong.
 */
function stripNoiseForTargetParse(text: string): string {
  return text
    .normalize('NFC')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(
      /(?:đã\s+)?được\s+sửa\s+đổi,\s*bổ\s+sung(?:\s+một\s+số\s+(?:điều|điều,\s*khoản))?\s+(?:theo|bởi)\s+[^.;:()]+/giu,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tách danh sách (điểm?, khoản?, điều) trong một đoạn câu chỉ dẫn (không chứa ngoặc kép/ngoặc đơn).
 * Hỗ trợ:
 *  - "khoản 1 Điều 4"
 *  - "khoản 2 Điều 8 và khoản 2 Điều 36"
 *  - "Điều 14"
 *  - "điểm c, điểm d khoản 6 Điều 23"
 *  - "Điều 30, khoản 2 Điều 33"
 *  - "điểm a khoản 3 Điều 1; khoản 6 Điều 11; khoản 1, 2 Điều 15; khoản 3 và khoản 5 Điều 25"
 *  - "Điều 4, 5, 6 và 7, khoản 3 Điều 29"
 *  - "điểm đ khoản 3, điểm đ khoản 7 và điểm c khoản 8 Điều 41"
 */
export function parseTargetsFromDirective(directiveText: string): ParsedTargetRef[] {
  const cleaned = stripNoiseForTargetParse(directiveText);
  if (!cleaned) return [];

  // Nếu câu có dạng "Thay thế cụm từ ... tại <danh sách đích>" hoặc "Bãi bỏ cụm từ ... tại <danh sách đích>",
  // ưu tiên chỉ phân tích phần sau từ "tại"
  const taiMatch = /(?<![\p{L}\p{N}])tại\s+(.+)$/iu.exec(cleaned);
  const scopeText = taiMatch ? taiMatch[1] : cleaned;

  const results: ParsedTargetRef[] = [];
  const seen = new Set<string>();
  const pushTarget = (dieu: string, khoan: string | null, diem: string | null) => {
    const d = dieu.toLowerCase();
    const k = khoan ? khoan.toLowerCase() : null;
    const p = diem ? diem.toLowerCase() : null;
    const key = `${d}|${k ?? ''}|${p ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ dieu: d, khoan: k, diem: p });
  };

  // Tách sơ bộ theo dấu chấm phẩy ";" (thường ngăn cách các nhóm Điều độc lập)
  const segments = scopeText.split(';');
  const reDieuAnchor = /(?<![\p{L}\p{N}])Điều\s+(\d+[a-zđ]?)(?![\d/])/giu;

  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;

    // Tìm tất cả vị trí "Điều N" trong đoạn
    const anchors: Array<{ start: number; end: number; dieu: string }> = [];
    reDieuAnchor.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = reDieuAnchor.exec(seg)) !== null) {
      anchors.push({ start: m.index, end: m.index + m[0].length, dieu: m[1] });
    }
    if (anchors.length === 0) continue;

    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const prevEnd = i === 0 ? 0 : anchors[i - 1].end;
      const prefix = seg.slice(prevEnd, anchor.start);
      const nextStart = i + 1 < anchors.length ? anchors[i + 1].start : seg.length;
      const suffix = seg.slice(anchor.end, nextStart);

      // Kiểm tra prefix xem có khai báo khoản/điểm thuộc Điều này không
      const parsedFromPrefix = parseKhoanDiemListBeforeDieu(prefix);

      if (parsedFromPrefix.length > 0) {
        for (const kd of parsedFromPrefix) {
          pushTarget(anchor.dieu, kd.khoan, kd.diem);
        }
      } else {
        // Không có khoản/điểm đứng trước -> áp dụng cho cả Điều N
        pushTarget(anchor.dieu, null, null);
        // Kiểm tra dạng liệt kê nhiều Điều liền nhau: "Điều 4, 5, 6 và 7"
        const extraDieuMatch = /^((?:\s*(?:,|và)\s*\d+[a-zđ]?)+)(?=\s*(?:,|;|Nghị|Luật|Thông|Quyết|như|$))/i.exec(
          suffix
        );
        if (extraDieuMatch) {
          const extraNums = extraDieuMatch[1].match(/\d+[a-zđ]?/gi) ?? [];
          for (const en of extraNums) {
            pushTarget(en, null, null);
          }
        }
      }
    }
  }

  return results;
}

/**
 * Phân tích cụm Khoản/Điểm ngay trước một "Điều N".
 * Ví dụ:
 *  - "khoản 2" -> [{ khoan: '2', diem: null }]
 *  - "khoản 1, 2" -> [{ khoan: '1', diem: null }, { khoan: '2', diem: null }]
 *  - "khoản 3 và khoản 5" -> [{ khoan: '3', diem: null }, { khoan: '5', diem: null }]
 *  - "điểm c, điểm d khoản 6" -> [{ khoan: '6', diem: 'c' }, { khoan: '6', diem: 'd' }]
 *  - "điểm đ khoản 3, điểm đ khoản 7 và điểm c khoản 8" -> 3 mục riêng biệt
 *  - "a) " hoặc ", " -> []
 */
function parseKhoanDiemListBeforeDieu(
  prefixRaw: string
): Array<{ khoan: string | null; diem: string | null }> {
  // Chỉ xét từ sau động từ/giới từ gần nhất hoặc dấu phẩy kết thúc Điều trước
  const prefix = prefixRaw
    .replace(/^(?:\s*(?:,|và)\s*\d+[a-zđ]?)+/i, '') // bỏ các số Điều liệt kê thuộc anchor trước (vd ", 5, 6 và 7, khoản 3")
    .trim();

  if (!/(?<![\p{L}\p{N}])(?:khoản|điểm)(?![\p{L}\p{N}])/iu.test(prefix)) {
    return [];
  }

  // Tìm tất cả cặp "[điểm ...] khoản <số>" hoặc "khoản <số1>, <số2>"
  const out: Array<{ khoan: string | null; diem: string | null }> = [];
  const reKhoanBlock =
    /(?:((?:(?:các\s+)?điểm\s+[a-zđ](?:\s*(?:,|và)\s*(?:điểm\s+)?[a-zđ])*))\s+)?(?:các\s+)?khoản\s+(\d+[a-zđ]?(?:\s*(?:,|và)\s*(?:khoản\s+)?\d+[a-zđ]?)*)/giu;

  let m: RegExpExecArray | null;
  while ((m = reKhoanBlock.exec(prefix)) !== null) {
    const diemPart = m[1] ?? '';
    const khoanPart = m[2] ?? '';

    const khoanNums = khoanPart.match(/\d+[a-zđ]?/giu) ?? [];
    const diemLetters: string[] = [];
    if (diemPart) {
      const cleanedDiem = diemPart.replace(/(?<![\p{L}\p{N}])(?:các|điểm|và)(?![\p{L}\p{N}])/giu, ' ');
      const letters = cleanedDiem.match(/(?<![\p{L}\p{N}])[a-zđ](?![\p{L}\p{N}])/giu) ?? [];
      for (const l of letters) diemLetters.push(l.toLowerCase());
    }

    if (diemLetters.length > 0 && khoanNums.length > 0) {
      for (const k of khoanNums) {
        for (const d of diemLetters) {
          out.push({ khoan: k, diem: d });
        }
      }
    } else {
      for (const k of khoanNums) {
        out.push({ khoan: k, diem: null });
      }
    }
  }

  return out;
}

function isAmendingSourceChunk(chunk: AmendmentChunkInput): boolean {
  if (chunk.level === 'can_cu' || chunk.level === 'phu_luc') return false;
  if (chunk.dieu_ten && RE_AMENDING_ARTICLE_TITLE.test(chunk.dieu_ten)) {
    return true;
  }
  // Kiểm tra dòng đầu ngoài blockquote xem có tiêu đề Điều sửa đổi/bãi bỏ/hiệu lực không
  const firstLine = chunk.content.split('\n').find((l) => l.trim().length > 0) ?? '';
  return RE_AMENDING_ARTICLE_TITLE.test(firstLine);
}

/**
 * Phân tích danh sách các bản ghi sửa đổi / bổ sung / bãi bỏ / thay thế từ toàn bộ chunk
 * của các văn bản có `sua_doi_van_ban`.
 * - Chỉ giữ các văn bản ĐÃ NẠP làm đích (`target_so_hieu` thuộc `ingestedDocs`).
 * - Chỉ phân tích dòng NGOÀI blockquote (`>`).
 * - Khi có hành động sửa đổi/bãi bỏ hướng tới văn bản đích đã nạp nhưng không tách được Điều/Khoản cụ thể:
 *   ghi `confidence='doc_level'` (KHÔNG đoán).
 */
export function parseAmendmentsFromChunks(
  docs: AmendmentDocInput[],
  chunks: AmendmentChunkInput[]
): AmendmentIndexSummary {
  // Map chuẩn hóa so_hieu (uppercase) -> so_hieu gốc lưu trong DB
  const ingestedMap = new Map<string, AmendmentDocInput>();
  for (const d of docs) {
    ingestedMap.set(normalizeSoHieuKey(d.so_hieu), d);
  }

  const docBySoHieu = new Map<string, AmendmentDocInput>();
  for (const d of docs) {
    docBySoHieu.set(d.so_hieu, d);
  }

  const amendments: ParsedAmendmentRecord[] = [];
  const dedupe = new Set<string>();

  const pushRecord = (rec: ParsedAmendmentRecord) => {
    const key = [
      rec.source_chunk_key,
      rec.target_so_hieu,
      rec.target_dieu ?? '',
      rec.target_khoan ?? '',
      rec.target_diem ?? '',
      rec.action,
      rec.confidence,
    ].join('|');
    if (dedupe.has(key)) return;
    dedupe.add(key);
    amendments.push(rec);
  };

  for (const ch of chunks) {
    const sourceDoc = docBySoHieu.get(ch.so_hieu);
    if (!sourceDoc) continue;
    if (!sourceDoc.sua_doi_van_ban || sourceDoc.sua_doi_van_ban.length === 0) continue;
    if (!isAmendingSourceChunk(ch)) continue;

    const effectiveDate = formatDateIso(sourceDoc.ngay_hieu_luc) ?? formatDateIso(sourceDoc.ngay_ban_hanh);

    // Xác định văn bản đích mặc định từ tiêu đề Điều (vd Điều 32: "... của Nghị định số 123/2025/NĐ-CP ...")
    let inheritedTargetSoHieu: string | null = null;
    if (ch.dieu_ten) {
      const titleShs = extractAllSoHieu(ch.dieu_ten);
      for (const sh of titleShs) {
        const matched = ingestedMap.get(normalizeSoHieuKey(sh));
        if (matched && matched.so_hieu !== ch.so_hieu) {
          inheritedTargetSoHieu = matched.so_hieu;
          break;
        }
      }
      // Nếu tiêu đề Điều ghi rõ 1 số hiệu KHÁC (chưa nạp trong DB, vd 175/2024/NĐ-CP, 06/2021/NĐ-CP, 105/2025/NĐ-CP)
      // thì không kế thừa bừa sang văn bản khác — chỉ xử lý nếu từng dòng nêu đích khác đã nạp.
    }

    const lines = ch.content.split('\n');
    let activeSectionAction: AmendmentAction | null = null;
    let currentKhoanTargetSoHieu: string | null = inheritedTargetSoHieu;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      // Bỏ qua blockquote (nội dung mới được trích dẫn), dòng tiêu đề Điều, chú thích
      if (trimmed.startsWith('>')) continue;
      if (/^Điều\s+\d+[a-zđ]?\./i.test(trimmed)) continue;
      if (/^Chú\s+thích\s*:/i.test(trimmed)) continue;
      if (/^“|^"/.test(trimmed)) continue;

      const isKhoanLine = /^\d+[a-zđ]?\.(?:\[\d+\])?\s+/.test(trimmed);
      const isDiemLine = /^[a-zđ]\)(?:\[\d+\])?\s+/i.test(trimmed);

      const lineAction = detectAmendmentAction(trimmed);
      const cleanedNoParen = stripNoiseForTargetParse(trimmed);
      const lineSoHieus = extractAllSoHieu(cleanedNoParen);
      const lineIngestedTargets = lineSoHieus
        .map((sh) => ingestedMap.get(normalizeSoHieuKey(sh))?.so_hieu ?? null)
        .filter((sh): sh is string => Boolean(sh) && sh !== ch.so_hieu);

      // Nếu là dòng Khoản mở mục con (vd "3. Bãi bỏ một số điều, khoản của các Nghị định sau đây:")
      if (isKhoanLine && /:\s*$/.test(trimmed) && lineAction) {
        // Kiểm tra xem dòng này có chỉ đích Điều cụ thể không (vd "1. Sửa đổi, bổ sung khoản 1 Điều 4 như sau:")
        const directTargets = parseTargetsFromDirective(trimmed);
        if (directTargets.length === 0) {
          // Là dòng dẫn nhập cho các điểm a), b), c) bên dưới
          activeSectionAction = lineAction;
          currentKhoanTargetSoHieu = lineIngestedTargets[0] ?? inheritedTargetSoHieu;
          // Nếu bản thân dòng dẫn nhập nêu 1 đích văn bản đã nạp nhưng không có điểm con nào -> sẽ xử lý nếu không phải dẫn nhập "sau đây:"
          if (!/sau\s+đây\s*:\s*$/i.test(trimmed) && lineIngestedTargets.length > 0) {
            for (const targetSh of lineIngestedTargets) {
              pushRecord({
                source_chunk_key: ch.chunk_key,
                source_so_hieu: ch.so_hieu,
                target_so_hieu: targetSh,
                target_dieu: null,
                target_khoan: null,
                target_diem: null,
                action: lineAction,
                raw_text: trimmed,
                effective_date: effectiveDate,
                confidence: 'doc_level',
              });
            }
          }
          continue;
        } else {
          // Reset section action vì đây là khoản tự hoàn chỉnh
          activeSectionAction = null;
          currentKhoanTargetSoHieu = lineIngestedTargets[0] ?? inheritedTargetSoHieu;
        }
      } else if (isKhoanLine) {
        activeSectionAction = null;
        currentKhoanTargetSoHieu = lineIngestedTargets[0] ?? inheritedTargetSoHieu;
      }

      const effectiveAction = lineAction ?? (isDiemLine ? activeSectionAction : null);
      if (!effectiveAction) continue;

      // Xác định văn bản đích cho dòng này:
      // - Nếu dòng nêu rõ số hiệu văn bản (không nằm trong ngoặc đơn ghi chú lịch sử): dùng số hiệu đó (nếu chưa nạp thì BỎ QUA!)
      const explicitLineShs = lineSoHieus;
      let resolvedTargetSoHieu: string | null = null;
      if (explicitLineShs.length > 0) {
        const matched = explicitLineShs
          .map((sh) => ingestedMap.get(normalizeSoHieuKey(sh))?.so_hieu ?? null)
          .find((sh): sh is string => Boolean(sh) && sh !== ch.so_hieu);
        resolvedTargetSoHieu = matched ?? null;
      } else {
        resolvedTargetSoHieu = currentKhoanTargetSoHieu ?? inheritedTargetSoHieu;
      }

      // Chỉ lấy văn bản ĐÃ nạp làm đích
      if (!resolvedTargetSoHieu) continue;

      const parsedTargets = parseTargetsFromDirective(trimmed);
      if (parsedTargets.length > 0) {
        for (const t of parsedTargets) {
          pushRecord({
            source_chunk_key: ch.chunk_key,
            source_so_hieu: ch.so_hieu,
            target_so_hieu: resolvedTargetSoHieu,
            target_dieu: t.dieu,
            target_khoan: t.khoan,
            target_diem: t.diem,
            action: effectiveAction,
            raw_text: trimmed,
            effective_date: effectiveDate,
            confidence: 'parsed',
          });
        }
      } else {
        // Không phân tích được Điều/Khoản cụ thể (vd "Bãi bỏ Phụ lục...", "Hết hiệu lực toàn bộ...") -> ghi doc_level, KHÔNG đoán!
        pushRecord({
          source_chunk_key: ch.chunk_key,
          source_so_hieu: ch.so_hieu,
          target_so_hieu: resolvedTargetSoHieu,
          target_dieu: null,
          target_khoan: null,
          target_diem: null,
          action: effectiveAction,
          raw_text: trimmed,
          effective_date: effectiveDate,
          confidence: 'doc_level',
        });
      }
    }
  }

  const parsedCount = amendments.filter((a) => a.confidence === 'parsed').length;
  const docLevelItems = amendments.filter((a) => a.confidence === 'doc_level');
  return {
    total: amendments.length,
    parsedCount,
    docLevelCount: docLevelItems.length,
    amendments,
    docLevelItems,
  };
}

/**
 * Xây dựng lại toàn bộ chỉ mục `legal_amendments` từ các bảng `legal_documents` và `legal_chunks` hiện có.
 * Không gọi embedding / LLM.
 */
export async function rebuildLegalAmendmentsIndex(
  pool: LegalDbPool
): Promise<AmendmentIndexSummary> {
  const docsRes = await pool.query<AmendmentDocInput>(
    `SELECT so_hieu, sua_doi_van_ban, ngay_hieu_luc, ngay_ban_hanh
       FROM legal_documents
      ORDER BY id ASC`
  );
  const chunksRes = await pool.query<AmendmentChunkInput>(
    `SELECT c.chunk_key, d.so_hieu, c.dieu_so, c.dieu_ten, c.khoan_so, c.level, c.content
       FROM legal_chunks c
       JOIN legal_documents d ON d.id = c.document_id
      WHERE cardinality(d.sua_doi_van_ban) > 0
        AND c.level IN ('dieu', 'khoan', 'diem')
      ORDER BY d.id ASC, c.position ASC`
  );

  const summary = parseAmendmentsFromChunks(docsRes.rows, chunksRes.rows);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM legal_amendments');
    for (const a of summary.amendments) {
      await client.query(
        `INSERT INTO legal_amendments (
           source_chunk_key, source_so_hieu, target_so_hieu,
           target_dieu, target_khoan, target_diem,
           action, raw_text, effective_date, confidence
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          a.source_chunk_key,
          a.source_so_hieu,
          a.target_so_hieu,
          a.target_dieu,
          a.target_khoan,
          a.target_diem,
          a.action,
          a.raw_text,
          a.effective_date,
          a.confidence,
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

  return summary;
}

export interface StoredAmendmentRow {
  source_chunk_key: string;
  source_so_hieu: string;
  target_so_hieu: string;
  target_dieu: string | null;
  target_khoan: string | null;
  target_diem: string | null;
  action: AmendmentAction;
  raw_text: string;
  effective_date: string | Date | null;
  confidence: AmendmentConfidence;
  source_dieu_so?: string | null;
  source_khoan_so?: string | null;
}

/**
 * Truy vấn các bản ghi `legal_amendments` áp dụng cho tập `target_so_hieu` đang xét.
 * Trả rỗng an toàn nếu bảng chưa tồn tại trong mock test tối giản.
 */
export async function queryAmendmentsForTargetDocs(
  pool: Queryable,
  targetSoHieus: string[],
  allowDevOnly: boolean
): Promise<StoredAmendmentRow[]> {
  if (targetSoHieus.length === 0) return [];
  const devFilterSql = allowDevOnly ? 'TRUE' : 'sd.dev_only = false';
  try {
    const res = await pool.query<StoredAmendmentRow>(
      `SELECT a.source_chunk_key, a.source_so_hieu, a.target_so_hieu,
              a.target_dieu, a.target_khoan, a.target_diem,
              a.action, a.raw_text, a.effective_date, a.confidence,
              sc.dieu_so AS source_dieu_so, sc.khoan_so AS source_khoan_so
         FROM legal_amendments a
         JOIN legal_documents sd ON sd.so_hieu = a.source_so_hieu
         LEFT JOIN legal_chunks sc ON sc.chunk_key = a.source_chunk_key
        WHERE ${devFilterSql}
          AND a.target_so_hieu = ANY($1::text[])
        ORDER BY a.id ASC`,
      [targetSoHieus]
    );
    return res.rows;
  } catch {
    return [];
  }
}
