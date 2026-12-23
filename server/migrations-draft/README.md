# B 工作區｜0006 增量 SQL 歷史參照（已正式納入 p0-data 79d4629）

狀態：**已核准並正式納入 A 資料層 `p0/data` commit `79d462910d7efe97afa7fd09f02b6e1717ea07bf`**（`db/migrations/0006_scenes_instances.{up,down}.sql` 與本目錄 r2 逐位元相同，SHA-256 不變）。本目錄僅保留歷史審核參照，**不是測試或執行來源**；正式測試/驗證使用 p0-data `79d4629` 的 `db/migrations/0000–0006`（於拋棄式暫存複本套用，不寫入 p0-data）。

- 基準：`p0/data 79d4629`（前 `b5f70f1`）正式七組 migrations `0000–0006`。
- 檔案（歷史參照）：
  - `0006_scenes_instances.up.sql`：up SHA-256 `45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f`。
  - `0006_scenes_instances.down.sql`：down SHA-256 `ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7`。
  - `0006_scenes_instances.schema-diff.md`：schema diff、契約對應與缺口參照。
  - `0006_scenes_instances.rollback-plan.md`：回滾方案與核准後隔離驗證清單參照。
- 現行測試：`server/test/verify-0006.ts` 與 `server/test/run-tests.ts` 直接從 git commit `79d4629` 匯出 p0-data `db/` 並校驗所有 migration SHA-256；不再複製本目錄草案。
- 限制：未 push/PR/deploy、未碰正式資料；正式環境套用仍依 DBA/統籌流程。
