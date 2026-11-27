# elib-service — Giai đoạn 1 (Upload tài liệu)

Backend riêng cho thư viện tài liệu số (elib) của công ty đường sắt.
**Giai đoạn 1 chỉ gồm:** đăng nhập tối thiểu, upload 1 file + metadata, lưu file trên ổ đĩa máy công ty, ghi PostgreSQL, tải file qua endpoint có kiểm tra quyền, trang upload tạm.
Chưa làm: upload nhiều file (Giai đoạn 2), tác vụ nền (Giai đoạn 3), trang quản lý tài liệu (Giai đoạn 4), tích hợp giao diện Smart.Rail (làm sau khi Giai đoạn 1 được duyệt — xem mục cuối).

## Công nghệ

- Fastify 5 + TypeScript (Node ≥ 22), `@fastify/multipart` (upload stream), `@fastify/cookie`, `@fastify/rate-limit` (giới hạn tần suất cho các GET công khai)
- PostgreSQL qua `pg` + migration SQL thuần (`migrations/`), không dùng ORM nặng
- `file-type` + kiểm tra magic bytes tự viết (OLE/ZIP/TXT-UTF8/DWG), SHA-256 dạng stream
- Mật khẩu: argon2id (`@node-rs/argon2`); session phía server (bảng `sessions`, DB chỉ lưu SHA-256 của token), cookie `httpOnly`, `SameSite=Lax`, `Secure` cấu hình qua `COOKIE_SECURE`
- Test: vitest

## Chạy trên máy Linux của công ty

Yêu cầu: Node ≥ 22, PostgreSQL đang chạy, một thư mục trên ổ đĩa cho file (ví dụ `/data/elib-storage`).

```bash
npm install
cp .env.example .env   # điền DATABASE_URL, STORAGE_ROOT, SESSION_SECRET...
npm run migrate        # tạo bảng
npm run seed:categories  # danh mục MẪU (sẽ thay bằng danh sách thật sau)
npm run create-admin -- --email admin@congty.vn --password 'MatKhauManh' --name 'Quản trị'
npm run build && npm start   # hoặc: npm run dev
```

Mở `http://<máy>:3200/` để dùng trang upload tạm. Kiểm tra sức khỏe: `GET /health`.

Biến môi trường chính (xem `.env.example`): `DATABASE_URL`, `STORAGE_ROOT`, `MAX_UPLOAD_MB` (mặc định 200), `PORT` (mặc định 3200), `SESSION_SECRET`, `COOKIE_SECURE` (đặt `false` khi chạy HTTP trong LAN, `true` khi có HTTPS), `SESSION_TTL_DAYS`, `TRUST_PROXY` (mặc định `false`; đặt `true` khi đứng sau Reverse_proxy/Caddy để rate limit tính theo IP thật của người dùng thay vì IP của proxy — xem mục "Danh sách & tìm kiếm tài liệu"), `STANDARDS_INTERNAL_TOKEN` (bí mật cho API nội bộ `/internal/standards/*`; để trống = tắt).

## Deploy trên server (Docker)

Cách chạy khuyến nghị trên server: Docker Compose gồm 2 service — `postgres` (PostgreSQL 16, không mở cổng ra host) và `elib` (build từ `Dockerfile`, **không publish cổng ra host** — chỉ nghe trong mạng Docker). File tài liệu nằm trong volume `elib_storage`, dữ liệu DB trong volume `pgdata`.

```bash
# 1. Lấy code về server (clone repo khi đã có, hoặc copy thư mục elib-service)
cd elib-service

# 2. Tạo .env và ĐỔI các giá trị mặc định: POSTGRES_PASSWORD, SESSION_SECRET
cp .env.example .env
#    (mật khẩu DB nên dùng ký tự an toàn cho URL: chữ/số)

# 3. Build + khởi động
#    (mạng elib-net phải tồn tại trước: Reverse_proxy compose tạo khi up,
#     hoặc tạo tay: docker network create elib-net)
docker compose up -d --build

# 4. Khởi tạo dữ liệu (chạy 1 lần; migrate/seed chạy lại vẫn an toàn)
docker compose exec elib npm run migrate
docker compose exec elib npm run seed:categories
docker compose exec elib npm run create-admin -- --email admin@congty.vn --password 'MatKhauManh' --name 'Quản trị'

# 5. Kiểm tra (elib không publish cổng ra host nên gọi từ trong container)
docker compose exec elib wget -qO- http://127.0.0.1:3200/health
```

Sau đó nối Reverse_proxy vào elib (phần tích hợp `/api/elib/*` đã có sẵn trong Reverse_proxy):

- Reverse_proxy chạy **Docker** (khuyến nghị): hai bên dùng chung Docker network tên cố định `elib-net` — Reverse_proxy compose khai báo mạng này (tự tạo khi `docker compose up`, hoặc tạo tay `docker network create elib-net`), compose của elib ở trên tham gia bằng external network cùng tên (chỉ service `elib`). Đặt phía Reverse_proxy: `ELIB_BASE_URL=http://elib-service:3200` (tên container của elib). Kiểm tra: `docker exec reverse-proxy wget -qO- http://elib-service:3200/health`.
  - **Lưu ý mạng Docker:** cách cũ `host.docker.internal:3200` không dùng được — `host.docker.internal` trỏ tới IP cổng cầu nối (bridge gateway, ví dụ `172.17.0.1`), không phải `127.0.0.1` của host. Mạng dùng chung `elib-net` tránh được chuyện này và giữ elib không lộ ra LAN.
- Reverse_proxy chạy **Node trực tiếp** trên cùng máy: không còn đường vào qua cổng host (elib không publish 3200 nữa) — chạy Reverse_proxy bằng Docker để dùng `elib-net`, hoặc chạy elib bằng Node trực tiếp khi dev.
- Đặt `TRUST_PROXY=true` khi đứng sau Caddy/nginx, rồi khởi động lại Reverse_proxy.
- Mở Smart.Rail, vào mục **Tài liệu**, đăng nhập bằng admin vừa tạo, upload thử 1 file và tải xuống để kiểm tra end-to-end.

Lưu ý vận hành:

- Cổng 3200 của elib **không** publish ra host (quyết định 2026-11-23); elib chỉ tới được qua mạng Docker `elib-net` — người dùng luôn vào qua Reverse_proxy. Kiểm tra sức khỏe từ host: `docker compose exec elib wget -qO- http://127.0.0.1:3200/health`.
- API nội bộ `/internal/standards/*` (metadata tiêu chuẩn) cần biến `STANDARDS_INTERNAL_TOKEN` (cùng giá trị ở Reverse_proxy, gửi qua header `X-Internal-Token`); chưa đặt thì API này trả 503. Migration `003_standards.sql` tạo các bảng `standards`, `standard_sources`, `standard_relations`, `search_log` và cột `documents.standard_id` (tài liệu gắn tiêu chuẩn không được có giá bán).
- Sao lưu định kỳ cả 2 volume: `pgdata` (database) và `elib_storage` (file gốc — đây là tài sản thật). Ví dụ dump DB: `docker compose exec postgres pg_dump -U elib elib > backup.sql`.
- Muốn file nằm thẳng trên ổ đĩa lớn của máy thay vì Docker volume: sửa `docker-compose.yml`, thay volume `elib_storage` bằng bind-mount (ví dụ `/data/elib-storage:/data/storage`) và `sudo chown -R 1000:1000 /data/elib-storage`. Tương tự, volume `pgdata` cũng có thể đổi thành bind-mount (ví dụ `/srv/elib/pgdata:/var/lib/postgresql/data`) nếu muốn DB nằm trên phân vùng dữ liệu riêng thay vì ổ hệ thống.
- Checklist kiểm tra lần chạy đầu (migrate → đăng nhập → upload → tải file, gồm cả qua Reverse_proxy): xem `docs/first-run-checklist.md`.

## Lưu trữ file

- Đường dẫn: `{STORAGE_ROOT}/originals/{doc_id}/v{version}/{file_id}.{ext}` — Giai đoạn 1 luôn `version = 1`, ID là UUID. DB chỉ lưu đường dẫn **tương đối**; mọi đường dẫn đều dựng bằng `path.join`.
- Mọi truy cập file đều qua storage service (`src/storage/`: `save` / `open` / `delete`) để sau này đổi sang S3/MinIO chỉ sửa một chỗ.
- Upload ghi vào `{STORAGE_ROOT}/tmp` trước (cùng filesystem), kiểm tra xong mới `rename` vào chỗ chính thức, rồi mới ghi DB trong transaction. Lỗi ở bất kỳ bước nào đều xóa file tạm/file vừa chuyển — không để file mồ côi, không để bản ghi mồ côi.
- Thư mục storage **không** được serve tĩnh. File gốc chỉ tải được qua endpoint download sau khi kiểm tra quyền.

## Kiểm tra file (server)

- Định dạng thật theo nội dung (magic bytes), không tin đuôi file. Whitelist: PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, JPG/PNG/WEBP, TXT, DWG.
- `.doc/.xls/.ppt` đời cũ dùng chung magic OLE (`D0 CF 11 E0`) → phân biệt bằng đuôi file; magic OLE với đuôi khác bị từ chối.
- `.docx/.xlsx/.pptx` là ZIP (`PK`) → magic + đuôi phải khớp; nếu quét được entry trong ZIP thì phải đúng họ (`word/`/`xl/`/`ppt/`).
- `.txt` không có magic → kiểm tra toàn file là UTF-8 hợp lệ (strict), không chứa byte NUL.
- `.dwg` bắt đầu bằng chuỗi phiên bản `AC10xx` (ví dụ `AC1015`, `AC1027`, `AC1032`).
- Dung lượng tối đa cấu hình bằng `MAX_UPLOAD_MB` (mặc định 200 MB), tính SHA-256 dạng stream. Tên file bị chặn nếu chứa `../`, dấu phân cách thư mục hoặc ký tự nguy hiểm; tên gốc (đã làm sạch) lưu ở `original_filename` để hiển thị khi tải.
- Trùng SHA-256 với file đã có → API trả `409 DUPLICATE_FILE` kèm thông tin tài liệu cũ; người dùng chọn bỏ qua hoặc gửi lại với `force=true` để vẫn tạo mới.

## API (Giai đoạn 1)

| Method | Đường dẫn | Quyền | Mô tả |
| --- | --- | --- | --- |
| GET | `/health` | công khai | Kiểm tra dịch vụ |
| POST | `/api/auth/login` | công khai | Đăng nhập (JSON `{identifier, password}` — identifier là email hoặc username; vẫn chấp nhận `{email, password}`), đặt cookie session httpOnly. Sai quá số lần theo (định danh+IP) sẽ bị khóa tạm |
| POST | `/api/auth/register` | công khai | Tự đăng ký tài khoản (chờ admin duyệt, không tự đăng nhập) — xem mục "Đăng ký & duyệt tài khoản" |
| POST | `/api/auth/change-password` | đã đăng nhập | Đổi mật khẩu (bắt buộc sau khi admin đặt lại mật khẩu tạm) |
| POST | `/api/auth/logout` | đã đăng nhập | Đăng xuất, xóa session |
| GET | `/api/auth/me` | đã đăng nhập | Thông tin người dùng hiện tại (gồm `userType`, `status`, `mustChangePassword`) |
| GET | `/api/admin/users` | admin | Liệt kê người dùng theo `?status=` + số chờ duyệt |
| POST | `/api/admin/users/:id/approve` · `/reject` · `/bulk-reject` · `/reset-password` · `/unlock` | admin | Duyệt (kèm `user_type`) / từ chối (kèm lý do) / từ chối hàng loạt / đặt lại mật khẩu tạm / mở khóa đăng nhập |
| PATCH | `/api/admin/users/:id` | admin | Đổi role/user_type/status (có rào chắn: không tự hạ role/vô hiệu hóa chính mình, không động vào admin cuối cùng, editor chỉ cho internal) |
| GET | `/api/categories` | công khai | Cây danh mục cho dropdown |
| GET | `/api/documents` | theo ma trận dưới | Danh sách + tìm kiếm tài liệu (lọc quyền ngay trong SQL) — xem mục "Danh sách & tìm kiếm tài liệu" |
| POST | `/api/documents` | admin/editor | Upload 1 file (multipart) + metadata: `title*`, `description`, `category_id`, `tags` (cách nhau bằng dấu phẩy, tự tạo nếu chưa có), `doc_type`, `language`, `visibility`, `status`, `force` |
| GET | `/api/documents/:id/files/:fileId/download` | theo ma trận dưới | Tải file qua storage service, tên tải = `original_filename` |
| GET | `/api/documents/:id/preview` | theo ma trận dưới | Bản xem trước giới hạn trang (PDF đã cắt sẵn, `inline`) — xem mục "Xem trước giới hạn trang" |
| GET | `/api/documents/:id/view` | người tạo + admin | Xem toàn bộ bản gốc trực tuyến (`inline`) |

Lỗi trả dạng `{ "error": { "code": "...", "message": "<tiếng Việt>" } }`.

### Ma trận quyền thấy tài liệu (danh sách + bản xem trước)

| Trạng thái / Hiển thị | Chưa đăng nhập | viewer (external) | viewer (internal) | editor | admin | Người tạo |
| --- | --- | --- | --- | --- | --- | --- |
| published + public | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| published + members | ✘ | ✔ | ✔ | ✔ | ✔ | ✔ |
| published + internal | ✘ | ✘ | ✔ | ✔ | ✔ | ✔ |
| published + private | ✘ | ✘ | ✘ | ✘* | ✔ | ✔ |
| draft / hidden (mọi visibility) | ✘ | ✘ | ✘ | ✔ | ✔ | ✔ |

\* Tài khoản phải đang `status = active`. Editor không phải người tạo không thấy tài liệu `private` đã xuất bản (theo đúng quy tắc "người tạo hoặc admin").
\*\* Tải bản gốc (`/download`) và xem toàn bộ (`/view`) CHỈ cho **người tạo tài liệu** hoặc **admin** (áp dụng cho cả `public`, `members`, `internal`, `private`). Người chưa đăng nhập nhận `404` thống nhất trên `/preview` và `/view` cho `members`/`internal`/`private` để không lộ sự tồn tại.

Upload: chỉ `admin`/`editor`. `viewer` gọi API upload nhận `403`; trang upload tạm ẩn form với viewer.

### Đăng ký & duyệt tài khoản (Giai đoạn A3)

- Tự đăng ký qua `POST /api/auth/register` (username, mật khẩu 8–128 ký tự + chặn mật khẩu phổ biến, họ tên thật, đơn vị, email bắt buộc + unique không phân biệt hoa thường). Tài khoản mới: `role=viewer`, `status=pending`, `user_type=NULL` — client không gửi được role/status/user_type. Không tự đăng nhập; admin duyệt qua `/api/admin/users/:id/approve` kèm chọn `user_type` (internal/external). Email của tài khoản bị từ chối được giải phóng để đăng ký lại.
- Tài khoản có trước migration 005: `status=active`, `user_type=internal`. **Trước khi migrate trên server**, liệt kê để kiểm tra: `SELECT username, role, created_at FROM users ORDER BY created_at;` (trước migration chưa có cột `username` thì thay bằng `email`).
- Bảo vệ: rate limit theo IP cho đăng ký/đăng nhập, khóa tạm theo (định danh+IP) kể cả định danh không tồn tại (xác minh argon2 giả để cân bằng thời gian), honeypot, trần số tài khoản chờ duyệt (`MAX_PENDING_USERS`), kiểm tra Origin (CSRF) cho request đổi trạng thái qua cookie. Mọi request xác thực đều tra lại status/role/user_type từ DB nên vô hiệu hóa/đổi role có hiệu lực ngay.
- Admin đặt lại mật khẩu: mật khẩu tạm hiện đúng một lần (không ghi vào audit log), người dùng phải đổi ở lần đăng nhập kế tiếp (`must_change_password`).
- Chưa gửi email tự động (phương án SMTP + nodemailer để làm sau).

## Danh sách & tìm kiếm tài liệu (GET /api/documents)

Endpoint công khai (không bắt buộc đăng nhập) trả danh sách tài liệu mà người gọi **có quyền xem** theo đúng ma trận ở trên. Lọc quyền nằm **ngay trong SQL** (`src/documents/visibility.ts`) và áp dụng cho cả danh sách lẫn `total` — tài liệu không có quyền xem không lộ qua kết quả hay qua số lượng.

Tham số truy vấn:

| Tham số | Kiểu | Mô tả |
| --- | --- | --- |
| `q` | chuỗi, tối đa 200 ký tự | Từ khóa tìm kiếm (vượt 200 ký tự → `400 INVALID_QUERY`) |
| `category_id` | UUID | Chỉ lấy tài liệu thuộc danh mục này (không phải UUID → `400`) |
| `limit` | số nguyên | Mặc định 20; ngoài khoảng [1, 50] thì **kẹp lại** (0 → 1, 999 → 50); không phải số → `400` |
| `offset` | số nguyên ≥ 0 | Mặc định 0; âm hoặc không phải số → `400` |

Phản hồi:

```json
{
  "data": [
    {
      "id": "...", "title": "...", "slug": "...", "description": "...",
      "category_id": "...", "doc_type": "...", "language": "...",
      "visibility": "internal", "status": "published", "price": null,
      "created_by": "...", "created_at": "...", "updated_at": "...",
      "file": { "id": "...", "document_id": "...", "version": 1,
                "original_filename": "...", "mime_type": "application/pdf",
                "file_size": 12345, "page_count": null, "created_at": "..." },
      "tags": ["đường sắt"],
      "category": { "id": "...", "name": "..." }
    }
  ],
  "total": 42, "limit": 20, "offset": 0
}
```

- Sắp xếp `created_at` giảm dần (mới nhất trước). `file` là **phiên bản mới nhất** của tài liệu (hoặc `null` nếu chưa có file); `storage_path` **không bao giờ** được trả ra. `price` trả nguyên dạng từ DB (`null` ở Giai đoạn 1; khi có giá, `pg` trả `numeric` dạng chuỗi).
- **Tìm kiếm không dấu**: `q` khớp theo **tiêu đề, mô tả và thẻ** (không tìm trong nội dung file) — gõ "duong sat" vẫn khớp "Đường sắt". Kỹ thuật: extension `unaccent` + hàm `f_unaccent()` (IMMUTABLE) + index trigram `pg_trgm` (migration `002_search.sql`); ký tự `%`, `_`, `\` trong từ khóa được escape để hiểu theo nghĩa đen.
- **Rate limit**: `GET /api/documents` và `GET /api/categories` giới hạn **120 request/phút theo IP**; vượt giới hạn → `429` với `{ "error": { "code": "RATE_LIMITED", "message": "..." } }`. Upload/login không bị giới hạn này.
  - **Lưu ý proxy**: khi người dùng vào qua Reverse_proxy, mọi request đều đến từ IP của proxy nên tất cả dùng chung một hạn mức — trừ khi đặt `TRUST_PROXY=true` (elib khi đó tin header `X-Forwarded-For` và tính theo IP thật). Chỉ bật `TRUST_PROXY` khi elib thật sự đứng sau proxy tin cậy; mặc định `false`.
- **Migration `002_search.sql`** tạo 2 extension `unaccent` + `pg_trgm`, hàm `f_unaccent()` và 2 index trigram. Tạo extension cần quyền DB owner/superuser — user `postgres` trong docker-compose đủ quyền (từ PostgreSQL 13+, hai extension này là "trusted" nên DB owner cũng tạo được). Chạy như mọi migration: `npm run migrate` (script chạy mọi file `*.sql` trong `migrations/` theo thứ tự tên, có bảng `_migrations` nên chạy lại an toàn).

## Xem trước giới hạn trang (preview)

Mọi người xem được tài liệu trực tuyến, nhưng người không phải chủ tài liệu/admin chỉ xem được **bản xem trước** gồm một số trang đầu; chủ tài liệu + admin xem toàn bộ.

- **Số trang xem trước:** `min(max(1, ceil(tổng × PREVIEW_RATIO)), PREVIEW_MAX_PAGES)` — mặc định RATIO=0.2, MAX=10 (10 trang → 2, 2 trang → 1, 100 trang → 10). Nếu số trang tính ra bao phủ toàn bộ tài liệu (vd tài liệu 1 trang) thì **không có bản xem trước** (`PREVIEW_NOT_AVAILABLE`).
- **Quyền xem trước** = quyền thấy tài liệu theo ma trận ở trên (`published + public`: kể cả chưa đăng nhập; `published + members`: mọi tài khoản đã đăng nhập `status=active`, gồm cả `external`; `published + internal`: người nội bộ hoặc `editor`/`admin`). **Quyền xem toàn bộ** (`/view`) và tải bản gốc (`/download`): chỉ người tạo + `admin`.
- **Chống lách:** bản xem trước là file PDF riêng đã cắt sẵn ở server (`previews/{doc_id}/v{version}/preview.pdf`, tạo bằng pdf-lib `copyPages` sang document mới — không mang metadata/outline/attachment của bản gốc). Endpoint preview chỉ stream đúng file này, không bao giờ trả bytes bản gốc cho người không có quyền toàn bộ.
- **Job nền** (trong tiến trình, không Redis): poll bảng `document_files` (`preview_status`: pending → processing → ready/failed/unsupported), nhận việc nguyên tử bằng `FOR UPDATE SKIP LOCKED`, nhả lại job quá hạn, timeout mỗi file, trần dung lượng `PREVIEW_MAX_FILE_MB`. Với PDF mã hóa (vd RC4, user password rỗng, owner chặn sửa/ghép trang) mà `pdf-lib` không tải được, job fallback sang tiến trình con `qpdf` (`--empty --pages <in> --password= 1-N -- <out>`, không dùng shell string, có timeout, ghi file tạm rồi rename) — chỉ xử lý user password rỗng; file cần mật khẩu mở hoặc PDF hỏng → `failed` (không thử đoán mật khẩu). Chỉ PDF mới có bản xem trước; định dạng khác (kể cả ảnh) là `unsupported` ở giai đoạn này.
- **Hồi tố:** `npm run backfill:previews [-- --rate 2] [-- --limit 100] [-- --dry-run]` — idempotent, in tổng kết ready/failed/unsupported/bỏ qua.
- **Mã lỗi ổn định:** `PREVIEW_NOT_READY` (404), `PREVIEW_UNSUPPORTED` (415), `PREVIEW_NOT_AVAILABLE` (403). Với người chưa đăng nhập, "không tồn tại" và "không có quyền" (`members`/`internal`/`private`/`draft`/`hidden`) đều trả 404 `NOT_FOUND` thống nhất. Cache: chỉ tài liệu `published + public` được cache kèm ETag (gồm version + số trang preview); `members`/`internal`/`private` đều trả `Cache-Control: private, no-store`. Mỗi lượt xem đều ghi log audit (user/IP, tài liệu, thời điểm).
- **Lưu ý Reverse_proxy:** allowlist của elib-proxy hiện **chưa có** hai route `/preview` và `/view` — cần bổ sung ở phía Reverse_proxy (Giai đoạn B) thì người dùng mới vào được qua Smart.Rail.

## Dữ liệu

Bảng: `users` (role admin/editor/viewer, `status`, `user_type`), `sessions`, `login_attempts`, `categories` (cây `parent_id`), `documents` (có `price` nullable — chưa hiện trên form Giai đoạn 1, chưa thanh toán; `visibility` gồm `public`/`members`/`internal`/`private`), `document_files` (`page_count` do job xem trước đếm; thêm các cột `preview_*` ở migration `004_previews.sql`), `tags`, `document_tags`. Migration ở `migrations/` (`001_init.sql` tạo bảng; `002_search.sql` thêm tìm kiếm không dấu; `003_standards.sql` metadata tiêu chuẩn; `004_previews.sql` cột xem trước; `005_user_registration.sql` đăng ký/duyệt tài khoản; `006_members_visibility.sql` thêm mức hiển thị `members`), chạy bằng `npm run migrate` (có bảng `_migrations`, chạy lại an toàn; dự án không dùng down-migration).

Danh mục seed hiện là **dữ liệu mẫu** (6 nhóm Smart.Rail CAT01–CAT06 + danh mục con của nhóm Hạ tầng) — sẽ thay bằng danh sách thật khi được cung cấp.

## Test

```bash
npm run typecheck
npm test
```

Test unit cho storage service và kiểm tra file chạy không cần PostgreSQL. Test tích hợp DB (`tests/api.integration.test.ts`, `tests/legal-migration.test.ts`, `tests/legal-ingest.test.ts`, `tests/legal-retrieve.test.ts`, `tests/legal-chat.test.ts`) bị bỏ qua (skip) trừ khi đặt `ELIB_RUN_DB_TESTS=1` kèm `TEST_DATABASE_URL` (khuyến nghị, ví dụ `postgres://elib:change-me@127.0.0.1:5439/elib_test`).

**An toàn dữ liệu Legal RAG:**
- Test tích hợp Legal RAG có chốt chặn (`assertSafeTestDatabase`): **từ chối chạy** nếu tên database không chứa `"test"` hoặc nếu `legal_documents` đang chứa văn bản thật (`so_hieu` không bắt đầu bằng `TEST`). KHÔNG bao giờ chạy test DB trên `elib-postgres-dev` (`elib`) hay DB production.
- Sao lưu & khôi phục 4 bảng Legal RAG (`legal_documents`, `legal_chunks` kèm vector `embedding`, `legal_amendments`, `legal_chat_logs`):
  ```bash
  npm run legal:backup                                              # tạo backups/legal/legal-backup-*.json.gz (đã bỏ qua trong .gitignore)
  npm run legal:restore -- backups/legal/<ten-file>.json.gz [--yes] # khôi phục vào DATABASE_URL hiện tại
  ```

## Tích hợp Reverse_proxy (đã làm)

Phần tích hợp vào giao diện Smart.Rail đã hoàn thành ở phía Reverse_proxy (PR #4, đã merge): Reverse_proxy có proxy `/api/elib/*` → elib (stream upload/download, chuyển tiếp cookie session) và mục **Tài liệu** trong Smart.Rail (đăng nhập, upload, tải file vừa tải lên). Phía elib không cần sửa gì thêm — chỉ cần elib đang chạy và Reverse_proxy trỏ đúng `ELIB_BASE_URL` (xem mục "Deploy trên server (Docker)" ở trên). Reverse_proxy không giữ DB/file: toàn bộ dữ liệu, file và kiểm tra quyền nằm ở elib-service. Trang upload tạm ở `/` của elib vẫn dùng được để kiểm tra độc lập khi cần.
