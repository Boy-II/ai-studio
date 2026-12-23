# AI Studio P0 Core Backend（首批 B）

本目錄為 AI Studio P0 首批 B 核心後端，使用 Node.js + TypeScript 與 **PostgreSQL 單庫**（已移除 SQLite）。持久化 schema 使用 A 組權威版本 `p0/data 79d462910d7efe97afa7fd09f02b6e1717ea07bf` 的正式七組 migration `0000–0006`（其中 `0006_scenes_instances` 已正式納入 A data layer）；`server/migrations-draft/` 僅保留已核准歷史參照，不是測試或執行來源。OpenAPI 契約位於 `../contracts/openapi.v1.yaml`。

## 執行

需求：Node.js 24+；應用資料庫須為已套用 `p0/data 79d4629` 正式七組 migration `0000–0006` 的 PostgreSQL（測試使用本機拋棄式 PostgreSQL 17.11 cluster，無 pgvector）。伺服器本身不執行任何 migration/DDL。

```sh
cd server
npm install
npm run typecheck
npm test
DATABASE_URL='postgresql://user@host:5432/ai_studio_dev' npm start
```

環境變數：

- `PORT`：預設 `8787`
- `HOST`：預設 `127.0.0.1`
- `DATABASE_URL`：必填；PostgreSQL 連線字串。未設定時啟動直接失敗，無 SQLite fallback。

## 測試（全新隔離 PostgreSQL，套 p0-data 79d4629 正式 0000–0006）

`npm test` 會依序執行 `test/verify-0006.ts`（SQL/DDL 隔離驗證）與 `test/run-tests.ts`（API 整合測試）。兩者都只啟動拋棄式本機 PostgreSQL cluster（Unix socket、不連線任何既有資料庫），以本地 Git 固定 commit `79d462910d7efe97afa7fd09f02b6e1717ea07bf` 匯出 `p0/data` 的 `db/`（正式七組 migrations `0000–0006`、fixtures、AC04/05/06 SQL tests），校驗 0000–0006 每支 migration 的 SHA-256（0006 up `45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f`、down `ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7`，其餘 0000–0005 亦逐支核對）；**不再複製 `server/migrations-draft/` 草案、不寫入 p0-data**。測試於暫存複本直接套用 p0-data `0000–0006`、fixtures、AC04/05/06 SQL tests；測試結束自動停止並刪除 cluster。需本機有 `initdb`、`pg_ctl`、`psql`、`git`、`tar`。

也可分開執行：`npm run test:sql`（正式 0006 DDL 上下行、checksum、AC04–06、來源/角色/實例/併發/舊快照/失敗回滾）與 `npm run test:api`（API 整合與契約）。

## 本批端點（皆位於 `/api/v1`，JSON 欄位皆為 snake_case，識別碼皆為伺服器產生 UUID）

- 來源保存：`POST/GET /sources`、`GET /sources/{source_id}`、`POST/GET /sources/{source_id}/snapshots`、`GET /source_snapshots/{snapshot_id}`
- 角色與不可變外觀變體：`POST/GET /characters`、`GET/PATCH /characters/{character_id}`、`POST/GET /characters/{character_id}/appearance_variants`、`GET /appearance_variants/{variant_id}`
- 獨立版本化服裝：`POST/GET /costumes`、`GET /costumes/{costume_id}`、`POST/GET /costumes/{costume_id}/versions`、`GET /costume_versions/{version_id}`
- 場景與隔離實例：`POST/GET /scenes`、`GET /scenes/{scene_id}`、`POST/GET /scenes/{scene_id}/instances`、`GET/PATCH/DELETE /instances/{instance_id}`（已以 0006 表真正持久化）
- 健康檢查：`GET /health`（實際查詢 PostgreSQL `SELECT 1`）

## PostgreSQL 契約與映射（p0-data 79d4629 正式 0000–0006）

- `sources`：`authorization_confirmed_by_boyi` ↔ `personal_authorized`（預設 false）；`third_party_auto_fetched` ↔ `provenance_type = 'third_party_auto_crawl'`（非第三方為 `user_provided`）；`redistribution_authorization_evidence` 以 JSONB 字串/null 存於 `redistribution_evidence`（fixture `{}` 映射 null）；`source_reference` 使用 0006 新增欄位 `sources.source_reference`（nullable，legacy NULL 不 backfill）；B 的 `metadata` 與原始本人確認旗標以保留鍵 `__ai_studio_b_v1` 存於既有 `sources.metadata`（A 的 `personal_authorized` 對 `third_party_auto_crawl` 必須為 false；原始 B 旗標保留在 envelope；A fixture 原始 metadata 以 legacy 讀取）。
- `source_snapshots`：`snapshot_number` ↔ `version_no`、`raw_text` ↔ `raw_content`、`byte_length` 不新增欄位，維持 B query `octet_length(ss.raw_content) AS byte_length`（`server/src/services/sources.ts`，UTF-8 bytes；`server/test/sources.test.ts` 已以繁中 `雨夜咖啡館🎨` 驗證 `octet_length=19`、`char_length=6`、`Buffer.byteLength=19`）。API 建立新 snapshot 時**必須寫入完整、非 NULL、捕獲當時凍結的 `source_snapshots.captured_source` JSON object**（含 `boyi_authorization_effective` 等 computed 欄位），由 0006 CHECK 限制為 NULL 或 JSON object；API 請求不可帶 `captured_source`（欄位不齊/未知欄位回 400），回應若遇不完整物件或 legacy NULL 回 `409 unmappable_value`，不從可變 `sources` 重建、不造值、不 backfill。既有 A fixture 3 筆 legacy snapshot 維持 NULL、讀取 B API 回 409。
- `characters` / `appearance_variants`：人格/故事/世界觀存於不可變 `character_versions`（更新透過 `ais_add_character_version` 不可變版本函式新增版本）；`appearance_variants.version_no/name/attributes/is_default` 映射 `version_number/label/fixed_appearance/is_default`，固定外觀 JSON 仍由 API 層驗證非空物件與非空字串值（不另設 DB 非空 CHECK）。`default_costume_version_id` 使用 0006 新增 `characters.default_costume_version_id uuid NULL REFERENCES costume_versions(id) ON DELETE RESTRICT`（nullable、不 backfill）；INSERT 或 UPDATE 值有變時由 trigger 驗證同角色 `character_costumes` M:N 與併發鎖。**B 流程先建立角色（default NULL）、建立/關聯服裝，再 PATCH 設 default；直接 SQL `INSERT INTO characters ... default_costume_version_id` 僅全域 costume（0 條 link）可通過，已關聯其他角色的 costume_version 會被拒。**
- `costumes` / `costume_versions`：`costumes.character_id` 由 `character_costumes` 關聯導出（0 筆為 null、1 筆為該角色；多角色 M:N 關聯查詢回 `409 unmappable_value`）；跨角色服裝拒絕依 `character_costumes` 驗證。**全域規則：0 條 `character_costumes` 關聯＝全域可用；刪除最後一條 link 會使 costume 變成全域（既有引用不失效）；對已被其他角色實例或預設服裝引用的全域 costume 新增第一條 link 會被 0006 guard 拒絕，不得靜默讓跨角引用失效。** `costume_versions.label` 的 nullable 值存於 `asset_versions.payload.b_label`，A 要求非空的 `name` 存為 label 或 costume name。
- **場景 / 實例**：`scenes`（id/title/created_at/updated_at）與 `scene_instances`（穩定 UUID id、scene_id、character_id、appearance_variant_id、costume_version_id、action/position/panel、created_at/updated_at）存在於 0006；無 7 人上限，支援 8+ 同角色實例隔離。僅 `appearance_variant_id`、`costume_version_id`、`action`、`position`、`panel` 可 PATCH；`id`、`scene_id`、`character_id`、`created_at` 及角色固定外觀欄位被 API 400 `immutable_field` 與 DB trigger（55000）拒絕，`updated_at` 由 trigger 更新。跨角 variant 被拒；costume 有 links 時非成員被拒、0 links 全域可用；`spawn` recipe snapshot 後改動 scene_instances/default costume 不影響已凍結的 `recipe_snapshots.instances` 與 `recipe_snapshot_asset_versions`。`characters.default_costume_version_id` trigger 與 `character_costumes` guard 皆先鎖 `costumes` 列再讀取 links，並以 `costumes` 列鎖序列化併發，避免跨角引用失效或沉默漏檢。
- `recipes` / 快照、詞彙批次、規則與模板、繁中檢索等 A 組能力仍以原 migration/fixtures 存在；`npm test` 亦重跑 A 組 AC04/AC05/AC06 SQL 驗收。`0006_scenes_instances` 已正式納入 `p0-data 79d4629`；本輪所有驗證僅在全新拋棄式本機叢集執行，未接觸正式資料、未修改 A、未 push/PR/deploy。

## 刻意不在本批範圍

畫布 `0–1` 標尺與座標換算、LLM／雲端送出、匯出與確認流程、定案色票 CSS、Prompt 長度估算、Wildcard、快照匯出、ComfyUI 與所有後期階段功能。
