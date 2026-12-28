# 留言板 SQL 测试与备份（2026-12-29）

- 云服务器（腾讯云轻量）上用 SQLite 隔离测试库 `~/guestbook-sql-test/guests-test.db` 验证：建表、写入 2 条测试留言、同 request_id 重复写入被忽略（幂等）、按 seq 降序读回，均跑通。
- `guests-backup.sql` 是该测试库的 `.dump` 备份（691B，SHA256 9cc1ea6420708193957183271c7dfcc6ce039b73c2f1ff71baa0cdeb87263c20），只含测试数据，不含真实留言。
- `schema.postgres.sql` 是 v3 候选的 PostgreSQL 表结构（EdgeOne Makers），随备份一并存档。
- 真实留言数据未进本仓库（公开仓库）；真实数据备份位置待主人确认。
- 线上站未改动。
