# 0006_scenes_instances｜回滾方案 r2（已核准，正式納入 p0/data 79d4629）

狀態：**已核准並正式納入 `p0/data` commit `79d462910d7efe97afa7fd09f02b6e1717ea07bf`**；本檔保留為歷史回滾方案參照。正式驗證使用 p0-data `79d4629` `0000–0006`，僅於全新拋棄式本機叢集執行。

## 0. 備份前提

- **本批僅在全新隔離拋棄式本機 PostgreSQL 叢集執行**，不接觸正式資料或既有資料庫；測試結束自動停止並刪除叢集。
- 若未來對**任何非拋棄式資料庫**、或**已有新 schema 資料（scenes／scene_instances／新欄位值）的資料庫**執行 `migrate.sh down` 回滾，**回滾前必須先 `pg_dump` 備份完整資料庫**並驗證備份可還原。回滾會刪除 0006 新表與欄位值，不能用 down 取代備份。

## 1. 交易規格

- 沿用 A `db/scripts/migrate.sh` 的 `psql -1` 單一交易套用；`0006_scenes_instances.up.sql` 不含 `BEGIN/COMMIT`、不含 `CONCURRENTLY` 等非交易 DDL。
- 套用失敗（任何 DDL、trigger/function 建立錯誤）時整個 0006 交易自動 rollback，`schema_migrations` 不寫入 0006，A `0000–0005` 不受影響。
- `down` 同樣為單一交易，只移除 0006 新增物件／欄位／trigger／function；不刪除或改寫 A 原有列資料或舊快照。
- `migrate.sh` 以 SHA-256 checksum 檢查已套用 migration；`p0/data 79d4629` 已正式納入 `p0/data/db/migrations/0006_scenes_instances.{up,down}.sql`。

## 2. 回滾順序（對應 `.down.sql` r2）

1. `DROP TRIGGER trg_character_costumes_guard_links ON character_costumes`
2. `DROP TRIGGER trg_characters_default_costume_validate ON characters`
3. `DROP TABLE scene_instances`、`DROP TABLE scenes`（各自 trigger/index 隨表移除）
4. `DROP INDEX idx_characters_default_costume_version`，再 `ALTER TABLE characters DROP COLUMN default_costume_version_id`
5. `ALTER TABLE source_snapshots DROP CONSTRAINT source_snapshots_captured_source_object`，再 `DROP COLUMN captured_source`
6. `ALTER TABLE sources DROP COLUMN source_reference`
7. `DROP FUNCTION` 依序移除：`ais_guard_character_costume_links()`、`ais_guard_costume_references_for_links(uuid, uuid[])`、`ais_validate_character_default_costume_refs()`、`ais_validate_scene_instance_refs()`、`ais_assert_costume_version_usable_by_character(uuid, uuid, text)`、`ais_assert_appearance_variant_for_character(uuid, uuid, text)`
8. 確認 A 殘留與 rollback 乾淨（核准後才執行）：
   - 0006 新增表／欄位／index／trigger／function 都不存在；
   - `character_costumes` 與 `characters` 上無 0006 trigger；
   - `source_snapshots`、`sources`、`characters`、`character_costumes`、`recipes`、`recipe_snapshots` 舊資料與 A fixtures 不變；
   - `schema_migrations` 該筆 0006 已移除、0000–0005 checksum 不變。

## 3. 資料影響

- 回滾會刪除 0006 新表（`scenes`、`scene_instances`）與新欄位值（`characters.default_costume_version_id`、`sources.source_reference`、`source_snapshots.captured_source`）；A 原有表列資料不刪除、不改寫、不 backfill。
- 因為 0006 沒有推填缺值：既有資料的新欄位原為 NULL；回滾移除欄位不會損失既有 A 值。若套用後已寫入新資料，回滾前必須依第 0 節 `pg_dump` 備份。
- `recipes`、`recipe_snapshots`、`recipe_snapshot_asset_versions` 全程未改動；已保存舊快照位元組／JSONB 不因 up/down 或草稿 scene 變動而改變。

## 4. 核准後隔離驗證清單（已於拋棄式隔離叢集執行並通過）

僅在協調者通知審核通過後，於全新拋棄式本機 PostgreSQL cluster（不連既有庫）執行：

1. 套 `p0/data 79d4629` 0000–0006 + fixtures，記錄 checksum。
2. `migrate.sh up` 套 0006（單一交易）成功；`migrate.sh status` 顯示 6 個 applied。
3. 重跑 A AC04、AC05、AC06 SQL 測試全 PASS（驗證 nullable 欄位、CHECK、trigger 不破壞 A fixtures）。
4. 驗證 B：
   - 跨角外觀變體被拒；`costume_version → costume → character_costumes` M:N 允許／拒絕。
   - `characters.default_costume_version_id` INSERT／UPDATE 有變時驗證；值為 NULL 或未改值不觸發；不 backfill legacy。
   - 解除關聯／新增關聯：0 條 link＝全域可用；刪最後一條 link 變全域且不失效；對已被其他角色引用的全域 costume 加第一條 link 被 guard 拒絕；其他會使既有實例／預設引用角色失效的 link 變更被拒。
   - 併發交易下 `costumes` 列鎖序列化（含 UPDATE 換 costume 依 id 排序鎖兩列），不得漏檢或死鎖；必要時檢查 deadlock 重試策略。
   - 8 個同角色實例各自穩定 UUID 且個別更新互不影響；UPDATE 拒改 `id`、`scene_id`、`character_id`、`created_at`；僅允許五個可變欄位與 trigger 更新 `updated_at`。
   - restart 持久化。
5. 驗證來源：
   - 0006 後建立新 snapshot 必須寫入完整非 NULL `captured_source` JSON object；legacy NULL fixtures 經 B API 回 409、不重建、不造值；`captured_source` CHECK 拒絕非 object。
   - 繁中／emoji `byte_length` 以 `octet_length(raw_content)` 驗證（`server/test/sources.test.ts` 的繁中＋`🎨` 對照 `Buffer.byteLength`，並確認 B query 使用 `octet_length`；已於隔離測試執行通過）。
6. 驗證舊快照：建立/保存 recipe snapshot 後改動 scene_instances/character_costumes，舊 `recipe_snapshots.instances` 與 `recipe_snapshot_asset_versions` 逐欄不變。
7. 驗證回滾：先 `pg_dump` 備份後再 `migrate.sh down`（隔離叢集仍可做備份演練），確認乾淨（0 個 0006 物件／欄位／trigger／function；A 資料不變），再 `up` 重套成功；另以刻意失敗的 DDL/trigger 測試交易 rollback 不殘留半套物件。
