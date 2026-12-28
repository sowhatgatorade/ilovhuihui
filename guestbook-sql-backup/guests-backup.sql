PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE guests (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 12),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 120),
  stamp TEXT NOT NULL DEFAULT '🐾',
  date_label TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  request_id TEXT UNIQUE,
  legacy_id TEXT UNIQUE
);
INSERT INTO guests VALUES(1,'测试访客','SQL 测试留言一，灰灰你好','🐾','2026.12.29',1798470000000,'test-req-001','test-legacy-001');
INSERT INTO guests VALUES(2,'Muse','SQL 测试留言二，写入读回验证','🐾','2026.12.29',1798470060000,'test-req-002','test-legacy-002');
COMMIT;
