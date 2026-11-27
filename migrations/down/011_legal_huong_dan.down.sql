-- Down migration cho 011_legal_huong_dan.sql

ALTER TABLE legal_documents
  DROP COLUMN IF EXISTS huong_dan;
