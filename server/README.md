# AI Studio P0 Core Backend（首批 B）

本目錄為 AI Studio P0 首批 B 核心後端，使用 Node.js + TypeScript 與 **PostgreSQL 單庫**（已移除 SQLite）。持久化 schema 使用 A 組權威版本 `p0/data 14cacc020b3547fabfc32e947615eb16a2d4991f` 的正式八組 migration `0000–0007`（含 `0006_scenes_instances` 與 `0007_approval_integrity` approval integrity／delete protections／SECURITY DEFINER 核准退件函式與角色測試）；`server/migrations-draft/` 僅保留已核准歷史參照，不是測試或執行來源。OpenAPI 契約位於 `../contracts/openapi.v1.yaml`。

## 執行

需求：Node.js 24+；應用資料庫須為已套用 `p0/data 14cacc0` 正式八組 migration `0000–0007` 的 PostgreSQL（測試使用本機拋棄式 PostgreSQL 17.11 cluster，無 pgvector）。伺服器本身不執行任何 migration/DDL。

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
- `AI_STUDIO_LOCAL_ENDPOINT_URL`／`AI_STUDIO_CLOUD_ENDPOINT_URL`：選填；`POST /api/v1/analysis/submissions` 使用的分析端點，只接受本機 loopback http(s) stub（localhost/127.0.0.1/::1），拒絕外部 host、含憑證 URL 或非 http(s)；未設定時可送項目回 `failed`/`endpoint_error`（不呼叫、不改送）。

## 測試（全新隔離 PostgreSQL，套 p0-data 14cacc0 正式 0000–0007）

`npm test` 會依序執行 `test/verify-0006.ts`（SQL/DDL 隔離驗證，已擴展至 0000–0007）與 `test/run-tests.ts`（API 整合測試）。兩者都只啟動拋棄式本機 PostgreSQL cluster（Unix socket、不連線任何既有資料庫），以本地 Git 固定 commit `14cacc020b3547fabfc32e947615eb16a2d4991f` 匯出 `p0/data` 的 `db/`（正式八組 migrations `0000–0007`、fixtures、AC04/05/06 SQL tests、0007 approval integrity 與角色測試腳本），校驗 0000–0007 每支 migration up/down 的 SHA-256（0006 up `45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f`、down `ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7`；0007 up `a4c351c904c990f68a07780e7810bc845f9bd53fa0c8d8dd23b9a98b7c335fe8`／down `60301caf4ace5d07fd7c885d56d3a64c8f29430bf1559b3c1f342a2017253906`；0000–0005 亦逐支核對）；**不再複製 `server/migrations-draft/` 草案、不寫入 p0-data**。測試於暫存複本直接套用 p0-data `0000–0007`、fixtures、AC04/05/06 SQL tests（含 0007 partial/full down、full up、full down 驗證；approval security role tests 由 A 的 `db/scripts/run_approval_security_tests.sh` 另行於拋棄式叢集執行）；測試結束自動停止並刪除 cluster。需本機有 `initdb`、`pg_ctl`、`psql`、`git`、`tar`。

目前完整 `npm test` 為 10 suites / 39 tests（含 G 修正新增的 URL 去憑證、角色/啟動守衛、治理路由與混批部分失敗/請求層錯誤測試）。`server/scripts/verify-all.sh [log_file]` 會動態記錄 `git rev-parse HEAD`、前後 `git status --porcelain`、UTC 時間與 log 路徑（不寫死 SHA），並執行 `npm run typecheck` 與 `npm test`。也可分開執行：`npm run test:sql`（正式 0000–0007 DDL 上下行、checksum、AC04–06、0007 partial/full down/up/down、來源/角色/實例/併發/舊快照/失敗回滾）與 `npm run test:api`（API 整合與契約，含 `test/submissions-integration.test.ts` 的 B+C+PG+loopback stub 送出整合）。送出整合測試會唯讀載入 sibling `../p0-analysis/analysis/src/service.ts`（C 022d83d；可用 `AI_STUDIO_P0_ANALYSIS_SERVICE` 覆寫路徑）作為資格基準，不修改 p0-analysis／p0-frontend／p0-data。

## 本批端點（皆位於 `/api/v1`，JSON 欄位皆為 snake_case，識別碼皆為伺服器產生 UUID）

- 來源保存：`POST/GET /sources`、`GET /sources/{source_id}`、`POST/GET /sources/{source_id}/snapshots`、`GET /source_snapshots/{snapshot_id}`
- 角色與不可變外觀變體：`POST/GET /characters`、`GET/PATCH /characters/{character_id}`、`POST/GET /characters/{character_id}/appearance_variants`、`GET /appearance_variants/{variant_id}`
- 獨立版本化服裝：`POST/GET /costumes`、`GET /costumes/{costume_id}`、`POST/GET /costumes/{costume_id}/versions`、`GET /costume_versions/{version_id}`
- 場景與隔離實例：`POST/GET /scenes`、`GET /scenes/{scene_id}`、`POST/GET /scenes/{scene_id}/instances`、`GET/PATCH/DELETE /instances/{instance_id}`（已以 0006 表真正持久化）
- 分析送出（隔離 stub）：`POST /analysis/submissions`（`endpoint_kind: local|cloud`、`endpoint_label`、`items[{item_id?, source_id, snapshot_id}]`；只送往設定的本機 loopback stub，不真實外送）
- 治理路由（canonical，backed by A 函式）：`POST /vocabulary-batches/{batch_id}/rollback`、`POST /rules/{rule_id}/approve`、`POST /rules/{rule_id}/reject`（無 `/rules/{rule_id}/return`）
- 健康檢查：`GET /health`（實際查詢 PostgreSQL `SELECT 1`）

## PostgreSQL 契約與映射（p0-data 14cacc0 正式 0000–0007）

- `sources`：`authorization_confirmed_by_boyi` ↔ `personal_authorized`（預設 false）；`third_party_auto_fetched` ↔ `provenance_type = 'third_party_auto_crawl'`（非第三方為 `user_provided`）；`redistribution_evidence` 為既有 A JSONB 欄位（無新 schema；新寫入只存 canonical C 物件或 `{}`，永不寫 JSON string/wrapper/null）；`source_reference` 使用 0006 新增欄位 `sources.source_reference`（nullable，legacy NULL 不 backfill）；B 的 `metadata` 與原始本人確認旗標以保留鍵 `__ai_studio_b_v1` 存於既有 `sources.metadata`（A 的 `personal_authorized` 對 `third_party_auto_crawl` 必須為 false；原始 B 旗標保留在 envelope；A fixture 原始 metadata 以 legacy 讀取）。
- **第三方本人確認不可繼承（新寫入 422；舊快照相容）**：`POST /api/v1/sources` 若同時 `third_party_auto_fetched=true` 與 `authorization_confirmed_by_boyi=true`，於任何 INSERT 前回 `422` `{error:{code:"authorization_inheritance_forbidden", message, details}}`，不靜默降級、不寫入任何 `sources`/`source_snapshots` row；`third_party_auto_fetched=true` + 確認 `false`/省略仍 `201`，`boyi_authorization_effective=false`、對應 C `self_confirmed=false`、local/cloud 皆可送。B 只接受扁平 snake_case 欄位（巢狀 `authorization.self_confirmed` 等別名為 `400 unknown_field`，不寫入）；無來源 PATCH/PUT/DELETE 路由（`405`），`POST /sources/{id}/snapshots` 只接受 `raw_text`，不可設定或繼承授權欄位。既有已凍結舊 snapshot（含第三方 raw `authorization_confirmed_by_boyi=true`/`boyi_authorization_effective=false`、舊 legacy string 證據）仍可讀可取，送出一律以 `snapshot.captured_source` 凍結的 `third_party_auto_fetched`/`boyi_authorization_effective` 判斷（不繼承、不受新寫入 422 影響）。
- **出處去憑證（G 阻斷 1）**：`POST /api/v1/sources` 寫入前清洗 `source_url` 與 URL-like `source_reference`：移除 userinfo（`u:p@`）、移除名稱符合 `/(key|token|sig|signature|secret|password|auth|session|cookie|code)/i` 的 query 參數、移除 fragment；非敏感參數（如 `ok=1`）保留。無法解析的 URL 回 `400 validation_error`（`details[0].field` 為 `source_url`/`source_reference`、`code="invalid_url"`）且不寫入任何 row。清洗後值存入 `sources` 並凍結進 `source_snapshots.captured_source`；POST/GET／列表／快照回應皆不再出現原始憑證；`/api/v1/analysis/submissions` 的 stub payload 僅含內容與 ids（不含 source_url/憑證）。`source_reference` 若為一般文字（非 URL）則原樣保留。OpenAPI `SourceCreateRequest` 與 info description 已載明。
- **再散布證據三態（DBA 2026-12-23 定案；canonical 對齊 C 022d83d）**：`sources.redistribution_evidence` 沿用 A jsonb；新寫入 canonical 形狀 `{reference: 非空字串 <=2000, allows_redistribution: boolean}`，無證據 null 寫 `{}`；未知 key／缺欄／型別錯回 400 validation_error 且不寫入；legacy `redistribution_authorization_evidence` 非 null 新寫入回 400 `legacy_field_not_writable`（null 可接受為無證據）；兩欄同送回 400 conflict。**讀取 fail-closed**：`{}`/JSON null/SQL NULL → `redistribution_evidence:null`, `redistribution_status:"not_evaluated"`；有效 C 物件 true→`allowed`、false→`denied`；任何 legacy JSON string（即使非空）→ `redistribution_evidence:null`, `not_evaluated`（原文只保留在 deprecated `redistribution_authorization_evidence` 顯示欄，不冒充 C 物件）；malformed JSON（缺欄物件、陣列、數字、布林、未知 key、空 reference、錯型別）→ `null`/`not_evaluated`，不崩潰、不推斷、不 409。Deprecated `redistribution_allowed` 嚴格只由 `status==="allowed"` 推導（legacy string/malformed/denied/not_evaluated 皆 false）。**`redistribution_status` 不影響 `selected_local_endpoint_send_eligible` / `selected_cloud_endpoint_send_eligible`，也不繼承本人確認，不改 `personal_authorized` 或 `third_party_auto_crawl` CHECK。** 新 snapshot `captured_source` 凍結捕獲當下 C 物件/null 與三態；舊 snapshot 凍結值不重算不改寫（舊形狀 legacy string 讀取同樣正規化為 `not_evaluated`，原字串只留 legacy 顯示欄，DB JSON 不變），不可由可變 sources 重建。
- `source_snapshots`：`snapshot_number` ↔ `version_no`、`raw_text` ↔ `raw_content`、`byte_length` 不新增欄位，維持 B query `octet_length(ss.raw_content) AS byte_length`（`server/src/services/sources.ts`，UTF-8 bytes；`server/test/sources.test.ts` 已以繁中 `雨夜咖啡館🎨` 驗證 `octet_length=19`、`char_length=6`、`Buffer.byteLength=19`）。API 建立新 snapshot 時**必須寫入完整、非 NULL、捕獲當時凍結的 `source_snapshots.captured_source` JSON object**（含 `boyi_authorization_effective` 等 computed 欄位），由 0006 CHECK 限制為 NULL 或 JSON object；API 請求不可帶 `captured_source`（欄位不齊/未知欄位回 400），回應若遇不完整物件或 legacy NULL 回 `409 unmappable_value`，不從可變 `sources` 重建、不造值、不 backfill。既有 A fixture 3 筆 legacy snapshot 維持 NULL、讀取 B API 回 409。
- `characters` / `appearance_variants`：人格/故事/世界觀存於不可變 `character_versions`（更新透過 `ais_add_character_version` 不可變版本函式新增版本）；`appearance_variants.version_no/name/attributes/is_default` 映射 `version_number/label/fixed_appearance/is_default`，固定外觀 JSON 仍由 API 層驗證非空物件與非空字串值（不另設 DB 非空 CHECK）。`default_costume_version_id` 使用 0006 新增 `characters.default_costume_version_id uuid NULL REFERENCES costume_versions(id) ON DELETE RESTRICT`（nullable、不 backfill）；INSERT 或 UPDATE 值有變時由 trigger 驗證同角色 `character_costumes` M:N 與併發鎖。**B 流程先建立角色（default NULL）、建立/關聯服裝，再 PATCH 設 default；直接 SQL `INSERT INTO characters ... default_costume_version_id` 僅全域 costume（0 條 link）可通過，已關聯其他角色的 costume_version 會被拒。**
- `costumes` / `costume_versions`：`costumes.character_id` 由 `character_costumes` 關聯導出（0 筆為 null、1 筆為該角色；多角色 M:N 關聯查詢回 `409 unmappable_value`）；跨角色服裝拒絕依 `character_costumes` 驗證。**全域規則：0 條 `character_costumes` 關聯＝全域可用；刪除最後一條 link 會使 costume 變成全域（既有引用不失效）；對已被其他角色實例或預設服裝引用的全域 costume 新增第一條 link 會被 0006 guard 拒絕，不得靜默讓跨角引用失效。** `costume_versions.label` 的 nullable 值存於 `asset_versions.payload.b_label`，A 要求非空的 `name` 存為 label 或 costume name。
- **場景 / 實例**：`scenes`（id/title/created_at/updated_at）與 `scene_instances`（穩定 UUID id、scene_id、character_id、appearance_variant_id、costume_version_id、action/position/panel、created_at/updated_at）存在於 0006；無 7 人上限，支援 8+ 同角色實例隔離。僅 `appearance_variant_id`、`costume_version_id`、`action`、`position`、`panel` 可 PATCH；`id`、`scene_id`、`character_id`、`created_at` 及角色固定外觀欄位被 API 400 `immutable_field` 與 DB trigger（55000）拒絕，`updated_at` 由 trigger 更新。跨角 variant 被拒；costume 有 links 時非成員被拒、0 links 全域可用；`spawn` recipe snapshot 後改動 scene_instances/default costume 不影響已凍結的 `recipe_snapshots.instances` 與 `recipe_snapshot_asset_versions`。`characters.default_costume_version_id` trigger 與 `character_costumes` guard 皆先鎖 `costumes` 列再讀取 links，並以 `costumes` 列鎖序列化併發，避免跨角引用失效或沉默漏檢。
- `recipes` / 快照、詞彙批次、規則與模板、繁中檢索等 A 組能力仍以原 migration/fixtures 存在；`npm test` 亦重跑 A 組 AC04/AC05/AC06 SQL 驗收。`0006_scenes_instances` 與 `0007_approval_integrity` 已正式納入 `p0-data 14cacc0`；B API 無 rules/templates 核准路由，0007 的影響限於 A DB（rules/templates 與版本刪除防護 55000、核准／退件 SECURITY DEFINER 函式、role 測試），B 的送出資格與現有 API 不受影響；本輪所有驗證僅在全新拋棄式本機叢集執行，未接觸正式資料、未修改 A、未 push/PR/deploy。
- **分析送出契約（`POST /api/v1/analysis/submissions`）**：request `{endpoint_kind:"local"|"cloud", endpoint_label, items:[{item_id?, source_id, snapshot_id}]}`；response 200 `{submission_id, endpoint_kind, sent_count, blocked_count, failed_count, results:[{item_id, source_id, snapshot_id, status:"sent"|"blocked"|"failed", endpoint_call_attempted, eligibility:{selected_local_endpoint_send_eligible, selected_cloud_endpoint_send_eligible, redistribution_status}, error}]}`。逐項資格以 **C 022d83d** 為基準：manual 未確認 local=true/cloud=false；manual 已確認 local=true/cloud=true；third-party auto-scrape local=true/cloud=true 且 self_confirmed 恆 false（B raw `authorization_confirmed_by_boyi=true` 不直接當 C `self_confirmed=true`，以 `third_party_auto_fetched`／`boyi_authorization_effective` 映射；不繼承本人確認或再散布）。不合格（如雲端未確認）回 `status:"blocked"`, `endpoint_call_attempted:false`, `error:"cloud_endpoint_not_eligible"`，**零呼叫、不改送、無 fallback**。允許項逐一以最小 payload `{submission_id, endpoint_kind, endpoint_label, item_id, source_id, snapshot_id, content}` POST 到設定的本機 loopback stub（`AI_STUDIO_LOCAL_ENDPOINT_URL`／`AI_STUDIO_CLOUD_ENDPOINT_URL`；僅接受 localhost/127.0.0.1/::1、拒絕外部 host 與含憑證 URL）；payload 不含任何本人確認、third-party、再散布、metadata 或憑證欄位；失敗回 `failed`/`endpoint_error` 不重試、不改送。請求級錯誤：400 `invalid_request`/`invalid_credentials`、404 `item_not_found`、409 `unmappable_legacy`、422 `snapshot_source_mismatch`/`authorization_inheritance_forbidden`（全部在呼叫任何端點前檢查）。舊快照（含第三方 raw confirmed=true/effective=false、legacy string 證據）仍可讀取與送出，送出路徑以 `snapshot.captured_source` 有效凍結值為準。Submission 結果目前不落 DB 稽核表（不改 schema）。
- **第三方雲端資格裁定**：依銀狼裁定，本輪以 C 022d83d 為準（第三方自動抓取 local/cloud 皆可、`self_confirmed` 仍 false、不繼承本人確認/再散布；舊 UI/UX v1.1 §2.1/§3.4/AC-03 的第三方雲端阻擋文字由後續決議覆寫，UI 不再鎖定雲端）。F mock 目前仍保留舊 `authorization_note`「雲端外送自動阻擋」且無 local/cloud eligibility/redistribution 欄位，屬 F 待修正的契約差異。
- **DBA 裁決邊界**：不改 p0-data `0000–0007`、不新增 migration；B 端舊 `redistribution_authorization_evidence` 僅 deprecated 顯示相容（不可當 allowed 推斷）；新 snapshot 一律寫 canonical/fail-closed captured_source。既有 A fixture snapshots 的 `captured_source` NULL 仍維持 409 unmappable（不 backfill）。

## 最小權限角色與啟動守衛（G 阻斷 5）

- `PG_SCHEMA_CONTRACT` 已更新為 `p0/data 14cacc0 eight migrations 0000-0007 (public schema)`；`main.ts` 啟動前呼叫 `assertLeastPrivilegeDatabaseRole`：查 `pg_roles.rolsuper`／`rolbypassrls`（以 `current_user`）並確認 current_user 不擁有 `public` schema 任何表/關聯；任一不符（superuser、bypassrls、table owner）即拒絕啟動並輸出明確錯誤（例：`Refusing to start: database role 'postgres' is not a least-privilege application role (rolsuper=true (superuser)...)`）。`node src/main.ts` 以 superuser `DATABASE_URL` 啟動會 exit 1。
- 測試 harness（`server/test/run-tests.ts`、`helpers.ts`）：拋棄式叢集先建立 `ai_studio_owner`（NOLOGIN、migration owner）與 `ai_studio_app`（LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT）；每個測試 DB 由 superuser 建立並 `OWNER ai_studio_owner`；`migrate.sh up` 與 `seeds/test_data.sql` 以 `ai_studio_owner`（libpq startup `options='-c role=ai_studio_owner'`）執行；全部 API/整合測試 server pool 連 `ai_studio_app`。`roles.test.ts` 驗證 current_user=`ai_studio_app`、rolsuper=false、rolbypassrls=false、非 owner、app DDL 被拒 SQLSTATE `42501`（`CREATE TABLE`、`ALTER TABLE`）與啟動守衛拒絕 superuser/owner。
- **待 A 正式 provisioning**：`p0-data 14cacc0` 目前無 `db/provisioning/roles.sql`；B 先以 `server/test/provisioning-roles.temp.sql`（建立上述兩角色）與 `server/test/provisioning-grants.temp.sql`（每測試 DB 對 B 實際使用表/函式的最小 GRANT：SELECT all tables、sources INSERT/UPDATE、source_snapshots/asset_versions INSERT、characters/costumes INSERT/UPDATE、character_versions/character_relationships/appearance_variants/costume_versions/character_costumes INSERT、scenes INSERT/UPDATE、scene_instances INSERT/UPDATE/DELETE、search_documents INSERT/UPDATE/DELETE、vocabulary_batches/vocabulary_entries UPDATE、vocabulary_effective_events INSERT、`ais_rollback_vocabulary_batch` 與 4 個 0007 approve/reject 函式 EXECUTE；schema public REVOKE CREATE）做**等價臨時佈建**驗證。報告分級：角色分離與 app API 測試為真實 PG+HTTP（使用臨時等效 provision），仍待 A 交付正式 `db/provisioning/roles.sql` 對齊檔名/角色名/完整 GRANT 後重跑。
- `verify-0006.ts` 仍以拋棄式叢集做 SQL/DDL 驗證，但 migrate/seed 改以 `ai_studio_owner` 執行（`ai_studio_app` 無 DDL 權限，不以 app 跑 migration；API tests 全部以 app 跑）。

## Canonical 對外契約與 C/F 對齊清單（G 阻斷 6–8）

B `contracts/openapi.v1.yaml` 為唯一對外契約（B 擁有 `/api/v1/sources` 扁平 schema）。C/F 不動本輪工作區，以下由協調者同步：

### 統一錯誤格式與 code

- Envelope：`{ "error": { "code": <ErrorCode>, "message": string, "details": [ { "field": string, "code": string, "message": string } ] } }`；`details` 永遠是陣列（C 現在是物件且 400 用 `invalid_request`，須改為 B 格式與 code；F mock 的 error details 亦須對齊陣列）。
- 頂層 codes（OpenAPI `ErrorCode` enum）：`validation_error`(400 一般驗證/未知欄位/URL 無效/欄位錯誤)、`invalid_json`(400)、`invalid_path_parameter`(400)、`invalid_request`(400 submissions 請求形狀/未知鍵)、`invalid_credentials`(400 submissions 憑證欄位)、`authorization_inheritance_forbidden`(422 第三方繼承/送出防禦)、`not_found`(404)、`item_not_found`(404 submissions)、`method_not_allowed`(405)、`payload_too_large`(413)、`conflict`(409 狀態衝突/送出不存在的 conflict)、`unmappable_value`(409 舊 snapshot 不完整/不可映射)、`unmappable_legacy`(409 submissions 舊 snapshot)、`snapshot_source_mismatch`(422 submissions)、`forbidden`(403 角色 EXECUTE/DB 權限 42501)、`blocked_pending_dba`(501)、`internal_error`(500)。常見 `details[].code` 包括 `required`、`invalid_type`、`invalid_value`、`invalid_url`、`invalid_uuid`、`invalid_enum`、`invalid_reference`、`invalid_key`、`too_short`、`too_long`、`out_of_range`、`unknown_field`、`immutable_field`、`conflict`、`legacy_field_not_writable`、`not_found`、`unmappable_value`。

### 列舉與映射（以 A DB 為準；OpenAPI schemas 已定義）

| Canonical（OpenAPI schema） | 值 | C 對齊 | F 對齊 |
|---|---|---|---|
| `CandidateKind` | `vocabulary`, `model_rule`, `layout_template` | `template` → `layout_template` | 已一致（`layout_template`） |
| `ApprovalStatus` | `pending_approval`, `approved`, `rejected` | 補 `rejected`（對應 A 0007 退件）；`pending_approval`/`approved` 不變 | `pending` → `pending_approval`；`returned` → `rejected`；`approved` 不變 |
| `VerificationStatus` | `pending`, `verified`, `rejected` | 對應 candidate status 映射；不得用 `returned` 當 A 值 | `verified` 不變；`returned` → `rejected` |
| `CandidateStatus` | `returned_pending`, `routed_vocabulary`, `pending_approval`, `approved`, `rejected` | 現有四值不變，補 `rejected`（規則退件） | `returned`（引文/規則）→ 對應 `returned_pending`（引文）或 `rejected`（核准退件）；`approved`/`pending_approval` 對齊 |
| `VocabularyBatchStatus` | `active`, `rolled_back` | C 詞彙回滾須以 A 為準（非 analysis batch status） | 已一致 |
| `AnalysisBatchStatus` | `open`, `running`, `completed`, `failed` | 現有 `open`/`running`/`completed` 不變；如需失敗增 `failed` | 現有 `running`/`completed`/`failed` 不變；可加 `open` |
| `ModelApplicability` | `generic`, `anima`, `moss`, `krea2`, `h3_image` | 已一致 | `BaseModelId` 等模型列舉補 `generic` |
| `RuleType` | `model_rule`, `layout_template` | `template` → `layout_template` | 已一致 |

### 路徑定案與 C/F 對齊

- `POST /api/v1/sources`：唯一 canonical 為 B 扁平 schema（`title`,`category`,`provider`,`source_url`,`source_reference`,`authorization_confirmed_by_boyi`,`third_party_auto_fetched`,`redistribution_evidence`,`metadata`,`raw_text`）與 B 錯誤格式；C `/api/v1/sources` 的 `acquisition_mode` + 巢狀 `authorization.self_confirmed/confirmed_by` 不相容，C HTTP 須改內部/另一前綴（非 `/api/v1`）或改 B schema，且錯誤格式改 B envelope。F mock `/collections` 與 live client 已以 `/sources` 轉換：F 需保留 B 回傳清洗後 URL、不得 localStorage 保存原始 credentials，並以 B error array 對齊。
- 回滾單一路徑：`POST /api/v1/vocabulary-batches/{batch_id}/rollback`（A README 用；已實作於 B → `ais_rollback_vocabulary_batch`，indicator-only/idempotent）。F 的 `/api/v1/vocabulary_batches/{id}/rollback` 須改為 hyphen 路徑；C 的 `/api/v1/vocabulary/batches/{id}/rollback` 須改同路徑（或改內部）。
- 規則/模板退件：canonical `POST /api/v1/rules/{rule_id}/approve` 與 `POST /api/v1/rules/{rule_id}/reject`（`{rule_id}` 為 A `model_rule_versions.id` 或 `layout_template_versions.id`；B 自動解析 kind 並呼叫對應 A 0007 `ais_approve_*`/`ais_reject_*`；request `{actor, reason?}`）。**沒有** `/api/v1/rules/{rule_id}/return`；F 的 `/rules/{id}/return` 須改 `/reject`；C 需補 rejected 狀態與退件映射（未來 C HTTP 對齊 `/rules/{rule_id}/reject`）。
- B 新增實作路由（皆 backed by A 函式，app role 有最小 EXECUTE）：上述 rollback、rules approve/reject；契約測試與 `governance.test.ts` 驗證 200/404/409/400 與 `/return` 404。

## 刻意不在本批範圍

畫布 `0–1` 標尺與座標換算、實際外部 LLM／雲端外送（僅本機 loopback 隔離 stub）、匯出與確認流程、定案色票 CSS、Prompt 長度估算、Wildcard、快照匯出、ComfyUI 與所有後期階段功能。
