/**
 * Danh sách stopword tiếng Việt dùng cho bộ tách từ FTS trong src/legal/retrieve.ts.
 *
 * Nguyên tắc bảo trì:
 * - Tách hai tập:
 *   1) `VIETNAMESE_STOPWORDS_ACCENTED`: so khớp TRƯỚC khi bỏ dấu (tránh nhầm từ đồng âm không dấu
 *      như "vẫn" vs "vận/văn", "tại" vs "tải/tài", "đang" vs "đăng", "đô" vs "do", "vé" vs "về",
 *      "thì" vs "thị/thi", "cũng" vs "cung", "có" vs "cơ", "đâu" vs "đầu", "từ" vs "tư").
 *   2) `VIETNAMESE_STOPWORDS`: tập dự phòng không dấu (chỉ áp dụng khi người dùng gõ không dấu,
 *      loại trừ các âm tiết dễ trùng thuật ngữ pháp lý).
 * - Các từ đặc thù xuất hiện dày đặc trong kho văn bản (vd "duong", "sat", "dieu", "quy", "dinh")
 *   KHÔNG liệt kê ở đây mà để cơ chế lọc Document Frequency (> LEGAL_FTS_MAX_DF) tự xử lý.
 */

export const VIETNAMESE_STOPWORDS_ACCENTED_LIST: readonly string[] = [
  // Từ nghi vấn & giao tiếp
  'ai',
  'gì',
  'nào',
  'sao',
  'đâu',
  'nhiêu',
  'nhiều',
  'mấy',
  'thế',
  'như',
  'hỏi',
  'biết',
  'xin',
  'vui',

  // Hệ từ, trợ từ, phủ định, tình thái
  'là',
  'có',
  'không',
  'phải',
  'được',
  'bị',
  'đã',
  'đang',
  'sẽ',
  'cần',
  'nên',
  'hay',
  'hoặc',
  'cũng',
  'chỉ',
  'còn',
  'vẫn',
  'rất',

  // Giới từ, liên từ, đại từ chỉ định
  'và',
  'của',
  'cho',
  'với',
  'về',
  'tại',
  'trong',
  'ngoài',
  'trên',
  'dưới',
  'từ',
  'đến',
  'theo',
  'khi',
  'nếu',
  'thì',
  'mà',
  'để',
  'do',
  'bởi',
  'vì',
  'những',
  'các',
  'một',
  'này',
  'kia',
  'đây',
  'ấy',
  'đối',
  'nhằm',
  'bằng',
  'trừ',
  'giữa',
  'trước',
  'sau',
  'gồm',
  'nay',
  'ra',
  'vào',
  'lên',
  'xuống',
  'qua',
  'lại',
];

/** Tập dự phòng không dấu (chỉ khớp khi token người dùng nhập không có dấu). */
export const VIETNAMESE_STOPWORDS_LIST: readonly string[] = [
  'ai',
  'gi',
  'nao',
  'sao',
  'nhieu',
  'nhu',
  'la',
  'khong',
  'phai',
  'duoc',
  'se',
  'nen',
  'hoac',
  'rat',
  'va',
  'cua',
  'voi',
  'trong',
  'ngoai',
  'tren',
  'duoi',
  'den',
  'theo',
  'khi',
  'neu',
  'nhung',
  'cac',
  'mot',
  'nay',
  'kia',
  'ay',
  'nham',
  'giua',
  'truoc',
  'sau',
  'gom',
  'vao',
  'len',
  'xuong',
  'lai',
  'boi',
  'do',
];

export const VIETNAMESE_STOPWORDS_ACCENTED: ReadonlySet<string> = new Set(
  VIETNAMESE_STOPWORDS_ACCENTED_LIST
);

export const VIETNAMESE_STOPWORDS: ReadonlySet<string> = new Set(VIETNAMESE_STOPWORDS_LIST);
