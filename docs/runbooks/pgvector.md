# Runbook: Chuyển PostgreSQL sang `pgvector/pgvector:pg16` trên server thật (`tecco1`)

> **CHẶN TRIỂN KHAI BẮT BUỘC:** **KHÔNG merge branch `feat/legal-rag-core` vào `main` và KHÔNG deploy cho tới khi đã làm xong runbook này trên server `tecco1`.**
>
> **Phạm vi:** Nâng cấp image container PostgreSQL của `elib-service` từ `postgres:16-alpine` sang `pgvector/pgvector:pg16` (giữ nguyên PostgreSQL major version **16**) để bật extension `pgvector` cho Legal RAG (`migrations/009_legal_rag.sql`).
>
> **Đường dẫn dữ liệu thật:** `/srv/elib/pgdata`
>
> **CẢNH BÁO QUAN TRỌNG (Alpine → Debian):**
> 1. `postgres:16-alpine` dùng `musl` libc với user `postgres` có **UID:GID = `70:70`**.
> 2. `pgvector/pgvector:pg16` là image chính thức nền **Debian** (`glibc`) với user `postgres` có **UID:GID = `999:999`**.
> 3. Việc gắn trực tiếp thư mục `pgdata` tạo bởi Alpine (`musl`) vào container Debian (`glibc`) có nguy cơ **lệch collation gây lỗi/hỏng index chuỗi (B-tree/trigram)** và lỗi quyền truy cập file.
> 4. Vì vậy quy trình chuẩn bên dưới dùng **sao lưu `pg_dump` → khởi tạo `/srv/elib/pgdata` mới với `pgvector/pgvector:pg16` → `pg_restore`**, đồng thời giữ nguyên thư mục `/srv/elib/pgdata` cũ để rollback tức thì trong vài phút nếu có sự cố.

---

## 0. Kiểm tra trước khi thực hiện (cửa sổ bảo trì)

Chạy trên thư mục triển khai `elib-service` (nơi chứa `docker-compose.yml` và `.env`):

```bash
# 1. Xác nhận phiên bản PostgreSQL hiện tại (phải là major 16) và danh sách extension
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" \
  -c "SELECT version();" -c "\dx"

# 2. Ghi lại số bản ghi hiện tại của các bảng chính để đối chiếu sau khi khôi phục
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" -c "
  SELECT 'users' AS tbl, count(*) FROM users
  UNION ALL SELECT 'documents', count(*) FROM documents
  UNION ALL SELECT 'document_files', count(*) FROM document_files
  UNION ALL SELECT 'standards', count(*) FROM standards
  UNION ALL SELECT '_migrations', count(*) FROM _migrations;
"

# 3. Kiểm tra dung lượng trống (cần trống ít nhất gấp 2 lần kích thước /srv/elib/pgdata)
sudo du -sh /srv/elib/pgdata
df -h /srv/elib
```

---

## 1. Sao lưu bắt buộc bằng `pg_dump` trước khi đổi image

```bash
export BACKUP_TS=$(date +%Y%m%d_%H%M%S)
export BACKUP_DIR="/srv/elib/backups/pgvector_${BACKUP_TS}"
sudo mkdir -p "$BACKUP_DIR"

# Dừng ứng dụng elib trước để tránh ghi mới trong lúc dump
docker compose stop elib

# Dump toàn bộ CSDL định dạng custom (.dump) để restore nhanh và toàn vẹn
docker compose exec -T postgres pg_dump \
  -U "${POSTGRES_USER:-elib}" \
  -d "${POSTGRES_DB:-elib}" \
  -Fc --no-owner --no-acl \
  | sudo tee "${BACKUP_DIR}/elib.dump" > /dev/null

# Dump thêm bản SQL thuần dự phòng
docker compose exec -T postgres pg_dump \
  -U "${POSTGRES_USER:-elib}" \
  -d "${POSTGRES_DB:-elib}" \
  --no-owner --no-acl \
  | sudo tee "${BACKUP_DIR}/elib.sql" > /dev/null

# Kiểm tra file backup không rỗng và đọc được mục lục dump
ls -lh "${BACKUP_DIR}/elib.dump" "${BACKUP_DIR}/elib.sql"
docker compose exec -T postgres pg_restore --list < "${BACKUP_DIR}/elib.dump" | head -n 30
```

> **Chỉ đi tiếp Bước 2** khi file `elib.dump` có dung lượng hợp lý và lệnh `pg_restore --list` hiển thị đầy đủ các bảng.

---

## 2. Kéo image mới, dừng PostgreSQL và cất thư mục `/srv/elib/pgdata` cũ

```bash
# Đảm bảo docker-compose.yml đã đổi image postgres sang pgvector/pgvector:pg16
grep -n "pgvector/pgvector:pg16" docker-compose.yml

# Kéo trước image mới để giảm downtime
docker compose pull postgres

# Dừng PostgreSQL sạch sẽ (graceful shutdown)
docker compose stop postgres

# Cất nguyên vẹn thư mục pgdata cũ (phục vụ rollback nhanh)
sudo mv /srv/elib/pgdata "/srv/elib/pgdata.pre-pgvector-${BACKUP_TS}"

# Tạo thư mục pgdata mới với UID:GID 999:999 (user postgres trong pgvector/pgvector:pg16)
sudo mkdir -p /srv/elib/pgdata
sudo chown 999:999 /srv/elib/pgdata
sudo chmod 700 /srv/elib/pgdata
```

---

## 3. Khởi động `pgvector/pgvector:pg16`, khôi phục dữ liệu và chạy migration `009`

```bash
# Khởi động riêng PostgreSQL với image pgvector/pgvector:pg16
docker compose up -d postgres

# Đợi container healthy
docker compose ps postgres
docker compose logs --tail=30 postgres

# Khôi phục dữ liệu từ bản dump
docker compose exec -T postgres pg_restore \
  -U "${POSTGRES_USER:-elib}" \
  -d "${POSTGRES_DB:-elib}" \
  --single-transaction --no-owner --no-acl \
  < "${BACKUP_DIR}/elib.dump"

# Chạy migration (áp dụng 009_legal_rag.sql: bật vector, unaccent, legal_unaccent, 3 bảng legal_*)
docker compose run --rm elib npm run migrate
```

---

## 4. Kiểm tra xác nhận sau nâng cấp

```bash
# 1. Kiểm tra extension (phải thấy vector, unaccent, pg_trgm, pgcrypto)
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" -c "\dx"

# 2. Kiểm tra hàm legal_unaccent('Điều đường') -> phải trả về đúng 'dieu duong'
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" \
  -c "SELECT legal_unaccent('Điều đường') AS test_unaccent;"

# 3. Kiểm tra 3 bảng mới và index (GIN tsv, HNSW embedding, btree document_id/dieu_so/khoan_so)
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" \
  -c "\dt legal_*" -c "\di legal_*"

# 4. Đối chiếu số bản ghi các bảng cũ phải khớp 100% với Bước 0
docker compose exec postgres psql -U "${POSTGRES_USER:-elib}" -d "${POSTGRES_DB:-elib}" -c "
  SELECT 'users' AS tbl, count(*) FROM users
  UNION ALL SELECT 'documents', count(*) FROM documents
  UNION ALL SELECT 'document_files', count(*) FROM document_files
  UNION ALL SELECT 'standards', count(*) FROM standards
  UNION ALL SELECT '_migrations', count(*) FROM _migrations;
"

# 5. Khởi động lại elib và kiểm tra /health
docker compose up -d elib
docker compose exec elib wget -qO- http://127.0.0.1:3200/health
```

---

## 5. Quy trình Rollback

### Trường hợp A — Rollback toàn bộ về `postgres:16-alpine` + `/srv/elib/pgdata` gốc

```bash
# 1. Dừng cả elib và postgres
docker compose stop elib postgres

# 2. Chuyển thư mục pgdata mới ra ngoài và trả lại bản gốc trước nâng cấp
sudo mv /srv/elib/pgdata "/srv/elib/pgdata.failed-pgvector-${BACKUP_TS}"
sudo mv "/srv/elib/pgdata.pre-pgvector-${BACKUP_TS}" /srv/elib/pgdata
sudo chown -R 70:70 /srv/elib/pgdata

# 3. Đổi lại image trong docker-compose.yml về postgres:16-alpine (hoặc git checkout docker-compose.yml)
#    image: postgres:16-alpine

# 4. Khởi động lại và kiểm tra sức khỏe
docker compose up -d postgres elib
docker compose exec elib wget -qO- http://127.0.0.1:3200/health
```

### Trường hợp B — Giữ `pgvector/pgvector:pg16`, chỉ rollback schema migration `009`

```bash
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 \
  -U "${POSTGRES_USER:-elib}" \
  -d "${POSTGRES_DB:-elib}" \
  < migrations/down/009_legal_rag.down.sql
```

> Giữ thư mục `/srv/elib/pgdata.pre-pgvector-${BACKUP_TS}` và `${BACKUP_DIR}` ít nhất 7 ngày sau khi hệ thống vận hành ổn định rồi mới dọn dẹp.
