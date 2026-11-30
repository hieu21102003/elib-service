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
- `TEST/0000/NĐ-CP` $\to$ `TEST-0000-ND-CP.md`
- `56/2025/QH15` $\to$ `56-2025-QH15.md`
- `12/2024/TT-BGTVT` $\to$ `12-2024-TT-BGTVT.md`

---

## 3. Metadata nguồn (`metadata/documents.yaml`) & Frontmatter YAML

### 3.1. File `metadata/documents.yaml`

Lưu thông tin nhập tay **chỉ do người dùng cung cấp** cho từng văn bản thật (không tự điền sẵn dữ liệu giả cho văn bản thật; khi chưa có văn bản thật thì để `documents: []` kèm mẫu chú thích):

```yaml
documents:
  - so_hieu: "TEST/0000/NĐ-CP"
    fixture: true
    loai_van_ban: "Nghị định"
    ten_van_ban: "Văn bản kiểm thử tổng hợp"
    # Tùy chọn: tên ngắn hiển thị trong H1 và dòng Ngữ cảnh (vd "Luật Đường sắt")
    ten_ngan: "Nghị định kiểm thử"
    co_quan_ban_hanh: "Cơ quan kiểm thử"
    ngay_ban_hanh: "2026-01-01"
    ngay_hieu_luc: "2026-01-01"
    trang_thai: "con_hieu_luc"
    sua_doi_van_ban: []
    nguon_url: "https://example.invalid/fixture"
    bi_danh:
      - "TEST 0000"
    # Tùy chọn: tên file .docx trong data/raw/ nếu khác quy tắc slug từ so_hieu
    raw_file: "TEST-0000-ND-CP.docx"
    # Tùy chọn: danh sách số Điều được phép vắng (ví dụ văn bản hợp nhất có Điều bị xóa hẳn số)
    allowed_article_gaps: []
```

### 3.2. Cách ly dữ liệu fixture (BẮT BUỘC cho bước ingest)

- Mọi dữ liệu kiểm thử/fixture **phải** dùng `so_hieu` bắt đầu bằng `"TEST"` (mặc định `"TEST/0000/NĐ-CP"`, tên file `TEST-0000-ND-CP`) và gắn `fixture: true` trong metadata lẫn frontmatter `.md`.
- **Hợp đồng bắt buộc cho bước ingest (RAG ingestion):** Bước ingest **PHẢI từ chối** (không index, không đưa vào kho vector/CSDL) bất kỳ file `.md` nào có `fixture: true` trong frontmatter **hoặc** `so_hieu` bắt đầu bằng `"TEST"` (không phân biệt hoa/thường).

### 3.3. Frontmatter YAML trong file `.md`

Bắt đầu từ dòng 1, bao quanh bởi `---`:

| Trường | Bắt buộc | Kiểu / Ràng buộc | Ghi chú |
| --- | --- | --- | --- |
| `so_hieu` | Có | `string` không rỗng | Ví dụ: `"TEST/0000/NĐ-CP"` (fixture) hoặc số hiệu thật |
| `loai_van_ban` | Có | `string` không rỗng | Ví dụ: `"Luật"`, `"Nghị định"`, `"Thông tư"` |
| `ten_van_ban` | Có | `string` không rỗng | Tên chính thức của văn bản |
| `ten_ngan` | Tùy chọn | `string` không rỗng | Tên ngắn hiển thị trong H1 và `Ngữ cảnh:` (vd `"Luật Đường sắt"`; Nghị định dùng tên ngắn tự đặt) |
| `ngay_ban_hanh` | Có | `string` (`YYYY-MM-DD`) | Ngày ban hành theo ISO 8601 |
| `trang_thai` | Có | Enum 4 giá trị | `con_hieu_luc`, `het_hieu_luc_mot_phan`, `het_hieu_luc`, `chua_co_hieu_luc` |
| `co_quan_ban_hanh` | Tùy chọn | `string` | Cơ quan ban hành |
| `ngay_hieu_luc` | Tùy chọn | `string` (`YYYY-MM-DD`) | Ngày có hiệu lực |
| `ban_hop_nhat` | Tùy chọn | `string` | Số hiệu văn bản hợp nhất (ví dụ: `"75/VBHN-VPQH"`) |
| `sua_doi_van_ban` | Tùy chọn | `list[string]` | Danh sách số hiệu văn bản bị sửa đổi/bổ sung |
| `nguon` | Tùy chọn | `string` | Ánh xạ từ `nguon_url` (hoặc `nguon`) trong `documents.yaml` |
| `bi_danh` | Tùy chọn | `list[string]` | Tên gọi tắt / bí danh phục vụ truy xuất RAG |
| `fixture` | Tùy chọn | `boolean` | Gắn `true` cho văn bản kiểm thử; bước ingest **PHẢI từ chối** |
| `dev_only` | Tùy chọn | `boolean` | Gắn `true` bởi `legalmd promote --dev` khi ghi vào `data/dev_normalized/` |
| `dev_only_ly_do` | Tùy chọn | `list[string]` | Danh sách FAIL thuộc nhóm `pdf_quality_check`/`garbled_ocr_page` khiến file chỉ dùng cho dev |

### 3.4. Quy trình `promote` & cách ly `data/dev_normalized/` (BẮT BUỘC cho bước ingest)

- **`data/normalized/`** (được commit): chỉ chứa văn bản đã kiểm chứng đạt **0 FAIL** thông qua `legalmd promote <so_hieu>`.
- **`data/dev_normalized/`** (nằm trong `.gitignore`, **không** commit): chỉ chứa văn bản được đưa lên bằng `legalmd promote <so_hieu> --dev` khi **mọi** FAIL còn lại đều thuộc nhóm `pdf_quality_check`/`garbled_ocr_page` (từ chối `--dev` nếu còn bất kỳ FAIL nào khác như `article_sequence`, `clause_sequence`, `khoan_numbers_preserved`, `content_preservation`, `pdf_content_preservation`, `frontmatter_schema`...). File trong `data/dev_normalized/` luôn được gắn `dev_only: true` và `dev_only_ly_do` trong frontmatter.
- **Hợp đồng bắt buộc cho bước ingest (RAG ingestion):**
  1. Mặc định bước ingest **CHỈ** đọc thư mục `data/normalized/` và **từ chối** mọi file có `dev_only: true`.
  2. Chỉ được đọc `data/dev_normalized/` khi thỏa đồng thời cả hai điều kiện: truyền **cờ rõ ràng** (ví dụ `--include-dev-only`) **VÀ** đặt biến môi trường `ELIB_ALLOW_DEV_ONLY=1`.
  3. **BẮT BUỘC từ chối** (fail-fast) việc đọc `data/dev_normalized/` hoặc file có `dev_only: true` khi `NODE_ENV=production` (bất kể cờ hay `ELIB_ALLOW_DEV_ONLY`).

Trong `documents.yaml`, hỗ trợ thêm các trường điều phối nguồn (không xuất ra frontmatter):
- `file_nguon` (hoặc `raw_file`): tên file `.docx`/`.pdf` nguồn trong `data/raw/` khi tên file không theo slug `so_hieu` (ví dụ `75-vbhn-vpqh.pdf` cho `95/2025/QH15`). Nếu cùng `so_hieu` có cả `.docx` và `.pdf`, pipeline ưu tiên `.docx` và ghi chú vào báo cáo.
- `allowed_article_gaps`: danh sách số Điều được phép vắng.

---

## 4. Cấu trúc phân cấp Heading

| Cấp | Thành phần | Mẫu chuẩn | Ví dụ |
| --- | --- | --- | --- |
| `#` (H1) | Tiêu đề văn bản | `# <ten_ngan hoặc Loại> <số hiệu> — <tên>` (rút gọn `# <ten_ngan> <số hiệu>` nếu `ten_ngan` trùng `ten_van_ban`) | `# Luật Đường sắt 95/2025/QH15` hoặc `# Nghị định TEST/0000/NĐ-CP — Quy định chi tiết...` |
| `##` (H2) | Nguồn hợp nhất (cấp `can_cu`) | `## Văn bản hợp nhất – nguồn sửa đổi` | `## Văn bản hợp nhất – nguồn sửa đổi` |
| `##` (H2) | Căn cứ ban hành | `## Căn cứ ban hành` | `## Căn cứ ban hành` |
| `##` (H2) | Chương | `## Chương <Số>. <TÊN CHƯƠNG>` | `## Chương II. QUY HOẠCH ĐƯỜNG SẮT` |
| `##` (H2) | Mục (thuộc Chương) | `## Chương <Số> – Mục <Số>. <Tên mục>` | `## Chương II – Mục 1. Đầu tư xây dựng` |
| `##` (H2) | Mục (không có Chương) | `## Mục <Số>. <Tên mục>` | `## Mục 1. Quy định chung` |
| `###` (H3) | Điều | `### Điều <Số>. <Tên điều> [<số hiệu>]` | `### Điều 5. Phạm vi điều chỉnh [TEST/0000/NĐ-CP]` |
| `####` (H4) | Khoản (khi tách Điều dài) | `#### Khoản <N> – Điều <X> [<số hiệu>]` | `#### Khoản 2 – Điều 5 [TEST/0000/NĐ-CP]` |
| `#####` (H5) | Điểm (khi tách Khoản dài) | `##### Điểm <c> – Khoản <N> – Điều <X> [<số hiệu>]` | `##### Điểm đ – Khoản 2 – Điều 5 [TEST/0000/NĐ-CP]` |
| `##` (H2) | Tiêu đề Phụ lục | `## PHỤ LỤC <Số>. <Tên phụ lục>` | `## PHỤ LỤC I. Danh mục dự án` |
| `###` (H3) | Khối Phụ lục | `### Phụ lục <Số> [<số hiệu>]` | `### Phụ lục I [TEST/0000/NĐ-CP]` |

Quy tắc bổ sung:
- Nếu Điều không có tên riêng: `### Điều <Số> [<số hiệu>]`.
- Dòng dạng `Điều N. (được bãi bỏ)` vẫn là một Điều hợp lệ và được giữ nguyên trong `.md`.
- Nếu Chương không có tên: `## Chương <Số>`.
- Nếu Phụ lục không có số hiệu riêng: `## PHỤ LỤC. <Tên>` (hoặc `## PHỤ LỤC`) và `### Phụ lục [<số hiệu>]`.
- Số Chương/Mục hỗ trợ cả chữ số La Mã (`I, II, III, IV...`) và chữ số Ả Rập (`1, 2, 3...`).
- Số Điều hỗ trợ hậu tố chữ cái tiếng Việt: `\d+[a-zđ]?` (ví dụ `3a`, `12b`, `15đ`).
- **Mọi** dòng `###`, `####`, `#####` **bắt buộc** kết thúc bằng ` [<số hiệu>]`.

---

## 5. Dòng ngữ cảnh (`Ngữ cảnh:`)

Ngay dòng liền sau mỗi heading `###`, `####`, `#####` phải có **đúng 1 dòng** văn bản thường (không in đậm/nghiêng, không quote). Đặt `<Nhãn>` = `ten_ngan` (nếu có trong metadata/frontmatter), ngược lại `<Nhãn>` = `loai_van_ban`:

- Điều (có Chương, có Mục):
  `Ngữ cảnh: <Nhãn> <số hiệu> – Chương <C> – Mục <M> – Điều <X>`
- Điều (có Chương, không Mục):
  `Ngữ cảnh: <Nhãn> <số hiệu> – Chương <C> – Điều <X>`
- Điều (không có Chương):
  `Ngữ cảnh: <Nhãn> <số hiệu> – Điều <X>`
- Khoản (khi tách Điều dài):
  `Ngữ cảnh: ... – Điều <X> – Khoản <N>`
- Điểm (khi tách Khoản dài):
  `Ngữ cảnh: ... – Điều <X> – Khoản <N> – Điểm <c>`
- Phụ lục:
  `Ngữ cảnh: <Nhãn> <số hiệu> – Phụ lục <ID>` (hoặc `Ngữ cảnh: <Nhãn> <số hiệu> – Phụ lục`)

Sau dòng `Ngữ cảnh:` là 1 dòng trống trước khi vào nội dung.

> **Hợp đồng bắt buộc cho bước ingest:** Bước ingest **PHẢI** dựng `heading_path` từ **YAML frontmatter + cấu trúc heading Markdown** (`#`, `##`, `###`, `####`, `#####`), **KHÔNG phụ thuộc** vào việc parse dòng `Ngữ cảnh:`. Dòng `Ngữ cảnh:` chỉ đóng vai trò làm giàu ngữ cảnh ngữ nghĩa cho văn bản chunk khi embed và đọc trực tiếp.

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
- Ngưỡng mặc định: `max_tokens = 1100` (cấu hình được qua `--max-tokens`).
  - *Lưu ý hiệu chuẩn:* công thức ước lượng `len(s) / 3.5` đang thấp hơn khoảng **~33%** so với số token thật (Gemini `countTokens`) ở các chunk dài hoặc có bảng Markdown/HTML, nên ngưỡng **1100 token ước lượng ≈ ~1450 token thật** (an toàn dưới trần `LEGAL_EMBED_MAX_TOKENS=2040` và tránh pha loãng embedding trên Điều dài sửa nhiều luật như Điều 56 Luật Đường sắt).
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
   - **Ngắt dòng trong ô PDF**: Các dòng ngắt cứng do tràn độ rộng cột trong cùng một đoạn của ô được **nối bằng khoảng trắng** (KHÔNG chèn `<br>` giữa các dòng của cùng một đoạn). Chỉ giữ `<br>` khi có đoạn riêng thực sự trong ô (khoảng cách dọc giữa hai dòng lớn hơn rõ rệt so với khoảng cách dòng thường).
   - **Bảng không có dòng tiêu đề** (ví dụ bảng trích sửa đổi phụ lục mà dòng 0 đã là dữ liệu như cột 1 là số mục `3`, `17`, `36`): xuất dòng tiêu đề GFM **rỗng** (`|   |   |   |`) để dòng dữ liệu đầu tiên không bị biến thành tiêu đề; chèn `<!-- bang-khong-co-tieu-de trang N -->` (hoặc `<!-- bang-khong-co-tieu-de -->` nếu không có số trang) ngay trước bảng và phát `WARN` (`bang_khong_co_tieu_de`).
   - **Bảng kéo qua trang trong PDF**: tự động gộp bảng liên tiếp cùng số cột và lề trái; nếu bảng có dòng tiêu đề lặp lại ở đầu trang tiếp theo thì loại bỏ dòng tiêu đề lặp đó (ghi nhận vào danh sách dropped để kiểm tra bảo toàn nội dung).
   - **Bảng trong Điều sửa đổi văn bản khác**: nếu bảng nằm ngay sau câu dẫn sửa đổi (`... như sau:`) mà không nằm trong `quote_mode` (blockquote `>`), pipeline giữ nguyên dạng bảng chuẩn (không tự đổi hành vi khi chưa chắc chắn) và phát `WARN` (`table_outside_quote_mode`) kèm chỉ dẫn rà soát.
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
  - **Quy tắc cho tách chunk & bước ingest:** Các dòng đánh số Khoản (`> 1. ...`, `> 2. ...`) nằm bên trong blockquote (`quote_mode`) là nội dung trích dẫn của văn bản được sửa đổi, **KHÔNG phải Khoản của Điều chứa nó**. Khi tách Điều dài thành `#### Khoản N – Điều X`, pipeline và bộ ingest **CHỈ** dùng các Khoản nằm ngoài blockquote.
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

- **Độ bền OOXML cho file `.docx` thực tế**:
  - **Tracked changes**: `w:ins` và `w:moveTo` lấy nội dung; `w:del`, `w:delText` và `w:moveFrom` bỏ; phát `WARN` (`tracked_changes_detected`) nếu văn bản có thay đổi theo dõi.
  - **Văn bản ẩn & Textbox**: run có `w:vanish` (đang bật) bị bỏ qua; mọi `w:txbxContent` phát `WARN` (`textbox_content`) kèm vị trí và trích đoạn để không mất dữ liệu âm thầm.
  - **Inline container & Word fields**: hỗ trợ `w:hyperlink`, `w:fldSimple`, `w:fldChar`/`w:instrText` (chỉ lấy kết quả hiển thị giữa `separate` và `end`, bỏ mã trường), `w:smartTag`, `w:sdt` lồng nhiều cấp.
  - **Ký tự đặc biệt & ngắt dòng mềm**: `w:br` trong một paragraph — nếu đoạn sau bắt đầu bằng mẫu Khoản (`1. `) hoặc Điểm (`a) `) hoặc gạch đầu dòng/heading thì tách thành đoạn/dòng riêng; `w:tab` chuyển thành khoảng trắng; `w:noBreakHyphen` chuyển thành `-`; bỏ `w:comment*` và `w:bookmark*`.

---

## 12. Tiêu chí kiểm chứng (`validate.py`)

Mỗi file `.md` được kiểm tra và xuất báo cáo JSON tại `data/reports/<slug>.json` với 2 mức nghiêm trọng: `FAIL` (lỗi bắt buộc sửa, exit code khác 0) và `WARN` (cảnh báo cần duyệt).

| Mã kiểm tra | Mức mặc định | Mô tả |
| --- | --- | --- |
| `frontmatter_schema` | `FAIL` | Đủ trường bắt buộc, đúng kiểu ngày ISO, đúng enum `trang_thai`, danh sách đúng kiểu |
| `heading_suffix_and_context` | `FAIL` | Mọi `###`, `####`, `#####` kết thúc đúng `[<so_hieu>]` và dòng liền sau là `Ngữ cảnh: ...` |
| `article_sequence` | `FAIL` | Số Điều tuần tự (hỗ trợ `3a`, `3đ`..., giữ `Điều N. (được bãi bỏ)`), không trùng lặp/lùi số; tôn trọng `allowed_article_gaps` trong `documents.yaml` và ghi rõ các khoảng nhảy được cho phép |
| `clause_sequence` | `FAIL` | Khoản trong mỗi Điều (ngoài quote/bảng/Phụ lục) bắt đầu từ `1` và tuần tự |
| `khoan_numbers_preserved` | `FAIL` | Với mỗi Điều, danh sách số Khoản trong `.md` (xuất hiện dạng `"N. "` đầu dòng) khớp 100% danh sách số Khoản từ `.docx` sau khi phân giải auto-numbering |
| `point_sequence` | `FAIL` / `WARN` | Điểm bắt đầu từ `a)`, đúng thứ tự bảng chữ cái pháp lý (`a, b, c, d, đ, e, ...`); thiếu `đ` giữa `d` và `e` phát `WARN` |
| `article_count_match` | `FAIL` | Số `### Điều` trong `.md` khớp với bộ đếm regex độc lập trên text gốc `.docx` |
| `table_count_match` | `FAIL` | Số bảng logic trong `.md` bằng số bảng nội dung trong `.docx` |
| `content_preservation` | `FAIL` | Tỷ lệ bảo toàn nội dung (chuẩn hóa hai phía, bỏ cú pháp MD) $\ge 99\%$ |
| `unicode_cleanliness` | `FAIL` | Không còn `Ð`, `ð`, NBSP, zero-width, soft hyphen, ký tự điều khiển; chuẩn NFC |
| `quote_mode_integrity` | `FAIL` | `quote_mode` đóng đủ, không có heading (`###`...) bên trong blockquote `>` |
| `token_distribution` | `WARN` / `INFO` | Thống kê phân bố token mỗi Điều (`min/max/mean/median/p95`); phát `WARN` cho Điều/Khoản vượt `max_tokens` mà chưa tách |
| `conversion_warnings` | `WARN` | Cảnh báo từ bước trích xuất/phân loại: `unresolved_numbering`, `tracked_changes_detected`, `textbox_content`, `article_number_gap`, `end_of_line_hyphen`, `unparsed_table_region`, `excessive_dropped_lines`, `bang_khong_co_tieu_de`, `table_outside_quote_mode` |
| `pdf_quality_check` | `FAIL` | (PDF) Trang nghi scan (`< 50` ký tự) hoặc lỗi mã hóa font (`U+FFFD`, `(cid:`, PUA) → `FAIL` (`can_ocr_hoac_loi_font`); trang có lớp OCR lỗi nghiêm trọng → `FAIL` (`garbled_ocr_page`) |
| `pdf_content_preservation` | `FAIL` | (PDF) Đối chiếu bộ trích thứ hai độc lập (`pypdfium2`), trừ phần header/footer/chữ ký đã loại (liệt kê rõ), tỷ lệ bảo toàn $\ge 99\%$ |
| `pdf_outline_match` | `WARN` | (PDF) Nếu PDF có outline/bookmark chứa danh sách Điều, so khớp với `.md` |
| `footnote_integrity` | `WARN` | Khớp 1-1 giữa tham chiếu `[n]` và `Chú thích: [n] ...` (phát `WARN` nếu thiếu chú thích hoặc chú thích mồ côi) |

Khi trích từ PDF, vùng nghi là bảng nhưng không phân tích được cấu trúc được giữ nguyên văn tại đúng vị trí kèm đánh dấu `<!-- bang-can-ra-soat trang N -->` và phát `WARN`.

---

## 13. Giao diện dòng lệnh (CLI)

```bash
# Kiểm tra chất lượng PDF trước khi chuyển đổi (KHÔNG chuyển đổi)
legalmd probe data/raw/75-vbhn-vpqh.pdf

# Chuyển đổi một hoặc nhiều file .docx / .pdf sang Markdown chuẩn (ưu tiên .docx nếu cùng so_hieu)
legalmd convert data/raw/*.docx data/raw/*.pdf --meta metadata/documents.yaml --out data/normalized/

# Kiểm chứng 1 file hoặc toàn bộ thư mục normalized (xuất JSON report vào data/reports/)
legalmd validate data/normalized/ --raw-dir data/raw/ --report-dir data/reports/ --meta metadata/documents.yaml

# Xuất báo cáo HTML side-by-side (docx/ảnh trang PDF vs md) cho 10 Điều ngẫu nhiên + mọi bảng (+ trang chú thích/Phụ lục)
legalmd review "95/2025/QH15" --normalized-dir data/normalized/ --raw-dir data/raw/ --meta metadata/documents.yaml

# Đưa bản nháp đạt 0 FAIL sang data/normalized/ (từ chối nếu còn bất kỳ FAIL nào)
legalmd promote "95/2025/QH15" --draft-dir data/reports/draft_normalized --out-dir data/normalized --raw-dir data/raw --meta metadata/documents.yaml

# Đưa bản nháp sang data/dev_normalized/ (dev_only: true) — CHỈ cho phép khi mọi FAIL đều thuộc pdf_quality_check/garbled_ocr_page
legalmd promote "95/2025/QH15" --dev --draft-dir data/reports/draft_normalized --dev-out-dir data/dev_normalized --raw-dir data/raw --meta metadata/documents.yaml
```
