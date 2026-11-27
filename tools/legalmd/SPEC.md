# SPEC — Quy chuẩn Markdown Văn bản Pháp luật Việt Nam (`legalmd`)

> Tài liệu này là **hợp đồng dữ liệu** giữa bước chuyển đổi văn bản (`L1a — legalmd`) và các bước downstream (chunking theo Điều/Khoản, embedding, truy xuất RAG). Mọi thay đổi định dạng đầu ra phải cập nhật tài liệu này và kiểm thử tương ứng.

---

## 1. Mục tiêu và nguyên tắc bất biến

1. **Chính xác tuyệt đối cấu trúc pháp lý**: Số Chương, Mục, Điều (kể cả hậu tố như `3a`, `12b`), Khoản (`1.`, `2.`, ...), Điểm (`a)`, `b)`, `c)`, `d)`, `đ)`, `e)`, ...) và Phụ lục phải khớp 100% văn bản gốc.
2. **Bảo toàn nội dung ($\ge 99\%$)**: Không làm mất nội dung, không thêm văn bản ngoài ngữ cảnh cấu trúc đã quy định (`Ngữ cảnh:`, `Chú thích:`, tiêu đề tách Khoản/Điểm).
3. **Không suy đoán khi mơ hồ**: Ví dụ, nếu auto-numbering trong `numbering.xml` không phân giải được, hệ thống phát `WARN` kèm vị trí thay vì đoán số.
4. **An toàn với Markdown/RAG chunker**:
   - Không thụt đầu dòng $\ge 4$ dấu cách (tránh tạo code block ngoài ý muốn).
   - Không tạo heading `###` giả bên trong phần trích dẫn sửa đổi/bổ sung (`quote_mode`).
   - Mỗi chunk heading (`###`, `####`, `#####`) luôn mang hậu tố `[số hiệu]` và dòng `Ngữ cảnh:` ngay dưới để tự đủ ngữ cảnh khi embed độc lập.

---

## 2. Quy ước đặt tên file

File Markdown đầu ra được đặt tên theo trường `so_hieu` trong `metadata/documents.yaml`:

- Thay `/` bằng `-`.
- Chuyển tiếng Việt có dấu sang ASCII không dấu (`Đ`/`đ` $\to$ `D`/`d`, giữ nguyên chữ hoa/thường theo ký hiệu gốc).
- Loại bỏ ký tự không hợp lệ cho tên file, gộp dấu `-` liên tiếp.

Ví dụ:
- `67/2026/NĐ-CP` $\to$ `67-2026-ND-CP.md`
- `56/2025/QH15` $\to$ `56-2025-QH15.md`
- `12/2024/TT-BGTVT` $\to$ `12-2024-TT-BGTVT.md`

---

## 3. Metadata nguồn (`metadata/documents.yaml`) & Frontmatter YAML

### 3.1. File `metadata/documents.yaml`

Lưu thông tin nhập tay cho từng văn bản:

```yaml
documents:
  - so_hieu: "67/2026/NĐ-CP"
    loai_van_ban: "Nghị định"
    ten_van_ban: "Quy định chi tiết một số điều của Luật Đường sắt"
    co_quan_ban_hanh: "Chính phủ"
    ngay_ban_hanh: "2026-03-15"
    ngay_hieu_luc: "2026-05-01"
    trang_thai: "con_hieu_luc"
    sua_doi_van_ban: []
    nguon_url: "https://vbpl.vn/..."
    bi_danh:
      - "NĐ 67"
      - "Nghị định 67"
    # Tùy chọn: tên file .docx trong data/raw/ nếu khác quy tắc slug từ so_hieu
    raw_file: "67-2026-ND-CP.docx"
```

### 3.2. Frontmatter YAML trong file `.md`

Bắt đầu từ dòng 1, bao quanh bởi `---`:

| Trường | Bắt buộc | Kiểu / Ràng buộc | Ghi chú |
| --- | --- | --- | --- |
| `so_hieu` | Có | `string` không rỗng | Ví dụ: `"67/2026/NĐ-CP"` |
| `loai_van_ban` | Có | `string` không rỗng | Ví dụ: `"Luật"`, `"Nghị định"`, `"Thông tư"` |
| `ten_van_ban` | Có | `string` không rỗng | Tên chính thức của văn bản |
| `ngay_ban_hanh` | Có | `string` (`YYYY-MM-DD`) | Ngày ban hành theo ISO 8601 |
| `trang_thai` | Có | Enum 4 giá trị | `con_hieu_luc`, `het_hieu_luc_mot_phan`, `het_hieu_luc`, `chua_co_hieu_luc` |
| `co_quan_ban_hanh` | Tùy chọn | `string` | Cơ quan ban hành |
| `ngay_hieu_luc` | Tùy chọn | `string` (`YYYY-MM-DD`) | Ngày có hiệu lực |
| `sua_doi_van_ban` | Tùy chọn | `list[string]` | Danh sách số hiệu văn bản bị sửa đổi/bổ sung |
| `nguon` | Tùy chọn | `string` | Ánh xạ từ `nguon_url` (hoặc `nguon`) trong `documents.yaml` |
| `bi_danh` | Tùy chọn | `list[string]` | Tên gọi tắt / bí danh phục vụ truy xuất RAG |

---

## 4. Cấu trúc phân cấp Heading

| Cấp | Thành phần | Mẫu chuẩn | Ví dụ |
| --- | --- | --- | --- |
| `#` (H1) | Tiêu đề văn bản | `# <Loại> <số hiệu> — <tên>` | `# Nghị định 67/2026/NĐ-CP — Quy định chi tiết...` |
| `##` (H2) | Căn cứ ban hành | `## Căn cứ ban hành` | `## Căn cứ ban hành` |
| `##` (H2) | Chương | `## Chương <Số>. <TÊN CHƯƠNG>` | `## Chương II. QUY HOẠCH ĐƯỜNG SẮT` |
| `##` (H2) | Mục (thuộc Chương) | `## Chương <Số> – Mục <Số>. <Tên mục>` | `## Chương II – Mục 1. Đầu tư xây dựng` |
| `##` (H2) | Mục (không có Chương) | `## Mục <Số>. <Tên mục>` | `## Mục 1. Quy định chung` |
| `###` (H3) | Điều | `### Điều <Số>. <Tên điều> [<số hiệu>]` | `### Điều 5. Phạm vi điều chỉnh [67/2026/NĐ-CP]` |
| `####` (H4) | Khoản (khi tách Điều dài) | `#### Khoản <N> – Điều <X> [<số hiệu>]` | `#### Khoản 2 – Điều 5 [67/2026/NĐ-CP]` |
| `#####` (H5) | Điểm (khi tách Khoản dài) | `##### Điểm <c> – Khoản <N> – Điều <X> [<số hiệu>]` | `##### Điểm đ – Khoản 2 – Điều 5 [67/2026/NĐ-CP]` |
| `##` (H2) | Tiêu đề Phụ lục | `## PHỤ LỤC <Số>. <Tên phụ lục>` | `## PHỤ LỤC I. Danh mục dự án` |
| `###` (H3) | Khối Phụ lục | `### Phụ lục <Số> [<số hiệu>]` | `### Phụ lục I [67/2026/NĐ-CP]` |

Quy tắc bổ sung:
- Nếu Điều không có tên riêng: `### Điều <Số> [<số hiệu>]`.
- Nếu Chương không có tên: `## Chương <Số>`.
- Nếu Phụ lục không có số hiệu riêng: `## PHỤ LỤC. <Tên>` (hoặc `## PHỤ LỤC`) và `### Phụ lục [<số hiệu>]`.
- Số Chương/Mục hỗ trợ cả chữ số La Mã (`I, II, III, IV...`) và chữ số Ả Rập (`1, 2, 3...`).
- Số Điều hỗ trợ hậu tố chữ cái tiếng Việt: `\d+[a-zđ]?` (ví dụ `3a`, `12b`, `15đ`).
- **Mọi** dòng `###`, `####`, `#####` **bắt buộc** kết thúc bằng ` [<số hiệu>]`.

---

## 5. Dòng ngữ cảnh (`Ngữ cảnh:`)

Ngay dòng liền sau mỗi heading `###`, `####`, `#####` phải có **đúng 1 dòng** văn bản thường (không in đậm/nghiêng, không quote):

- Điều (có Chương, có Mục):
  `Ngữ cảnh: <Loại> <số hiệu> – Chương <C> – Mục <M> – Điều <X>`
- Điều (có Chương, không Mục):
  `Ngữ cảnh: <Loại> <số hiệu> – Chương <C> – Điều <X>`
- Điều (không có Chương):
  `Ngữ cảnh: <Loại> <số hiệu> – Điều <X>`
- Khoản (khi tách Điều dài):
  `Ngữ cảnh: ... – Điều <X> – Khoản <N>`
- Điểm (khi tách Khoản dài):
  `Ngữ cảnh: ... – Điều <X> – Khoản <N> – Điểm <c>`
- Phụ lục:
  `Ngữ cảnh: <Loại> <số hiệu> – Phụ lục <ID>` (hoặc `Ngữ cảnh: <Loại> <số hiệu> – Phụ lục`)

Sau dòng `Ngữ cảnh:` là 1 dòng trống trước khi vào nội dung.

---

## 6. Định dạng Khoản, Điểm, Gạch đầu dòng

- **Khoản**: Giữ nguyên số gốc dạng văn bản thường ở đầu dòng: `1. Nội dung...`, `2. Nội dung...` (không thụt đầu dòng).
- **Điểm**: Giữ nguyên chữ cái gốc ở đầu dòng, kể cả `đ)`: `a) Nội dung...`, `d) ...`, `đ) ...`, `e) ...` (không thụt đầu dòng).
- **Gạch đầu dòng**: Chuẩn hóa về `- ` (thụt tối đa 2 dấu cách khi lồng dưới Điểm/Khoản; tuyệt đối không thụt $\ge 4$ dấu cách).
- Mỗi Khoản, Điểm, đoạn văn cách nhau bằng dòng trống hoặc xuống dòng rõ ràng để đọc và chunk nhất quán.

---

## 7. Tách Điều dài / Khoản dài

- Công thức ước lượng token mặc định (cấu hình được qua CLI):
  $$\text{tokens}(s) = \left\lceil \frac{\operatorname{len}(s)}{\text{chars\_per\_token}} \right\rceil, \quad \text{mặc định } \text{chars\_per\_token} = 3.5$$
- Ngưỡng mặc định: `max_tokens = 1200` (cấu hình được).
- Quy tắc tách:
  1. Nếu tổng ước lượng token của một Điều $\le$ `max_tokens`: giữ nguyên trong `### Điều ...`.
  2. Nếu tổng token của Điều $>$ `max_tokens` **và** Điều có ít nhất 1 Khoản đánh số:
     - Giữ `### Điều X. Tên điều [số hiệu]`, dòng `Ngữ cảnh:`, và phần dẫn nhập (nếu có trước Khoản 1).
     - Tách từng Khoản bằng `#### Khoản N – Điều X [số hiệu]` + dòng `Ngữ cảnh: ... – Điều X – Khoản N` + nguyên văn `N. ...` và các Điểm/bảng trực thuộc.
  3. Nếu một Khoản sau khi tách vẫn có ước lượng token $>$ `max_tokens` **và** Khoản có các Điểm (`a)`, `b)`, ...):
     - Giữ `#### Khoản N – Điều X [số hiệu]`, dòng `Ngữ cảnh:`, và câu dẫn của Khoản.
     - Tách từng Điểm bằng `##### Điểm c – Khoản N – Điều X [số hiệu]` + dòng `Ngữ cảnh: ... – Điều X – Khoản N – Điểm c` + nguyên văn `c) ...`.
  4. Nếu một Điều (không có Khoản) hoặc một Khoản (không có Điểm) vẫn vượt ngưỡng: **không tự tạo** Khoản/Điểm giả; giữ nguyên và `validate.py` phát `WARN`.

---

## 8. Quy chuẩn Bảng (`tables.py`)

1. **Bảng thông thường**: Xuất dạng GFM Markdown table (`| ... |` + `| --- |`).
   - Ký tự `|` trong ô được escape thành `\|`.
   - Xuống dòng trong ô chuyển thành `<br>`.
2. **Ô gộp (merged cells)**:
   - Xử lý trực tiếp từ OOXML `w:gridSpan` (gộp ngang) và `w:vMerge` (gộp dọc).
   - Với bảng phù hợp GFM: **unmerge** và lặp lại giá trị của ô gộp vào toàn bộ các ô con.
3. **Bảng quá phức tạp** $\to$ giữ nguyên `<table>` HTML (có `<thead>`, `<tbody>`, `<tr>`, `<th>`, `<td>`, giữ `colspan`/`rowspan`), không được làm mất dữ liệu. Các tiêu chí fallback sang HTML:
   - Có bảng lồng bên trong ô (nested table).
   - Có tiêu đề nhiều tầng (`>= 2` dòng tiêu đề có gộp ô ngang/dọc phức tạp).
   - Số cột vượt ngưỡng (mặc định `> 12` cột) hoặc lưới cột không đều không thể ánh xạ sạch sang GFM.
4. **Bảng dài**:
   - Khi số dòng dữ liệu vượt ngưỡng `max_table_rows` (mặc định `30`) hoặc ước lượng token của bảng vượt `max_tokens`: tách thành nhiều nhóm dòng, **lặp lại dòng tiêu đề cột** ở mỗi nhóm.
   - Chèn comment đánh dấu `<!-- table-continuation -->` ngay trước phần tiếp theo để validator đếm đúng số bảng logic (1 bảng gốc = 1 bảng logic) và tránh phạt trùng lặp header trong kiểm tra bảo toàn nội dung.
5. **Bảng bố cục boilerplate**: Bảng 2 cột không viền chứa Quốc hiệu/Tiêu ngữ ở đầu văn bản hoặc bảng chữ ký/`Nơi nhận:` ở cuối phần thân (trước Phụ lục) được phân loại là bảng boilerplate và loại bỏ; thống kê riêng trong báo cáo validate.

---

## 9. Chế độ trích dẫn sửa đổi/bổ sung (`quote_mode`)

Áp dụng cho Nghị định/Thông tư/Luật sửa đổi, bổ sung:

- Khi gặp câu dẫn kết thúc bằng `như sau:` (hoặc `như sau:` kèm dấu ngoặc kép mở trên cùng dòng), các đoạn nằm trong cặp ngoặc kép `“...”` (hoặc `"..."`) kế tiếp đi vào `quote_mode`.
- Trong `quote_mode`:
  - Toàn bộ dòng được render dạng blockquote Markdown (`> ...`).
  - **Không** nhận diện hay tạo heading `##` / `###` / `####` / `#####` (kể cả khi nội dung trích có dòng bắt đầu bằng `Điều 5.` hoặc `Chương II.`).
- Theo dõi độ sâu dấu ngoặc kép cân bằng để không đóng sớm khi gặp cụm từ nằm trong ngoặc kép nội bộ trên cùng dòng.
- `quote_mode` phải đóng gọn khi kết thúc ngoặc kép đóng. Nếu gặp ranh giới cấu trúc lớn (`Chương`, `PHỤ LỤC`) hoặc hết file khi chưa đóng: cưỡng bức đóng và phát `WARN`/`FAIL`.

---

## 10. Footnote / Chú thích

- Trích xuất cả footnote/endnote gốc của Word (`word/footnotes.xml`, `word/endnotes.xml` thông qua `<w:footnoteReference>` / `<w:endnoteReference>`) lẫn đoạn chú thích inline (`Footnote Text`, `Chú thích:`, `Ghi chú:`).
- Đặt tập trung ở **cuối Điều tương ứng** (hoặc cuối Phụ lục/Căn cứ nếu nằm tại đó) theo dạng:
  `Chú thích: [1] Nội dung chú thích...` (hoặc `Chú thích: Nội dung...` nếu không có số thứ tự).

---

## 11. Chuẩn hóa Unicode & Loại bỏ thành phần thừa

- **Unicode**:
  - Chuẩn hóa **NFC**.
  - Sửa `Ð` (U+00D0) $\to$ `Đ` (U+0110) và `ð` (U+00F0) $\to$ `đ` (U+0111).
  - Thay NBSP (`\u00A0`, `\u202F`) thành dấu cách thường; xóa zero-width (`\u200B`, `\u200C`, `\u200D`, `\uFEFF`, `\u2060`), soft hyphen (`\u00AD`) và ký tự điều khiển C0/C1 không hợp lệ.
  - Gộp nhiều dấu cách liên tiếp thành 1 dấu cách; bỏ khoảng trắng đầu/cuối dòng.
- **Loại bỏ**:
  - Quốc hiệu (`CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM`), Tiêu ngữ (`Độc lập - Tự do - Hạnh phúc`), dòng gạch ngang trang trí.
  - Khối tên cơ quan ban hành / `Số:` / địa danh ngày tháng ở phần tiêu đề trang đầu (đã có trong frontmatter).
  - Khối `Nơi nhận:` và chữ ký/đóng dấu cuối phần thân văn bản (lưu ý: **bảo toàn** toàn bộ `PHỤ LỤC` xuất hiện sau khối chữ ký).
  - Header/footer từ mọi section Word (`header`, `footer`, `first_page_*`, `even_page_*`), các dòng ngắn lặp lại $\ge 3$ lần ở thân văn bản, và mẫu số trang / Công báo (`Trang 1/20`, `- 12 -`, `CÔNG BÁO/Số ...`).

---

## 12. Tiêu chí kiểm chứng (`validate.py`)

Mỗi file `.md` được kiểm tra và xuất báo cáo JSON tại `data/reports/<slug>.json` với 2 mức nghiêm trọng: `FAIL` (lỗi bắt buộc sửa, exit code khác 0) và `WARN` (cảnh báo cần duyệt).

| Mã kiểm tra | Mức mặc định | Mô tả |
| --- | --- | --- |
| `frontmatter_schema` | `FAIL` | Đủ trường bắt buộc, đúng kiểu ngày ISO, đúng enum `trang_thai`, danh sách đúng kiểu |
| `heading_suffix_and_context` | `FAIL` | Mọi `###`, `####`, `#####` kết thúc đúng `[<so_hieu>]` và dòng liền sau là `Ngữ cảnh: ...` |
| `article_sequence` | `FAIL` | Số Điều tuần tự (hỗ trợ `3a`, `3đ`...), không trùng lặp, không lùi số, không nhảy cóc |
| `clause_sequence` | `FAIL` | Khoản trong mỗi Điều (ngoài quote/bảng/Phụ lục) bắt đầu từ `1` và tuần tự |
| `point_sequence` | `FAIL` / `WARN` | Điểm bắt đầu từ `a)`, đúng thứ tự bảng chữ cái pháp lý (`a, b, c, d, đ, e, ...`); thiếu `đ` giữa `d` và `e` phát `WARN` |
| `article_count_match` | `FAIL` | Số `### Điều` trong `.md` khớp với bộ đếm regex độc lập trên text gốc `.docx` |
| `table_count_match` | `FAIL` | Số bảng logic trong `.md` bằng số bảng nội dung trong `.docx` |
| `content_preservation` | `FAIL` | Tỷ lệ bảo toàn nội dung (chuẩn hóa hai phía, bỏ cú pháp MD) $\ge 99\%$ |
| `unicode_cleanliness` | `FAIL` | Không còn `Ð`, `ð`, NBSP, zero-width, soft hyphen, ký tự điều khiển; chuẩn NFC |
| `quote_mode_integrity` | `FAIL` | `quote_mode` đóng đủ, không có heading (`###`...) bên trong blockquote `>` |
| `token_distribution` | `WARN` / `INFO` | Thống kê phân bố token mỗi Điều (`min/max/mean/median/p95`); phát `WARN` cho Điều/Khoản vượt `max_tokens` mà chưa tách |
| `unresolved_numbering` | `WARN` | Các đoạn có auto-numbering trong `.docx` không phân giải được từ `numbering.xml` |

---

## 13. Giao diện dòng lệnh (CLI)

```bash
# Chuyển đổi một hoặc nhiều file .docx sang Markdown chuẩn
legalmd convert data/raw/*.docx --meta metadata/documents.yaml --out data/normalized/

# Kiểm chứng 1 file hoặc toàn bộ thư mục normalized (xuất JSON report vào data/reports/)
legalmd validate data/normalized/ --raw-dir data/raw/ --report-dir data/reports/

# Xuất báo cáo HTML side-by-side (docx vs md) cho 10 Điều ngẫu nhiên + mọi bảng
legalmd review "67/2026/NĐ-CP" --normalized-dir data/normalized/ --raw-dir data/raw/
```
