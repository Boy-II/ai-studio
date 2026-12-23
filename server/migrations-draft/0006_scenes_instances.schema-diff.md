# 0006_scenes_instances｜Schema Diff r2（已核准，正式納入 p0/data 79d4629）

狀態：**已通過靜態再審與隔離驗證，並正式納入 `p0/data` commit `79d462910d7efe97afa7fd09f02b6e1717ea07bf`**；本檔保留為歷史 schema diff 參照，不是測試來源。
基準：`p0/data 79d4629` 的 `0000–0006`；`0000–0005` 完全不變，`0006_scenes_instances` 已正式納入。

## 0. r2 必改修正摘要（對應亞絲娜審核）

1. 移除 `character_default_costumes` 表；改在 `characters` 新增 nullable `default_costume_version_id uuid REFERENCES costume_versions(id) ON DELETE RESTRICT`、index 與 `trg_characters_default_costume_validate`（INSERT 或 UPDATE 值有變時驗證同角色 `character_costumes` M:N 與鎖）。
2. `ais_guard_character_costume_links` 改為**先鎖 `costumes` 列再讀 `character_costumes`／計算 allowed set**；UPDATE 換 costume 時依 `costume_id` 排序鎖兩列；helper 與驗證函式也先鎖再讀。
3. `captured_source` 維持 nullable（legacy fixtures NULL、不推填），新增 `CHECK (captured_source IS NULL OR jsonb_typeof(captured_source) = 'object')`；契約明訂 0006 後新 snapshot 必須寫入完整非 NULL 凍結 `captured_source`，legacy NULL 回 409、不重建；不新增 `byte_length` 欄位，維持 `octet_length(raw_content)`。
4. 移除 `scenes.recipe_id` 與相關 index；P0 B API 不改 recipes，未來若需關聯另開 migration。
5. `ais_validate_scene_instance_refs` 的 UPDATE 防線新增禁止修改 `id`、`created_at`，僅 `appearance_variant_id`、`costume_version_id`、`action`、`position`、`panel` 可改（`updated_at` 由服務／trigger 管理）。

## 1. 對 A 既有物件的增量變更（皆為新增，不改 A migration 檔、不覆寫資料）

| 物件 | 變更 | 說明 |
|---|---|---|
| `sources` | 新增可為 NULL 欄位 `source_reference text` | 取代目前 B server 在 `sources.metadata` 的封裝；既有列維持 NULL，**不推填** |
| `source_snapshots` | 新增可為 NULL 欄位 `captured_source jsonb` + CHECK `source_snapshots_captured_source_object`: `captured_source IS NULL OR jsonb_typeof(captured_source) = 'object'` | 只允許 NULL（legacy）或 JSON object；既有 A fixture 3 筆維持 NULL，**不從可變 `sources` 重建、不推填** |
| `characters` | 新增可為 NULL 欄位 `default_costume_version_id uuid REFERENCES costume_versions(id) ON DELETE RESTRICT`、index `idx_characters_default_costume_version`、trigger `trg_characters_default_costume_validate` | 取代被移除的 `character_default_costumes` 表；INSERT 或 UPDATE 值有變時驗證同角色 `character_costumes` M:N；既有列維持 NULL、**不 backfill** |
| `character_costumes` | 新增 trigger `trg_character_costumes_guard_links`（BEFORE INSERT/UPDATE/DELETE） | 先鎖 `costumes` 列，再檢查變更後 allowed set 是否仍涵蓋既有 `scene_instances` 與 `characters.default_costume_version_id` 引用；不修改任何列 |

未變更：`0000–0005` 所有 migration 檔、`recipes`、`recipe_snapshots`、`recipe_snapshot_asset_versions`、`asset_versions`、`asset_version_sources`、`character_versions`、`appearance_variants`、`costume_versions` 的欄位與 trigger 定義（本草案不建立 scenes→recipes 關聯）。

## 2. 新增資料表

### `scenes`
- `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`（穩定 scene ID）
- `title text NOT NULL DEFAULT ''`
- `created_at timestamptz NOT NULL DEFAULT now()`
- `updated_at timestamptz NOT NULL DEFAULT now()`；`trg_scenes_touch_updated_at` 使用既有 `ais_touch_updated_at()`
- **無 `recipe_id`**：P0 B API 沒有 recipes；不解釋 recipes 為 scenes，也不保留未經銀狼明文依據的關聯；未來需要時另開 migration。

### `scene_instances`
- `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`（穩定實例 ID；更新不變）
- `scene_id uuid NOT NULL REFERENCES scenes(id) ON DELETE CASCADE`
- `character_id uuid NOT NULL REFERENCES characters(id) ON DELETE RESTRICT`
- `appearance_variant_id uuid NOT NULL REFERENCES appearance_variants(id) ON DELETE RESTRICT`
- `costume_version_id uuid REFERENCES costume_versions(id) ON DELETE RESTRICT`（NULL 表示無服裝）
- `action text NOT NULL DEFAULT ''`、`position text NOT NULL DEFAULT ''`、`panel text NOT NULL DEFAULT ''`
- `created_at timestamptz NOT NULL DEFAULT now()`、`updated_at timestamptz NOT NULL DEFAULT now()`
- indexes：`(scene_id, created_at, id)`、`character_id`、`appearance_variant_id`、`costume_version_id`
- `trg_scene_instances_touch_updated_at` 使用既有 `ais_touch_updated_at()`
- `trg_scene_instances_validate_refs`（BEFORE INSERT/UPDATE）：
  - UPDATE 禁止改 `id`、`scene_id`、`character_id`、`created_at`（SQLSTATE 55000）；僅 `appearance_variant_id`、`costume_version_id`、`action`、`position`、`panel` 可改；`updated_at` 由服務／trigger 更新例外。
  - 檢查 `appearance_variant.character_id = NEW.character_id`，不符回 23514。
  - 當 `costume_version_id` 非 NULL：走 `costume_version → costume → character_costumes` 檢查；costume 若有任何關聯，NEW.character_id 必須在關聯中；無關聯（0 條）則為全域可用。

## 3. 新增函式與 trigger

- `ais_assert_appearance_variant_for_character(uuid, uuid, text)`：驗證 variant 存在且 `variant.character_id` 等於角色；variant 不可變，無競態。
- `ais_assert_costume_version_usable_by_character(uuid, uuid, text)`：驗證 costume_version → costume → `character_costumes` M:N；**先對 `costumes` 該列 `SELECT ... FOR UPDATE`**，再讀 `character_costumes`，與關聯變更 trigger 序列化。
- `ais_validate_scene_instance_refs()` + `trg_scene_instances_validate_refs`：實例 insert/update 驗證與不可變欄位防線。
- `ais_validate_character_default_costume_refs()` + `trg_characters_default_costume_validate ON characters`：`characters` INSERT 或 UPDATE 且 `default_costume_version_id` 有變（非 NULL）時，以 NEW.id 驗證同角色 `character_costumes` M:N 與併發鎖；值為 NULL 或 UPDATE 未改值時不動作。
- `ais_guard_costume_references_for_links(uuid, uuid[])`：先鎖 `costumes` 列，再檢查 post-change allowed character set；references 來源為 `scene_instances` 與 `characters.default_costume_version_id`；若 allowed 非空且任一引用角色不在 allowed 即拒絕（23514）；allowed 為空（0 條 link）表示 costume 為全域，不視為失效。
- `ais_guard_character_costume_links()` + `trg_character_costumes_guard_links`：
  - **任何耗用 `character_costumes` 或計算 allowed set 之前先鎖 `costumes` 列**；INSERT/DELETE 先鎖單一 costume 列；UPDATE 改 costume 時先依 `costume_id` 排序鎖新舊兩列，取得鎖後才分別重算 old/new allowed set。
  - `character_costumes` INSERT/UPDATE/DELETE 的事後 allowed set 若使既有實例／預設服裝角色不在集合內，即拒絕；不會靜默讓跨角引用失效。
  - **全局規則（文件／契約同步明訂）**：
    - 0 條 `character_costumes` 關聯＝全域可用（任何角色可選用）。
    - 刪除最後一條 link 會使 costume 變為全域（既有其他角色引用不會失效）。
    - 對「已被其他角色引用的全域 costume」新增第一條 link 會被 guard 拒絕（因事後 allowed set 僅該角色，其他角色引用將失效）；需先處理那些實例／預設引用，或同時納入關聯角色。

## 4. 契約對應與刻意不變更

- **來源凍結值（captured_source）**：
  - `source_snapshots.captured_source` 保持 nullable；既有 A fixture 3 筆維持 NULL，不推填。CHECK 只允許 NULL 或 JSON object。
  - **0006 通過並套用後**：B 建立任何新 snapshot **必須寫入完整、非 NULL、create time 凍結的 `captured_source` JSON object**（含當下 computed 欄位，例如 `boyi_authorization_effective`／`redistribution_allowed` 等，依捕獲當時來源狀態），不得在讀取時由可變 `sources` 重建。
  - 舊資料（legacy NULL）經 B API 讀取時回 `409 unmappable_value`，不得造值；此規則同步寫入 `server/README.md` 與 `contracts/openapi.v1.yaml` 描述。
  - **`byte_length` 不新增欄位**：維持 B query `octet_length(ss.raw_content) AS byte_length`（`server/src/services/sources.ts`）；既有隔離測試 `server/test/sources.test.ts` 的 rawText 已含繁中與 emoji `🎨` 並以 `Buffer.byteLength(rawText, 'utf8')` 對照 `snapshot.byte_length`；0006 後隔離測試再補明確繁中/emoji octet_length 驗證與確認實際 query 仍使用 `octet_length`。
- **來源授權**：沿用 A `sources.personal_authorized boolean NOT NULL DEFAULT false` 與既有 CHECK `NOT (third_party_auto_crawl AND personal_authorized)`；`third_party_auto_crawl` 不可確認（無法將 `personal_authorized` 設 true）。B API 原始確認旗標目前存於 server metadata envelope（不新增欄位）；凍結值由新 snapshot 的 `captured_source` 捕捉。待審核確認是否需另立欄位。
- **角色預設關聯**：`characters.default_costume_version_id` 為 nullable FK，不覆寫既有 A 值、不 backfill；INSERT/UPDATE 有變時 trigger 驗證同角色 `character_costumes` M:N 與併發鎖。既有 A fixture 角色維持 NULL；B metadata 舊值由伺服器過渡期讀取，通過後再決定是否切換寫入與另案 backfill。預設外觀仍由 `appearance_variants.is_default`（partial unique index）與 A 不可變 trigger 管理，不改為新表。
- **穩定 ID**：`scenes.id`、`scene_instances.id` 為 UUID PK；更新只改可變欄位，ID／created_at 不變；不使用 `recipe_snapshots.id` 當實例 ID。
- **版本來源**：`scene_instances` 只引用不可變 `appearance_variants.id`／`costume_versions.id`；A 既有 `asset_versions`、`asset_version_sources`、`recipe_snapshot_asset_versions` 為版本來源依據，本草案不改動。儲存配方快照時仍由既有 `recipe_snapshots.instances` 與 `recipe_snapshot_asset_versions` 凍結，不影響舊快照。
- **固定外觀**：`fixed_appearance` 對應 `appearance_variants.attributes`；本草案不新增任何 `attributes` 非空 CHECK；維持現行 API 驗證（required 非空 object、value 非空字串）。
- **人格／故事／世界觀**：仍走 A `character_versions` 不可變版本與 `ais_add_character_version` 函式流程；不新增可直接覆寫角色文字的欄位。既有 v1 外觀預設由 `is_default`／函式維持，不改不可變 trigger。
- **recipes 與快照**：本草案完全不動 `recipes`、`recipe_snapshots`、`recipe_snapshot_asset_versions`；不建立 scene→recipe 關聯；`recipe_snapshots.instances` 只在保存快照時由既有流程凍結，草稿 scene 欄位變動不影響舊快照。
- **相容性**：新增欄位皆 nullable、新表初始為空、無 backfill，A 既有 fixtures 插入欄位清單不變仍可運作（待審核後才在隔離 DB 實測）。

## 5. 送審缺口／待決事項

1. **隔離驗證已完成**：0006 r2 已於全新拋棄式本機 PostgreSQL 叢集通過正式 p0-data 79d4629 `0000–0006` 的隔離驗證（apply/checksum/AC04–06/down/up/重啟/八例隔離/舊快照不受影響/失敗回滾）；仍僅隔離叢集，未碰正式 DB。
2. **`captured_source` 既有 A fixtures 為 NULL**：不推填；需 DBA 確認接受 nullable，或另案允許 backfill；legacy NULL 經 B API 回 409。0006 後新 snapshot 必須寫入完整非 NULL 凍結物件。
3. **來源授權原始旗標**：A `personal_authorized` 對 third-party 必須 false；目前 B raw `authorization_confirmed_by_boyi=true` 僅存在 server metadata envelope，未進新 schema。是否新增專用欄位或調整 API 需 DBA 決定。
4. **`redistribution_evidence` jsonb vs B string|null**：本草案未改；非空 JSON object 仍無法無損映射 B string（回 409）。
5. **`character_relationships.description`**：B OpenAPI 無此欄，A fixture 的 description 不會出現在 B response；是否擴充契約需統籌決定。
6. **`character_relationships` 自關聯**：A CHECK 禁止 `related_character_id = character_id`；B API 未明文處理，目前會落到 DB error；需確認是否 API 改回 400。
7. **`characters.default_costume_version_id` 不 backfill**：通過後需決定伺服器是否雙讀 legacy metadata 並改寫新欄位；是否另行 backfill 待核准。
8. **costume M:N 單一欄**：B API `character_id` 為單一 nullable；若 A 資料同一 costume 有多角色關聯，B response 仍無法無損表示（目前回 409）；是否擴充 API 或限制資料需決議。
9. **版本建立函式**：目前 B server 部分直接 insert A 表（payload/asset_versions 對齊 A 函式）；DBA 要求「人格故事世界觀走不可變版本函式」，通過後可改呼叫 `ais_add_character_version`／相關函式並補測；本草案不改 A 函式。
10. **全域 costume 行為**：0 條 link＝全域、刪最後 link 會轉全域、對已被其他角色引用的全域 costume 加第一條 link 會被 guard 拒絕；是否需改為更嚴格（例如禁止刪最後 link 或加 link 前強制先解除引用）待審核確認。
