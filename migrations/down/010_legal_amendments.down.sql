-- Rollback cho migrations/010_legal_amendments.sql

DROP TABLE IF EXISTS legal_amendments;

ALTER TABLE legal_documents
  DROP COLUMN IF EXISTS phu_luc_khong_nap;
