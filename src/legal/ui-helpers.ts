import type { VerifiedCitation } from './chat.js';
import type { ClarificationDocOption } from './retrieve.js';

/**
 * Các hàm tiện ích thuần cho UI chat Legal RAG (L3.1):
 * - Escape HTML chống XSS
 * - Ánh xạ mã warning sang câu tiếng Việt thân thiện (ẩn mã không nhận ra)
 * - Định dạng tiêu đề thẻ citation và câu hỏi nối tiếp cho can_lam_ro
 */

export const LEGAL_CHAT_DISCLAIMER =
  'Công cụ tra cứu, cần đối chiếu văn bản gốc trước khi áp dụng.';

export const MAX_FEEDBACK_NOTE_LENGTH = 500;

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape toàn bộ ký tự đặc biệt HTML để chống XSS. */
export function escapeHtml(input: string): string {
  return String(input).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/** Chuyển chuỗi answer thuần sang HTML an toàn (escape trước rồi mới đổi xuống dòng thành <br>). */
export function renderSafeAnswerHtml(answer: string): string {
  return escapeHtml(answer).replace(/\r\n|\r|\n/g, '<br>');
}

/**
 * Ánh xạ một mã warning sang câu tiếng Việt thân thiện cho người dùng cuối.
 * Trả về `null` với mọi mã không nhận ra / mã kỹ thuật nội bộ -> UI sẽ ẩn, không hiển thị thô.
 */
export function formatWarningMessage(code: string): string | null {
  const trimmed = String(code ?? '').trim();
  if (!trimmed) return null;

  if (trimmed === 'do_khop_thap') {
    return 'Độ khớp với văn bản trong kho ở mức trung bình — nên đối chiếu kỹ điều khoản gốc.';
  }

  if (trimmed === 'llm_khong_du_thong_tin') {
    return 'Các văn bản hiện có trong kho chưa đủ căn cứ để trả lời trực tiếp câu hỏi này.';
  }

  if (trimmed === 'trich_dan_ban_goc_da_bi_sua_doi') {
    return 'Hệ thống đã bỏ qua trích dẫn tới quy định gốc đã bị sửa đổi vì văn bản sửa đổi mới hơn đã có trong ngữ cảnh.';
  }

  if (trimmed.startsWith('trich_dan_')) {
    return 'Một số trích dẫn chưa khớp nguyên văn đã được tự động loại bỏ khi đối chiếu.';
  }

  if (trimmed.startsWith('quy_dinh_da_bi_sua_doi:')) {
    const soHieu = trimmed.slice('quy_dinh_da_bi_sua_doi:'.length).trim();
    if (!soHieu) return null;
    return `Quy định được trích dẫn thuộc ${soHieu} đã có nội dung được sửa đổi, bổ sung bởi văn bản sau.`;
  }

  if (trimmed.startsWith('quy_dinh_da_bi_bai_bo:')) {
    const soHieu = trimmed.slice('quy_dinh_da_bi_bai_bo:'.length).trim();
    if (!soHieu) return null;
    return `Quy định được trích dẫn thuộc ${soHieu} đã bị bãi bỏ một phần hoặc toàn bộ bởi văn bản sau.`;
  }

  if (trimmed.startsWith('phu_luc_chua_nap:')) {
    const rest = trimmed.slice('phu_luc_chua_nap:'.length);
    const sepIdx = rest.indexOf(':');
    if (sepIdx <= 0) return null;
    const soHieu = rest.slice(0, sepIdx).trim();
    const list = rest.slice(sepIdx + 1).trim();
    if (!soHieu || !list) return null;
    return `Một số phụ lục (${list}) của ${soHieu} chưa được nạp vào kho tra cứu.`;
  }

  if (trimmed.startsWith('van_ban_goc_chua_nap:')) {
    const soHieu = trimmed.slice('van_ban_goc_chua_nap:'.length).trim();
    if (!soHieu) return null;
    return `Văn bản gốc ${soHieu} chưa được nạp vào kho tra cứu; câu trả lời có thể chưa đầy đủ.`;
  }

  // Mã không nhận ra (hoặc mã kỹ thuật nội bộ như citation_bi_loai:...) -> ẩn
  return null;
}

/** Ánh xạ danh sách warnings sang câu tiếng Việt thân thiện, loại bỏ mã không nhận ra và khử trùng. */
export function mapWarningsForDisplay(warnings: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of warnings) {
    const msg = formatWarningMessage(w);
    if (!msg || seen.has(msg)) continue;
    seen.add(msg);
    out.push(msg);
  }
  return out;
}

/**
 * Định dạng tiêu đề thẻ trích dẫn theo đúng chuẩn:
 *   "Tên văn bản (số hiệu) – Điều X, Khoản Y, Điểm z"
 */
export function formatCitationTitle(c: Pick<VerifiedCitation, 'ten_van_ban' | 'so_hieu' | 'dieu' | 'khoan' | 'diem'>): string {
  const docPart = c.ten_van_ban ? `${c.ten_van_ban} (${c.so_hieu})` : c.so_hieu;
  const locParts: string[] = [];
  if (c.dieu) locParts.push(`Điều ${c.dieu}`);
  if (c.khoan) locParts.push(`Khoản ${c.khoan}`);
  if (c.diem) locParts.push(`Điểm ${c.diem}`);
  return locParts.length > 0 ? `${docPart} – ${locParts.join(', ')}` : docPart;
}

/**
 * Dựng câu hỏi gửi lại khi người dùng bấm chọn 1 văn bản ở trạng thái `can_lam_ro`.
 * Ví dụ: ("Điều 5", { so_hieu: "67/2026/NĐ-CP", ten_van_ban: "Nghị định..." }) -> "Điều 5 Nghị định 67/2026/NĐ-CP"
 */
export function buildClarificationFollowUpQuestion(
  originalQuestion: string,
  doc: Pick<ClarificationDocOption, 'so_hieu' | 'ten_van_ban' | 'ten_ngan'>
): string {
  const base = originalQuestion.trim();
  const soHieu = doc.so_hieu.trim();
  const nameHint = (doc.ten_ngan || doc.ten_van_ban || '').trim();

  let prefix = '';
  if (/^Luật\b/i.test(nameHint)) {
    prefix = nameHint;
  } else if (/^Nghị\s+định\b/i.test(nameHint) || /NĐ-CP/i.test(soHieu)) {
    prefix = 'Nghị định';
  } else if (/^Thông\s+tư\b/i.test(nameHint) || /TT-/i.test(soHieu)) {
    prefix = 'Thông tư';
  } else if (/^Nghị\s+quyết\b/i.test(nameHint) || /NQ-/i.test(soHieu)) {
    prefix = 'Nghị quyết';
  }

  const docSuffix = prefix && !prefix.includes(soHieu) ? `${prefix} ${soHieu}` : soHieu;
  return base ? `${base} ${docSuffix}` : docSuffix;
}
