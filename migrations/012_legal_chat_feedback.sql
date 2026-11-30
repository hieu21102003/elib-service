-- BƯỚC L3.1 (P7): Bảng lưu phản hồi người dùng (👍/👎 + ghi chú) cho từng lượt hỏi-đáp Legal RAG.

CREATE TABLE IF NOT EXISTS legal_chat_feedback (
  id          bigserial PRIMARY KEY,
  chat_log_id bigint NOT NULL REFERENCES legal_chat_logs(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  rating      smallint NOT NULL CHECK (rating IN (-1, 1)),
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_legal_chat_feedback_log
  ON legal_chat_feedback (chat_log_id);

CREATE INDEX IF NOT EXISTS idx_legal_chat_feedback_user
  ON legal_chat_feedback (user_id);
