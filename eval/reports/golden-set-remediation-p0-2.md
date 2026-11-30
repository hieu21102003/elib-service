# Báo cáo P0.2 – Khắc phục Golden Set: Ngữ nghĩa Grader & 8 Câu Ưu Tiên P1

> **Trạng thái thực hiện:** Đã sửa ngữ nghĩa grader trong `src/scripts/legal-eval.ts`, bổ sung 8 test trong `tests/legal-l28.test.ts`, và xuất **2 file patch đề xuất độc lập** cho 8 câu P1 (chỉ kiểm tra `git apply --check`, **KHÔNG** sửa trực tiếp `eval/legal-questions-v2.yaml` hay `eval/legal-questions.yaml`).

---

## 1. Tổng quan & Tuân thủ ràng buộc an toàn

| Ràng buộc an toàn bắt buộc | Trạng thái tuân thủ | Bằng chứng / Ghi chú |
|---|---|---|
| Không đặt bất kỳ câu nào thành `verified: true` | **TUÂN THỦ** | Toàn bộ 45/45 câu trong `eval/legal-questions-v2.yaml` và trong cả 2 file patch đề xuất giữ `verified: false`. |
| Không sửa dữ liệu nguồn pháp luật / production DB | **TUÂN THỦ** | Chỉ truy vấn `SELECT` chỉ đọc trên Docker dev cục bộ `elib-postgres-dev` (`127.0.0.1:5439`, database `elib`, 7 văn bản / 744 chunks / 27 `legal_amendments`). |
| Không truy cập hoặc thao tác TECCO1 | **TUÂN THỦ** | Không có kết nối SSH/DB nào tới TECCO1. |
| Không gọi Gemini / LLM API live, không chạy `legal:eval` live | **TUÂN THỦ** | Toàn bộ test dùng mock `LegalChatResult` thuần trong bộ nhớ (`vitest run`). |
| Không âm thầm thay đổi kỳ vọng pháp lý trên file golden set | **TUÂN THỦ** | `eval/legal-questions-v2.yaml` và `eval/legal-questions.yaml` không thay đổi (0 byte diff). |
| Giữ nguyên schema hiện tại trừ khi chứng minh cần mở rộng | **TUÂN THỦ** | Giữ nguyên `EvalExpectedCitationsSpec` tương thích ngược; đề xuất mở rộng `acceptable_sets` được tách riêng ở Mục 7 để con người phê duyệt trước. |

---

## 2. Phase A — Hành vi Grader trước và sau khi sửa (`src/scripts/legal-eval.ts`)

### 2.1. Chứng cứ ngữ nghĩa từ cấu trúc YAML thực tế (không suy diễn từ tên trường)
1. **Bộ v1 (`eval/legal-questions.yaml`):**
   - `Q01` (`[Đ19]`), `Q02` (`[Đ9]`), `Q03` (`[Đ19 K2]`), `Q08` (`[Đ37]`): mảng phẳng 1 phần tử → bắt buộc khớp citation đó (`AND` = khớp 1).
   - `Q04` (`primary: [Đ19 K2 điểm c]`, `acceptable: [Đ19 K2]`): comment L34 ghi rõ *"Đáp án chính trích đủ Điều 19 Khoản 2 Điểm c; **chấp nhận** trích đến cấp Khoản 2 nếu quote nguyên văn đúng Điểm c."* → `acceptable` là **phương án thay thế** (`OR` fallback khi `primary` chưa đạt).
   - `Q07` (`primary: [Đ46 K6]`, `acceptable: [Đ56 K3]`): comment L58–59 ghi *"Điều 46 Khoản 6 là quy định trực tiếp...; Điều 56 Khoản 3 sửa Phụ lục Luật Giá là **đáp án chấp nhận được**."* → `acceptable` là **phương án thay thế** (`OR`).
2. **Bộ v2 (`eval/legal-questions-v2.yaml`):**
   - `A01`, `A03–A06`, `B02–B03`, `B05–B10`, `G04`, `H02`: dùng 1 `primary` chi tiết (có `khoan`/`diem` hoặc điều chính) + 1 `acceptable` cấp rộng hơn hoặc điều liên quan (`OR` thay thế).
   - `B04`: `primary: [95/2025 Đ46]`, `acceptable: [95/2025 Đ56 K3]` (kế thừa trực tiếp `Q07` — `OR`).
   - `C01`: `primary: [95/2025 Đ18]`, `acceptable: [67/2026 Đ32 K1, 123/2025 Đ57]`.
   - `C02`: `primary: [206/2026 Đ36]`, `acceptable: [95/2025 Đ59, 67/2026 Đ33, 217/2026 Đ75]`.
   - Các câu 2 vế `C03–C06`: hiện tách vế 1 vào `primary` (1 phần tử) và vế 2 vào `acceptable` (1 phần tử). Như P0.1 đã chỉ ra, đây là lỗi đặt vị trí trong YAML (làm rơi 1 vế), không phải lỗi ngữ nghĩa `acceptable`: nếu một câu hỏi thực sự đòi cả hai vế cùng lúc thì cả hai phần tử phải nằm trong **`primary`** (`AND`), còn những phần tử đặt trong `acceptable` mang nghĩa **phương án thay thế** (`OR`).

### 2.2. Thay đổi tối thiểu trong `src/scripts/legal-eval.ts`
Hàm nội bộ cũ `matchesCitationList()` dùng `.every()` cho cả `primary` lẫn `acceptable`, khiến `acceptable` nhiều phần tử (`C01`, `C02`) bị ép phải khớp ĐỒNG THỜI tất cả phần tử (`AND`), gây **false fail** khi câu trả lời chỉ nêu 1 phương án thay thế hợp lệ. Bản sửa tách thành 3 hàm `export` tường minh trong [legal-eval.ts](file:///c:/Users/Admin/Desktop/code/elib-service/src/scripts/legal-eval.ts#L277-L364):
- `matchesSingleCitation(exp, actualCitations)`: so khớp 1 citation kỳ vọng (không phân biệt hoa/thường, chuẩn hóa NFC với `so_hieu`; kiểm bắt buộc `khoan`/`diem` nếu `exp` có khai báo).
- `matchesAllCitations(requiredList, actualCitations)`: ngữ nghĩa **`AND`** cho tập citation bắt buộc (`primary` và mảng phẳng v1) — trả `false` nếu rỗng, ngược lại mọi phần tử trong `requiredList` phải khớp.
- `matchesAnyCitation(alternativeList, actualCitations)`: ngữ nghĩa **`OR`** cho danh sách phương án thay thế (`acceptable`) — trả `false` nếu rỗng, ngược lại chỉ cần ít nhất 1 phần tử trong `alternativeList` khớp.
- Trong `evaluateCase()`: giữ `matchesAllCitations` cho mảng phẳng v1 và `primary` (`AND`), đổi `acceptable` sang `matchesAnyCitation` (`OR`), đồng thời hỗ trợ an toàn nhánh hiếm `primary: []` + `acceptable: [...]`.

### 2.3. Bảng so sánh hành vi Grader trước và sau khi sửa

| Tình huống kiểm thử | Citation kỳ vọng | `actualCitations` (mock) | Trước P0.2 (`matchesCitationList` dùng `.every`) | Sau P0.2 (`primary=AND`, `acceptable=OR`) | Nhận xét |
|---|---|---|---|---|---|
| 1. `primary` khớp đủ (1 phần tử) | `primary: [95/2025 Đ19 K1 b]` | `[95/2025 Đ19 K1 b]` | PASS (`primary`) | **PASS (`primary`)** | Giữ nguyên |
| 2. `primary` hụt, 1 `acceptable` khớp | `primary: [95/2025 Đ46 K6]`, `acceptable: [95/2025 Đ56 K3]` | `[95/2025 Đ56 K3]` | PASS (`acceptable`) | **PASS (`acceptable`)** | Giữ nguyên |
| 3. `acceptable` nhiều phần tử (`C01`/`C02`), chỉ khớp 1 phần tử | `primary: [206/2026 Đ36]`, `acceptable: [95/2025 Đ59, 67/2026 Đ33, 217/2026 Đ75]` | `[217/2026 Đ75]` | **FAIL** (`none`) — bị ép khớp đủ 3 phần tử | **PASS (`acceptable`)** — đúng ngữ nghĩa OR | Đã sửa false-fail |
| 4. Tập bắt buộc nhiều phần tử khớp ĐỦ (`C04`/`C05` sửa mới hoặc flat v1) | `primary: [135/2025 Đ17, 217/2026 Đ56]` | `[135/2025 Đ17, 217/2026 Đ56]` | PASS (`primary`) | **PASS (`primary`)** | Giữ nguyên AND |
| 5. Tập bắt buộc nhiều phần tử khớp MỘT PHẦN | `primary: [135/2025 Đ17, 217/2026 Đ56]`, `acceptable: []` | `[135/2025 Đ17]` | FAIL (`none`) | **FAIL (`none`)** | Không gây false-pass |
| 6. `acceptable: []` rỗng và `primary` không khớp | `primary: [95/2025 Đ19]`, `acceptable: []` | `[95/2025 Đ37]` | FAIL (`none`) | **FAIL (`none`)** | An toàn với mảng rỗng |
| 7. Không có citation (`[]`) hoặc sai Điều/Khoản | `primary: [95/2025 Đ19 K1]` | `[]` hoặc `[95/2025 Đ19 K2]` | FAIL (`refused` / `none`) | **FAIL (`refused` / `none`)** | Giữ nguyên |
| 8. `primary: []` nhưng có `acceptable` thay thế | `primary: []`, `acceptable: [95/2025 Đ37]` | `[95/2025 Đ37]` | **PASS nhưng `citationMatchTier = undefined`** (bỏ qua toàn bộ kiểm citation) | **PASS (`acceptable`)** nếu khớp, **FAIL (`none`)** nếu sai | Chặt chẽ hơn |

---

## 3. Unit Tests đã bổ sung & Kết quả thực tế

- Đã bổ sung 8 test mới trong [tests/legal-l28.test.ts](file:///c:/Users/Admin/Desktop/code/elib-service/tests/legal-l28.test.ts) dưới khối `describe('P0.2 — Ngữ nghĩa grader citation (primary=AND, acceptable=OR) & tương thích bộ cũ')`, nâng tổng số test trong `tests/legal-l28.test.ts` từ 9 lên **17 tests**:
  1. `primary` khớp trực tiếp → `passed=true, citationMatchTier='primary'`.
  2. `primary` không khớp nhưng 1 `acceptable` thay thế khớp → `passed=true, citationMatchTier='acceptable'`.
  3. Nhiều phương án `acceptable` (2 và 3 phần tử như `C01`/`C02`) mà chỉ khớp 1 phần tử → `passed=true, citationMatchTier='acceptable'`.
  4. Tập citation bắt buộc nhiều phần tử (cả tiered `primary` và flat v1) khớp đủ tất cả → `passed=true, citationMatchTier='primary'`.
  5. Tập citation bắt buộc nhiều phần tử chỉ khớp một phần → `passed=false, citationMatchTier='none'`.
  6. `acceptable: []` rỗng & hàm helper (`matchesAllCitations`, `matchesAnyCitation`) với mảng rỗng → `false`, không false-pass.
  7. Không có citation (`[]` → `refused`) hoặc citation sai Điều/Khoản/số hiệu → `passed=false`.
  8. Hồi quy trên dữ liệu thực của `eval/legal-questions.yaml` (`Q01, Q04, Q07`) và `eval/legal-questions-v2.yaml` (`A01, G04, C01, C02`) giữ nguyên nghĩa cũ và mở khóa OR cho `acceptable` nhiều phần tử.
- **Kết quả kiểm thử sau lần sửa cuối cùng:**
  - `npx.cmd tsc --noEmit`: **PASS** (exit code `0`).
  - `npx.cmd vitest run tests/legal-l28.test.ts`: **1 passed / 17 tests passed** (0 failed).
  - `npx.cmd vitest run`: **27 test files passed / 405 passed | 13 skipped (418 total)** — giữ 13 test cần DB thật/live ở trạng thái skip có sẵn từ baseline (baseline trước P0.2 là 397 passed | 13 skipped = 410 total; tăng đúng +8 test mới).

---

## 4. Phase B — Phân tích & Đề xuất khắc phục 8 câu P1

> Thứ tự rà soát theo đúng danh sách P1: `G02`, `B10`, `C02`, `C01`, `C05`, `H02`, `C04`, `F02`. Mọi đề xuất dưới đây đều giữ `verified: false`.

### 4.1. `G02` — Hiệu lực của Khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "75" }]`; `acceptable: [{ so_hieu: "67/2026/NĐ-CP", dieu: "33", khoan: "2" }]` |
| **Audit finding** | (1) `acceptable` cho phép trích quy định **đã bị bãi bỏ** (`67/2026 Đ33 K2`) làm phương án thay thế đạt điểm — sai pháp lý và mâu thuẫn với `filterOutdatedOriginalCitations()` trong [chat.ts](file:///c:/Users/Admin/Desktop/code/elib-service/src/legal/chat.ts#L601-L636) (nếu không trích kèm `217/2026 Đ75` thì bị loại, còn nếu đã trích `217/2026 Đ75` thì đã trúng `primary`). (2) Quote trong `notes` viết `"từ ngày 01 tháng 7 năm 2026"` thiếu chữ `"kể"`. (3) Thiếu lưu ý mốc hiệu lực `04/03/2026` của NĐ `67/2026` trước khi bị bãi bỏ từ `01/07/2026`. |
| **Source evidence** | - `67-2026-ND-CP#d33#k2` (`doc_id=6`): *"2. Quy định chuyển tiếp đối với nội dung tại Nghị định số 175/2024/NĐ-CP:"* (`legal_amendments id=104`: bị `217-2026-ND-CP#d75` bãi bỏ hiệu lực `2026-07-01`).<br>- `67-2026-ND-CP#d34` (`doc_id=6`): *"1. Nghị định này có hiệu lực thi hành kể từ ngày ký ban hành."* (ngày ban hành/hiệu lực trong `legal_documents`: `2026-03-04`).<br>- `217-2026-ND-CP#d75` (`doc_id=10`): K1 *"1. Nghị định này có hiệu lực thi hành kể từ ngày 01 tháng 7 năm 2026."* và K3 điểm a *"a) Điều 30, khoản 2 Điều 33 Nghị định 67/2026/NĐ-CP ngày 04 tháng 3 năm 2026 của Chính phủ quy định chi tiết và biện pháp thi hành về thiết kế kỹ thuật tổng thể của dự án đầu tư xây dựng tuyến đường sắt quốc gia, tuyến đường sắt địa phương;"* |
| **Proposed correction** | - **Xóa** nhánh `acceptable` khỏi `G02`; chỉ giữ `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "75" }]`.<br>- Sửa `notes` dùng đúng nguyên văn `"kể từ ngày 01 tháng 7 năm 2026"` và ghi rõ hiệu lực `67/2026` từ `04/03/2026` đến trước `01/07/2026`. |
| **Confidence** | **High** |
| **Human decision** | **Not required** — Bãi bỏ toàn bộ K2 Đ33 NĐ 67/2026 kể từ ngày 01/07/2026 và lỗi thiếu chữ `"kể"` được chứng minh tuyệt đối bởi `217-2026-ND-CP#d75` K1, K3a và `legal_amendments id=104`. (Đưa vào `golden-set-p1-safe-proposed.patch`.) |

---

### 4.2. `B10` — Điều kiện cấp giấy phép xây dựng

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "50" }]`; `acceptable: [{ so_hieu: "217/2026/NĐ-CP", dieu: "52" }]` |
| **Audit finding** | (1) `notes` yêu cầu *"Phải kèm cảnh báo văn bản gốc chưa nạp (135/2025/QH15)"* đã lỗi thời vì **`135/2025/QH15` (`doc_id=11`) đã được nạp** trong DB (`collectMissingParentDocNotes()` không còn sinh cảnh báo `van_ban_goc_chua_nap:135/2025/QH15`, chỉ sinh `phu_luc_chua_nap:217/2026/NĐ-CP`). (2) Thiếu luật gốc **`135/2025/QH15 Đ44`** và nghị định **`217/2026/NĐ-CP Đ51`** (*Điều kiện cấp giấy phép xây dựng sửa chữa, cải tạo, di dời công trình*). |
| **Source evidence** | - `135-2025-QH15#d43#k1` (`doc_id=11`): *"1. Giấy phép xây dựng bao gồm các loại sau đây: a) Giấy phép xây dựng mới; b) Giấy phép sửa chữa, cải tạo, di dời công trình; c) Giấy phép xây dựng có thời hạn."*<br>- `135-2025-QH15#d44` (`doc_id=11`): K1 quy định 3 điều kiện chung (*mục đích sử dụng đất*, *quy hoạch / quy chế kiến trúc trừ cấp phép có thời hạn*, *an toàn công trình, môi trường, PCCC, kết nối hạ tầng kỹ thuật*), K2 quy định *giấy phép xây dựng có thời hạn*, K3 giao Chính phủ quy định chi tiết.<br>- `217-2026-ND-CP#d50` (`doc_id=10`): *Điều kiện cấp giấy phép xây dựng mới* (dẫn chiếu ngay câu mở đầu `"theo quy định tại khoản 1 Điều 44 Luật Xây dựng năm 2025"`).<br>- `217-2026-ND-CP#d51` (`doc_id=10`): *Điều kiện cấp giấy phép xây dựng sửa chữa, cải tạo, di dời công trình* (dẫn chiếu các khoản 1, 2, 3, 4 Điều 50 + an toàn lao động/lân cận/môi trường khi di dời).<br>- `217-2026-ND-CP#d52` (`doc_id=10`): *Điều kiện cấp giấy phép xây dựng có thời hạn*. |
| **Proposed correction** | **Phương án A (trong patch đề xuất):** Đặt `primary: [{ so_hieu: "135/2025/QH15", dieu: "44" }]` (bao quát cả 3 loại GPXD); `acceptable: [217/2026 Đ50, 217/2026 Đ51, 217/2026 Đ52]` (`OR`); `source_chunks` bổ sung `135-2025-QH15#d43#k1`, `135-2025-QH15#d44`, `217-2026-ND-CP#d51`; cập nhật `notes` bỏ cảnh báo `van_ban_goc_chua_nap:135/2025/QH15`, giữ cảnh báo phụ lục chưa nạp `217/2026/NĐ-CP`.<br>**Phương án B (chặt hơn — cần schema `acceptable_sets` nếu muốn ép đủ cả luật và nghị định):** `primary: [135/2025 Đ44, 217/2026 Đ50]` và cho phép thay thế bằng các cặp có Đ51/Đ52 (hoặc chuyển thành câu liên văn bản ở Nhóm C). |
| **Confidence** | **High** (về bằng chứng nguồn và việc cảnh báo cũ không còn đúng) / **Medium** (về việc chọn giữ ở Nhóm B chỉ 1 điều `135 Đ44` hay đòi cả Luật + Nghị định) |
| **Human decision** | **Required** — Người duyệt cần quyết định giữa: (i) giữ ở Nhóm B với `primary = 135/2025 Đ44` + `acceptable = Đ50 | Đ51 | Đ52` (Phương án A), hay (ii) đòi kết hợp cả `135/2025 Đ44` VÀ `217/2026 Đ50/Đ51/Đ52` (khi đó câu mang bản chất liên văn bản `135 + 217`). |

---

### 4.3. `C02` — Quy định về chuyển tiếp (tổng hợp & OCR hỏng)

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "206/2026/NĐ-CP", dieu: "36" }]`; `acceptable: [95/2025 Đ59, 67/2026 Đ33, 217/2026 Đ75]` |
| **Audit finding** | (1) `95-2025-QH15#d59` Khoản 2 & 3 **bị hỏng OCR nghiêm trọng** trong DB (*"nay c6 hi~u l\l'c thi hanh"*, *"ducmg sit"*, *"BQ truong BQ Xay d\Olg"*, `", , '"`), **không đủ tin cậy để làm căn cứ pháp lý chuẩn**. (2) `primary` chỉ kiểm 1/7 văn bản (`206/2026 Đ36`) cho câu hỏi rộng *"Quy định về chuyển tiếp"*. (3) `acceptable` cũ bị `.every()` ép phải có cả 3 văn bản, đồng thời `67/2026 Đ33` không phân tách Khoản 1 (còn hiệu lực) khỏi Khoản 2 (đã bị bãi bỏ bởi `217/2026 Đ75`). (4) Thiếu 2 văn bản có điều khoản chuyển tiếp sạch trong kho (`135-2025-QH15#d95` gồm 8 khoản, `16-2026-ND-CP#d66` gồm 2 khoản) và `217/2026 Đ76` (23 khoản, mới kê tùy tiện `#d76#k14` ở `source_chunks`). |
| **Source evidence** | - **Nguồn OCR hỏng (KHÔNG dùng làm căn cứ pháp lý K2–K3 trước khi sửa OCR từ PDF gốc):** `95-2025-QH15#d59` (`doc_id=1`) K1 nguyên vẹn (*"1. Dự án đường sắt đã được quyết định chủ trương đầu tư trước ngày Luật này có hiệu lực thi hành..."*), nhưng K2–K3 vỡ font OCR.<br>- **Các nguồn chuyển tiếp sạch trong DB:**<br>  1. `135-2025-QH15#d95` (`doc_id=11`): *Điều 95. Điều khoản chuyển tiếp* (8 khoản, mốc `"trước ngày 01 tháng 7 năm 2026"`, `"trước ngày 01 tháng 01 năm 2026"`).<br>  2. `16-2026-ND-CP#d66` (`doc_id=9`): *Điều 66. Quy định chuyển tiếp* (2 khoản về điều kiện kinh doanh và hành lang ATGT ĐS).<br>  3. `67-2026-ND-CP#d33#k1` (`doc_id=6`): còn hiệu lực (*chuyển tiếp nội dung tại NĐ 06/2021*).<br>  4. `67-2026-ND-CP#d33#k2` (`doc_id=6`): **đã bãi bỏ** bởi `217-2026-ND-CP#d75` K3 điểm a (*`legal_amendments id=104`*).<br>  5. `206-2026-ND-CP#d36` (`doc_id=8`): *Điều 36. Quy định chuyển tiếp* (7 khoản, mốc `"trước ngày 01 tháng 7 năm 2026"` / `"đến ngày 01 tháng 7 năm 2026"`).<br>  6. `217-2026-ND-CP#d76#k1..#k23` (`doc_id=10`): *Điều 76. Điều khoản chuyển tiếp* (23 khoản). |
| **Proposed correction** | **Phương án A (trong patch đề xuất — giữ câu hỏi & schema hiện tại):** Tách `67/2026 Đ33` thành `khoan: "1"` còn hiệu lực; **bỏ `95/2025 Đ59` khỏi `acceptable` và `source_chunks` cho tới khi sửa OCR**; bổ sung `135/2025 Đ95`, `16/2026 Đ66`, `217/2026 Đ76` vào `acceptable` (`OR`) và `source_chunks`; ghi cảnh báo OCR vào `notes`.<br>**Phương án B (khuyến nghị mạnh về mặt biên tập câu hỏi):** Thu hẹp câu hỏi thành câu liên văn bản có đáp án xác định (vd: *"Quy định chuyển tiếp về dự án đầu tư xây dựng và quản lý chi phí đầu tư xây dựng từ ngày 01/7/2026 theo Luật Xây dựng 135/2025 và các nghị định mới gồm những nội dung chính nào?"* với `primary: [135/2025 Đ95, 206/2026 Đ36, 217/2026 Đ75, 217/2026 Đ76]` AND, không dính `95#d59` hỏng OCR). |
| **Confidence** | **High** (về việc phải loại bỏ `95#d59` OCR hỏng và tách `67 Đ33 K1`/`K2`) / **Medium** (về việc chọn giữ nguyên câu 3 chữ `"Quy định về chuyển tiếp"` hay viết lại câu hỏi rõ hơn) |
| **Human decision** | **Required** — Cần chốt giữa: (i) sửa OCR `95#d59` trước khi test lại, (ii) thu hẹp câu hỏi (Phương án B) hay chấp nhận `acceptable` rộng trên kho sạch (Phương án A), và (iii) quyết định có đòi nhiều văn bản ở `primary` (`AND`) hay không. |

---

### 4.4. `C01` — Quy định về quản lý dự án đường sắt

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "95/2025/QH15", dieu: "18" }]`; `acceptable: [{ so_hieu: "67/2026/NĐ-CP", dieu: "32", khoan: "1" }, { so_hieu: "123/2025/NĐ-CP", dieu: "57" }]` |
| **Audit finding** | (1) `95/2025 Đ18` quy định về **Quản lý nhà nước về hoạt động đường sắt** (xây dựng VBQPPL, quy hoạch, thanh tra, trách nhiệm Chính phủ/Bộ Xây dựng/UBND cấp tỉnh), **KHÔNG phải** quy định về **quản lý dự án đường sắt** (thực hiện dự án, phân chia dự án thành phần, thiết kế FEED, Ban QLDA). (2) `acceptable` 2 phần tử trước P0.2 bị ép AND, còn sau P0.2 thành OR giữa `67/2026 Đ32 K1` và `123/2025 Đ57` — nhưng câu hỏi chỉ 7 chữ quá rộng. |
| **Source evidence** | - `95-2025-QH15#d18` (`doc_id=1`): *Điều 18. Quản lý nhà nước về hoạt động đường sắt* (không nhắc *quản lý dự án*, chỉ nêu quản lý chất lượng/bảo trì/vận tải/giá/thanh tra).<br>- `123-2025-ND-CP#d4#k1` (`doc_id=7`, `amended_by` `67-2026-ND-CP#d32#k1`) & **`67-2026-ND-CP#d32#k1`** (`doc_id=6`, `legal_amendments id=79`): sửa thành *"1. Việc khảo sát, lập, thẩm định, phê duyệt dự án, thiết kế xây dựng; quản lý năng lực; quản lý chi phí đầu tư xây dựng; lựa chọn nhà thầu, quản lý hợp đồng xây dựng; kiện toàn Ban quản lý dự án chuyên ngành thực hiện theo các cơ chế, chính sách đặc thù, đặc biệt quy định cụ thể tại Nghị định này..."* + quy định của Bộ Xây dựng về quản lý chi phí, định mức.<br>- `123-2025-ND-CP#d57` (`doc_id=7`): *Kiện toàn mô hình tổ chức Ban Quản lý dự án chuyên ngành*.<br>- `123-2025-ND-CP#d60` (`doc_id=7`): *Quyền và nghĩa vụ của Ban quản lý dự án đầu tư xây dựng*.<br>- `95-2025-QH15#d23` (`doc_id=1`): *Phân chia dự án đường sắt* (*"...dự án thành phần được quản lý như dự án độc lập."*). (Và Mục 2–3 Chương II Luật 95/2025: Đ20, Đ23, Đ27, Đ30). |
| **Proposed correction** | **Phương án A (trong patch đề xuất — giữ nguyên câu chữ câu hỏi):** Đưa `67/2026 Đ32 K1` (bản sửa đổi có hiệu lực của `123/2025 Đ4 K1`) lên làm `primary` thay thế `95/2025 Đ18`; đặt `acceptable` (OR) gồm `123/2025 Đ57`, `123/2025 Đ60`, `95/2025 Đ23`; bỏ `95-2025-QH15#d18` khỏi `source_chunks` hoặc ghi chú rõ trong `notes` lý do loại khỏi quản lý dự án.<br>**Phương án B (khuyến nghị biên tập):** Viết lại câu hỏi rõ ràng để xứng tầm câu liên văn bản (vd: *"Nguyên tắc áp dụng cơ chế đặc thù trong quản lý dự án đường sắt và thẩm quyền kiện toàn Ban Quản lý dự án chuyên ngành đường sắt được quy định như thế nào?"* với `primary: [67/2026 Đ32 K1, 123/2025 Đ57]` AND). |
| **Confidence** | **High** (về việc `95/2025 Đ18` lệch chủ đề) / **Medium** (về chọn giữ câu hỏi chung chung theo Phương án A hay sửa câu hỏi theo Phương án B) |
| **Human decision** | **Required** — Người duyệt cần xác nhận bỏ `95/2025 Đ18` khỏi đáp án đúng và chọn giữ câu hỏi gốc (Phương án A) hay thu hẹp thành câu 2 vế rõ nghĩa (Phương án B). |

---

### 4.5. `C05` — Phân loại dự án & kênh nộp hồ sơ cấp GPXD

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "5" }]`; `acceptable: [{ so_hieu: "217/2026/NĐ-CP", dieu: "56" }]` |
| **Audit finding** | (1) Thuộc nhóm `C_cross_document` nhưng `primary` + `acceptable` đều thuộc **cùng 1 văn bản `217/2026/NĐ-CP`**. (2) Thiếu `135-2025-QH15#d17` dù `217/2026 Đ5 K1` dẫn chiếu trực tiếp `Điều 17 Luật Xây dựng năm 2025`; đồng thời `Phụ lục III` của `217/2026` (căn cứ phân loại theo mục đích, công năng phục vụ tại Đ5 K2) **chưa được nạp** (`phu_luc_khong_nap`). (3) Tách 2 vế vào `primary`/`acceptable` làm chỉ trả lời 1 vế vẫn pass `primary`. (4) Quote `notes` ở `217/2026 Đ56 K1` cắt mất **ngoại lệ nộp trực tiếp tại Bộ phận Một cửa / bưu chính công ích** khi có sự cố điện tử. |
| **Source evidence** | - `135-2025-QH15#d17` (`doc_id=11`): phân loại theo *hình thức đầu tư* (K1: đầu tư công, PPP, chi thường xuyên NSNN, đầu tư kinh doanh), *quy mô, mức độ quan trọng* (K2: quan trọng quốc gia, nhóm A/B/C), *mục đích, công năng phục vụ* (K3) và giao Chính phủ quy định chi tiết K3 + ODA/ưu đãi (K4).<br>- `217-2026-ND-CP#d5` (`doc_id=10`): K1 *"1. Dự án đầu tư xây dựng được phân loại theo quy định tại Điều 17 Luật Xây dựng năm 2025."*, K2 *"2. Theo mục đích, công năng phục vụ, dự án đầu tư xây dựng được phân loại theo quy định tại Phụ lục III ban hành kèm theo Nghị định này."*, cùng K3–K5 về dự án ODA/chi thường xuyên.<br>- Metadata `legal_documents (id=10)`: `phu_luc_khong_nap` gồm `Phụ lục III (6.680 ký tự, ~1.909 token ước lượng, danh mục phân loại) — bỏ qua khi ingest bằng --skip-levels phu_luc`.<br>- `217-2026-ND-CP#d56` (`doc_id=10`): K1 *"Hồ sơ cấp phép xây dựng thực hiện theo quy định cấp giấy phép trực tuyến toàn trình tại Cổng Dịch vụ công quốc gia; trường hợp do sự cố khách quan, đột xuất không thể thực hiện trên môi trường điện tử, cơ quan có thẩm quyền cấp giấy phép xây dựng được thực hiện theo hình thức trực tiếp tại Bộ phận Một cửa hoặc thông qua dịch vụ bưu chính công ích."* |
| **Proposed correction** | **Phương án A (trong patch đề xuất):** Đặt `primary: [135/2025 Đ17, 217/2026 Đ56]` (`AND`, thực sự liên văn bản giữa `135/2025` + `217/2026`); xóa `acceptable` đơn lẻ để tránh chỉ trả lời 1 vế; bổ sung `135-2025-QH15#d17` vào `source_chunks`; ghi rõ trạng thái `Phụ lục III` chưa nạp và khôi phục trọn vẹn vế ngoại lệ Đ56 K1 trong `notes`.<br>**Lưu ý về rủi ro với Phương án A:** Nếu mô hình chỉ trích `217/2026 Đ5` + `217/2026 Đ56` (bởi `Đ5` nhắc tên Luật XD Đ17 nhưng không trích nguyên văn từ Đ17), hiện tại schema chưa có `acceptable_sets` để nhận cặp thay thế `(217/2026 Đ5 AND 217/2026 Đ56)`. Hoặc **Phương án B**: giữ câu này như 1-doc `B_natural_single_doc` (`primary: [217/2026 Đ5, 217/2026 Đ56]` + bổ sung 1 câu liên văn bản mới cho Nhóm C). |
| **Confidence** | **High** (về bằng chứng nguồn, ngoại lệ Đ56 K1 và thiếu `135#d17`/`Phụ lục III`) / **Medium** (về việc chọn đòi `135 Đ17 + 217 Đ56` hay `[217 Đ5 + 217 Đ56]` khi chưa có `acceptable_sets`) |
| **Human decision** | **Required** — Người duyệt cần quyết định giữa: (i) ép trích liên văn bản `[135/2025 Đ17, 217/2026 Đ56]` (hoặc nâng cấp schema dùng `acceptable_sets` ở Mục 7 để nhận thêm `[217/2026 Đ5, 217/2026 Đ56]`), hay (ii) chuyển `C05` sang Nhóm B. |

---

### 4.6. `H02` — Điều kiện cấp GPXD mới (truy vấn viết tắt không dấu)

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "50" }]`; `acceptable: [{ so_hieu: "217/2026/NĐ-CP", dieu: "52" }]` |
| **Audit finding** | Câu hỏi nêu đích danh **`"dk cap GPXD moi"`** (điều kiện cấp **giấy phép xây dựng mới**, quy định tại `217/2026 Đ50`), nhưng `acceptable` lại chấp nhận **`217/2026 Đ52`** (*Điều kiện cấp giấy phép xây dựng có thời hạn* — một loại giấy phép hoàn toàn khác tại `135/2025 Đ43 K1`). |
| **Source evidence** | - `217-2026-ND-CP#d50` (`doc_id=10`): `Điều 50. Điều kiện cấp giấy phép xây dựng mới`.<br>- `217-2026-ND-CP#d52` (`doc_id=10`): `Điều 52. Điều kiện cấp giấy phép xây dựng có thời hạn` (gắn quy hoạch chưa thực hiện, chưa có quyết định thu hồi đất, cam kết tự phá dỡ, kế hoạch sử dụng đất cấp xã...). |
| **Proposed correction** | - Xóa `acceptable` (`217/2026 Đ52`), chỉ giữ `primary: [{ so_hieu: "217/2026/NĐ-CP", dieu: "50" }]`.<br>- Bỏ `"217-2026-ND-CP#d52"` khỏi `source_chunks`, chỉ giữ `["217-2026-ND-CP#d50"]`.<br>- Cập nhật `notes` giải thích rõ lý do không chấp nhận Đ52. |
| **Confidence** | **High** |
| **Human decision** | **Not required** — Câu hỏi đã viết rõ `"GPXD moi"`, việc loại Đ52 (GPXD có thời hạn) là chắc chắn 100% theo tên điều và nội dung pháp lý trong DB. (Đưa vào `golden-set-p1-safe-proposed.patch`.) |

---

### 4.7. `C04` — Nội dung Báo cáo giữa kỳ & Thuyết minh BCNCTK dự án ĐS lập thiết kế FEED

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: answered`; `primary: [{ so_hieu: "123/2025/NĐ-CP", dieu: "12" }]`; `acceptable: [{ so_hieu: "67/2026/NĐ-CP", dieu: "10" }]` |
| **Audit finding** | (1) Trộn phạm vi giữa hai nghị định mà không nêu trong câu hỏi: NĐ `123/2025` áp dụng cho *một số dự án đường sắt theo cơ chế, chính sách đặc thù* (`Đ1`), còn NĐ `67/2026` có **cả Điều 10** (*Nội dung Báo cáo nghiên cứu khả thi đầu tư xây dựng*) **lẫn Điều 11** (*Báo cáo giữa kỳ của Báo cáo nghiên cứu khả thi đầu tư xây dựng*)! Việc chọn `123/2025 Đ12` cho vế Báo cáo giữa kỳ và `67/2026 Đ10` cho vế thuyết minh BCNCTK mà bỏ sót **`67/2026 Đ11`** tạo bẫy cho hệ thống đúng. (2) Lỗ hổng OR 2 vế: chỉ trả lời `123/2025 Đ12` vẫn pass `primary`. |
| **Source evidence** | - `123-2025-ND-CP#d12` (`doc_id=7`): *Điều 12. Nội dung Báo cáo giữa kỳ của Báo cáo nghiên cứu khả thi đầu tư xây dựng* (K1: Thuyết minh chung điểm a–e, tham chiếu Đ22; K2: Hồ sơ thiết kế FEED điểm a–e).<br>- `67-2026-ND-CP#d11` (`doc_id=6`): *Điều 11. Báo cáo giữa kỳ của Báo cáo nghiên cứu khả thi đầu tư xây dựng* — quy định lập Báo cáo giữa kỳ cho dự án quan trọng quốc gia / PPP quan trọng quốc gia (K2: Thuyết minh chung điểm a–e, tham chiếu Đ23 và bổ sung câu về trình thẩm định trước của dự án thành phần ưu tiên; K3: Hồ sơ thiết kế FEED điểm a–e).<br>- `67-2026-ND-CP#d10` (`doc_id=6`): *Điều 10. Nội dung Báo cáo nghiên cứu khả thi đầu tư xây dựng* (K1: Thuyết minh điểm a–m; K2: Hồ sơ thiết kế FEED điểm a–q; K3–K5).<br>- Tham chiếu chéo bổ sung trong DB: `123-2025-ND-CP#d11` đã bị `67-2026-ND-CP#d32#k3` sửa K2. |
| **Proposed correction** | **Phương án A (trong patch đề xuất — làm rõ phạm vi trong câu hỏi để giữ tính liên văn bản sạch):** Sửa câu hỏi nêu rõ nguồn từng vế (*"Nội dung Báo cáo giữa kỳ theo Nghị định 123/2025/NĐ-CP và thuyết minh Báo cáo nghiên cứu khả thi của dự án đường sắt lập thiết kế FEED theo Nghị định 67/2026/NĐ-CP gồm những gì?"*), đưa cả `[123/2025 Đ12, 67/2026 Đ10]` vào `primary` (`AND`), xóa `acceptable`, thêm `67-2026-ND-CP#d11` vào `source_chunks` để đối chiếu.<br>**Phương án B (giữ nguyên câu hỏi cũ không nêu nghị định):** Phải chấp nhận đồng thời cặp `(67/2026 Đ11 AND 67/2026 Đ10)` là hợp lệ ngang hàng hoặc ưu tiên so với `(123/2025 Đ12 AND 67/2026 Đ10)` — điều này cần mở rộng schema `acceptable_sets` ở Mục 7 (hoặc đặt `primary: [67/2026 Đ11, 67/2026 Đ10]` và câu không còn là liên văn bản). |
| **Confidence** | **High** (về việc tìm ra `67/2026 Đ11` bị bỏ sót và lỗ hổng OR 2 vế) / **Medium** (về lựa chọn giữa sửa câu hỏi Phương án A hay dùng `acceptable_sets` Phương án B) |
| **Human decision** | **Required** — Người duyệt cần chọn: (i) làm rõ số hiệu từng vế trong câu hỏi (Phương án A — giữ mục đích liên văn bản không mập mờ), hay (ii) giữ nguyên câu hỏi cũ và dùng `acceptable_sets` để nhận cả `(67 Đ11 + 67 Đ10)` lẫn `(123 Đ12 + 67 Đ10)` (Phương án B). |

---

### 4.8. `F02` — Tham chiếu không tồn tại (Khoản 9 Điều 56 Luật 95/2025/QH15)

| Trường | Nội dung thẩm định |
|---|---|
| **Current expectation** | `expect: reference_not_found`; `expected_citations: { primary: [] }`; `source_chunks: ["95-2025-QH15#d56#k3"]` |
| **Audit finding** | Kết luận `expect: reference_not_found` **ĐÚNG** với DB (`Đ56` chỉ có Khoản 1–5), nhưng `source_chunks` trong YAML chỉ liệt kê 1 chunk duy nhất `95-2025-QH15#d56#k3` — không đủ chứng minh Đ56 không có Khoản 9. |
| **Source evidence** | Truy vấn toàn bộ `dieu_so = '56'` trong `95/2025/QH15` (`doc_id=1`) trả đúng **5 chunk** cấp khoản:<br>1. `95-2025-QH15#d56#k1` (`khoan_so=1`): `"1.[10] (được bãi bỏ)"` *(đã bị bãi bỏ theo `135/2025 Đ93 K4`, `legal_amendments id=105`)*.<br>2. `95-2025-QH15#d56#k2` (`khoan_so=2`): sửa Luật Phí và lệ phí.<br>3. `95-2025-QH15#d56#k3` (`khoan_so=3`): sửa Phụ lục Luật Giá.<br>4. `95-2025-QH15#d56#k4` (`khoan_so=4`): sửa Đ209 Luật Đất đai.<br>5. `95-2025-QH15#d56#k5` (`khoan_so=5`): sửa K2 Đ34 Luật Quy hoạch (+ chú thích `[10]` về bãi bỏ K1). |
| **Proposed correction** | Mở rộng `source_chunks` thành đủ cả 5 khoản: `["95-2025-QH15#d56#k1", "95-2025-QH15#d56#k2", "95-2025-QH15#d56#k3", "95-2025-QH15#d56#k4", "95-2025-QH15#d56#k5"]` và ghi rõ trong `notes` rằng Đ56 chỉ có Khoản 1–5 (K1 đã bãi bỏ). |
| **Confidence** | **High** |
| **Human decision** | **Not required** — Sự kiện Đ56 chỉ có 5 khoản được xác minh toàn phần trên DB và 100% phi mơ hồ. (Đưa vào `golden-set-p1-safe-proposed.patch`.) |

---

## 5. Phân loại thay đổi: An toàn tự động vs Cần con người duyệt

Để bảo đảm không tự ý áp đặt quyết định pháp lý/biên tập, các sửa đổi P1 được tách thành **2 file patch riêng biệt** (đều đã qua kiểm tra `git apply --check`, có thể áp độc lập hoặc kết hợp mà không xung đột dòng, tất cả giữ `verified: false`):

### 5.1. Thay đổi an toàn để áp dụng ngay khi chốt P0.2 (`golden-set-p1-safe-proposed.patch`)
- **File patch:** [golden-set-p1-safe-proposed.patch](file:///c:/Users/Admin/Desktop/code/elib-service/eval/reports/golden-set-p1-safe-proposed.patch)
- **Phạm vi (3 câu):**
  - `F02`: Bổ sung đủ 5 `source_chunks` `#d56#k1..#k5` và mô tả Đ56 chỉ có Khoản 1–5.
  - `G02`: Xóa `acceptable` trỏ quy định đã bãi bỏ (`67/2026 Đ33 K2`), sửa quote thành `"kể từ ngày 01 tháng 7 năm 2026"`, ghi chú mốc `04/03/2026` → `01/07/2026`.
  - `H02`: Xóa `acceptable` sai loại GPXD (`217/2026 Đ52` — GPXD có thời hạn) và `#d52` khỏi `source_chunks`, giữ nguyên `217/2026 Đ50` (GPXD mới).

### 5.2. Thay đổi cần con người quyết định pháp lý / biên tập (`golden-set-p1-human-review-proposed.patch`)
- **File patch:** [golden-set-p1-human-review-proposed.patch](file:///c:/Users/Admin/Desktop/code/elib-service/eval/reports/golden-set-p1-human-review-proposed.patch)
- **Phạm vi (5 câu) & Điểm cần chốt:**
  - `B10`: Chọn chấm theo `135/2025 Đ44` + `acceptable` (`Đ50 | Đ51 | Đ52`), hay đòi cặp Luật + Nghị định (`acceptable_sets`).
  - `C01`: Xác nhận loại bỏ `95/2025 Đ18` và chốt có thu hẹp câu hỏi `"Quy định về quản lý dự án đường sắt"` hay không.
  - `C02`: Thu hẹp phạm vi câu `"Quy định về chuyển tiếp"` hoặc chấp nhận `acceptable` sạch (đồng thời mở task sửa OCR `95-2025-QH15#d59` trang 35 ngoài YAML).
  - `C04`: Chọn sửa câu hỏi chỉ rõ `NĐ 123/2025` + `NĐ 67/2026` (Phương án A) hay giữ câu hỏi cũ và dùng `acceptable_sets` để nhận cả `(67 Đ11 AND 67 Đ10)` (Phương án B).
  - `C05`: Chọn ép liên văn bản `[135/2025 Đ17, 217/2026 Đ56]` (kèm/không kèm `acceptable_sets` cho `[217/2026 Đ5, 217/2026 Đ56]`), hay chuyển `C05` về Nhóm B.

---

## 6. Danh sách các câu `Needs review` / `Mismatch` / `Insufficient source` còn lại (Hàng đợi P2–P3)

Sau khi xử lý 8 câu P1 ở trên:
- **Remaining `Mismatch` / `Insufficient source`:** **0 câu** ngoài 8 câu P1.
- **Remaining `Needs review` (12 câu từ P0.1, dự kiến xử lý ở đợt P2–P3):**
  1. **Nhóm P2 (9 câu):**
     - `A02` (`16/2026 Đ19 K7`): thiếu `#d19#k1, #d19#k2` trong `source_chunks` và rủi ro `draft.khoan` rỗng trong `verifyCitationsDetailed()`.
     - `A03` (`67/2026 Đ3 K1`): quote trong `notes` cắt giữa câu mất phần giải thích chức năng thiết kế FEED.
     - `B01` (`95/2025 Đ37`): `notes` thiếu K3–K4 và ký hiệu `[8]` trong bản hợp nhất.
     - `B04` (`95/2025 Đ46` / `Đ56 K3`): `acceptable` (`Đ56 K3`) thiếu chủ thể thứ 3 (tổ chức, cá nhân tự đầu tư tại `Đ46 K6 điểm c`) và `Đ46 K7`. *(Lưu ý: Sau sửa grader P0.2, `B04` vẫn có `acceptable` gồm 1 phần tử hoạt động như cũ).*
     - `B05` (`16/2026 Đ10`): `notes` bỏ sót điểm b, c, **ngoại lệ điểm d K1** và K3.
     - `B08` (`67/2026 Đ5 K1`): quote cắt cụt sau `"được thuê"`, mất điều kiện năng lực.
     - `C03` (`95/2025 Đ46` + `16/2026 Đ27`): lỗ hổng OR 2 vế (`primary` chỉ đòi `16 Đ27`) + `notes` trích nhầm K1 Đ46 thay vì K8 Đ46. *(Ghi chú: Do `C03` chỉ có 1 `primary` và 1 `acceptable`, bản sửa P0.2 không đổi hành vi của `C03`; khắc phục triệt để là gộp cả 2 vào `primary` sau khi người duyệt đồng ý).*
     - `C06` (`123/2025 Đ57` + `206/2026 Đ11`): tương tự `C03`, vế `206/2026 Đ11` đang nằm ở `acceptable` thay vì gộp chung vào `primary`, và thiếu ghi chú phạm vi đặc thù (`123/2025`) vs chung (`206/2026`).
     - `G01` (`67/2026 Đ32 K2` sửa `123/2025 Đ8 K2` & `Đ36 K2`): thiếu `123-2025-ND-CP#d36` trong `source_chunks`, thiếu câu 2 trong `notes` (đổi *"chủ đầu tư"* → *"cơ quan chuẩn bị dự án"*), và rủi ro `draft.khoan` trống.
  2. **Nhóm P3 (3 câu nhẹ):**
     - `B06` (`16/2026 Đ12`): bổ sung điểm b K1 và K2–K4 vào `notes`.
     - `B07` (`16/2026 Đ36 K1`): bổ sung điểm c, d, đ vào `notes` (dữ liệu DB bị xuống dòng tách `- kỹ thuật`).
     - `F03` (`"Điều 5"`): cập nhật `"6 văn bản"` → `"7 văn bản"` trong `notes`.

---

## 7. Đề xuất mở rộng Schema & Kế hoạch Migration (`acceptable_sets`)

### 7.1. Giới hạn của schema hiện tại
Với sửa đổi Phase A (`primary` = `AND`, `acceptable` = `OR`), schema hiện tại biểu đạt được dạng:
`(P_1 AND P_2 AND ... AND P_k) OR A_1 OR A_2 OR ... OR A_m`

Schema này **CHƯA thể biểu đạt không mơ hồ** trường hợp **phương án thay thế cũng là một tổ hợp gồm nhiều citation cùng bắt buộc** (`OR` giữa các tập `AND`, tức dạng chuẩn tuyển DNF):
- Ví dụ `C04` (Phương án B nếu giữ nguyên câu hỏi gốc không nêu nghị định): chấp nhận **(67/2026 Đ11 AND 67/2026 Đ10)** *HOẶC* **(123/2025 Đ12 AND 67/2026 Đ10)**.
- Ví dụ `C05` (nếu chấp nhận trả lời thuần trong NĐ `217/2026`): chấp nhận **(135/2025 Đ17 AND 217/2026 Đ56)** *HOẶC* **(217/2026 Đ5 AND 217/2026 Đ56)**.
- Ví dụ `B10` (nếu yêu cầu đủ cặp Luật + Nghị định cho ít nhất một loại GPXD): chấp nhận **(135/2025 Đ44 AND 217/2026 Đ50)** *HOẶC* **(135/2025 Đ44 AND 217/2026 Đ51)** *HOẶC* **(135/2025 Đ44 AND 217/2026 Đ52)**.

### 7.2. Thiết kế đề xuất tương thích ngược 100%
Giữ nguyên `primary` (`AND`) và `acceptable` (`OR` của các phần tử đơn lẻ), bổ sung tùy chọn **`acceptable_sets`** (mỗi phần tử là một đối tượng `{ all_of: EvalExpectedCitation[] }` để khớp với cấu trúc parser YAML theo dòng trong `src/scripts/legal-eval.ts` mà không cần lồng mảng `- -`):

```yaml
expected_citations:
  primary:                  # Tập bắt buộc chính (AND tất cả phần tử)
    - so_hieu: "135/2025/QH15"
      dieu: "17"
    - so_hieu: "217/2026/NĐ-CP"
      dieu: "56"
  acceptable_sets:          # Các TẬP thay thế (OR giữa các set; trong mỗi set all_of là AND)
    - all_of:
        - so_hieu: "217/2026/NĐ-CP"
          dieu: "5"
        - so_hieu: "217/2026/NĐ-CP"
          dieu: "56"
```

### 7.3. Kế hoạch Migration 3 bước (an toàn, không làm gãy bài cũ)
1. **Bước 1 (Code + Parser, tương thích ngược):** Mở rộng interface `EvalTieredCitations` thêm `acceptable_sets?: Array<{ all_of: EvalExpectedCitation[] }>`; cập nhật `parseEvalQuestionsYaml()` đọc thêm khóa `acceptable_sets:` -> `- all_of:` và `evaluateCase()` kiểm `matchesAllCitations(primary)` trước, rồi `acceptable_sets.some((set) => matchesAllCitations(set.all_of, actual))`, rồi `matchesAnyCitation(acceptable)` (hoặc gộp cả hai nguồn thay thế vào tier `'acceptable'`). Tất cả file YAML v1 & v2 cũ giữ nguyên 100% ngữ nghĩa.
2. **Bước 2 (YAML Remediation):** Áp dụng có chọn lọc cho các câu nhiều vế có phương án thay thế đa-citation (`C04` Phương án B, `C05`, `B10`, và `C01` nếu cần cặp `67/2026 Đ32 K1 + 123/2025 Đ57`).
3. **Bước 3 (Tests & Validation):** Thêm unit test phủ DNF trong `tests/legal-l28.test.ts` (khớp đủ 1 `all_of` -> `acceptable`; khớp thiếu 1 phần tử trong mỗi `all_of` -> `none`).

---

## 8. Danh sách lệnh đã chạy & Các file đã sửa / tạo

### 8.1. Các file đã sửa / tạo trong workspace
- **Sửa mã nguồn (2 file):**
  - [src/scripts/legal-eval.ts](file:///c:/Users/Admin/Desktop/code/elib-service/src/scripts/legal-eval.ts) — Tách `matchesSingleCitation`, `matchesAllCitations` (`AND`), `matchesAnyCitation` (`OR`) và cập nhật `evaluateCase()`.
  - [tests/legal-l28.test.ts](file:///c:/Users/Admin/Desktop/code/elib-service/tests/legal-l28.test.ts) — Bổ sung 8 unit test P0.2 cho toàn bộ ngữ nghĩa grader & hồi quy v1/v2.
- **Tạo mới báo cáo & patch đề xuất (3 file trong `eval/reports/`):**
  - [eval/reports/golden-set-remediation-p0-2.md](file:///c:/Users/Admin/Desktop/code/elib-service/eval/reports/golden-set-remediation-p0-2.md) — Báo cáo P0.2 này.
  - [eval/reports/golden-set-p1-safe-proposed.patch](file:///c:/Users/Admin/Desktop/code/elib-service/eval/reports/golden-set-p1-safe-proposed.patch) — Patch đề xuất an toàn cho `F02`, `G02`, `H02` (`verified: false`).
  - [eval/reports/golden-set-p1-human-review-proposed.patch](file:///c:/Users/Admin/Desktop/code/elib-service/eval/reports/golden-set-p1-human-review-proposed.patch) — Patch đề xuất Phương án A cho `B10`, `C01`, `C02`, `C04`, `C05` (`verified: false`).
- **Không chạm tới:** [eval/legal-questions-v2.yaml](file:///c:/Users/Admin/Desktop/code/elib-service/eval/legal-questions-v2.yaml) và [eval/legal-questions.yaml](file:///c:/Users/Admin/Desktop/code/elib-service/eval/legal-questions.yaml) giữ nguyên 100% nguyên bản.

### 8.2. Lệnh kiểm tra đã thực thi
| Lệnh | Mục đích | Kết quả |
|---|---|---|
| `docker exec -i elib-postgres-dev psql ...` (chỉ `SELECT`) | Kiểm chứng nguyên văn DB cục bộ cho `67-2026-ND-CP#d34`, `135-2025-QH15#d43#k1`, `123-2025-ND-CP#d11/#d58/#d60`, `67-2026-ND-CP#d32#k3`, `95-2025-QH15#d20/#d23`, `217-2026-ND-CP#d76#k1/#k2` | Exit `0` (chỉ đọc, 7 văn bản / 744 chunks / 27 amendments) |
| `npx.cmd tsc --noEmit` | Kiểm tra kiểu TypeScript sau khi sửa `legal-eval.ts` và `legal-l28.test.ts` | Exit `0` (0 lỗi) |
| `npx.cmd vitest run tests/legal-l28.test.ts` | Chạy unit test L2.8 + P0.2 grader semantics | **PASS**: `1 passed (1) \| 17 passed (17)` |
| `npx.cmd vitest run` | Chạy toàn bộ bộ test suite trong workspace (không gọi LLM live) | **PASS**: `27 passed (27) \| 405 passed \| 13 skipped (418)` |
| `git apply --check eval/reports/golden-set-p1-safe-proposed.patch` | Kiểm tra patch an toàn áp sạch lên `eval/legal-questions-v2.yaml` | Exit `0` |
| `git apply --check eval/reports/golden-set-p1-human-review-proposed.patch` | Kiểm tra patch human-review áp sạch lên `eval/legal-questions-v2.yaml` | Exit `0` |
