# AI Studio P0 Core Backend（首批 B）

本目錄為 AI Studio P0 首批 B 核心後端，僅包含 Node.js + TypeScript 實作、SQLite 本機持久化與測試；OpenAPI 契約位於 `../contracts/openapi.v1.yaml`。

## 執行

需求：Node.js 24+（使用內建 `node:sqlite` 與原生 TypeScript type stripping，無框架執行期依賴）。

```sh
cd server
npm install
npm run typecheck
npm test
npm start
```

環境變數：

- `PORT`：預設 `8787`
- `HOST`：預設 `127.0.0.1`
- `AI_STUDIO_DB_PATH`：預設 `server/data/ai-studio.db`（`data/` 已列入 gitignore；測試使用 `:memory:` 或暫存檔）

## 本批端點（皆位於 `/api/v1`，JSON 欄位皆為 snake_case，識別碼皆為伺服器產生 UUID）

- 來源保存：`POST/GET /sources`、`GET /sources/{source_id}`、`POST/GET /sources/{source_id}/snapshots`、`GET /source_snapshots/{snapshot_id}`
- 角色與不可變外觀變體：`POST/GET /characters`、`GET/PATCH /characters/{character_id}`、`POST/GET /characters/{character_id}/appearance_variants`、`GET /appearance_variants/{variant_id}`
- 獨立版本化服裝：`POST/GET /costumes`、`GET /costumes/{costume_id}`、`POST/GET /costumes/{costume_id}/versions`、`GET /costume_versions/{version_id}`
- 場景與隔離實例：`POST/GET /scenes`、`GET /scenes/{scene_id}`、`POST/GET /scenes/{scene_id}/instances`、`GET/PATCH/DELETE /instances/{instance_id}`
- 健康檢查：`GET /health`

## 核心保證

- 來源原文以 UTF-8 位元組原樣保存於不可變 `source_snapshots`（含 SHA-256 與 byte_length）；API 無更新／刪除路由（回 405），資料庫層以 trigger 阻止 UPDATE/DELETE。
- 角色基準固定外觀為不可變 `appearance_variants` v1；新增變體自動遞增 v2、v3…，不可覆寫舊版。
- 服裝為獨立資產，`costume_versions` 自動遞增且不可變，舊版永久可查。
- 實例可任意數量（無 7 人上限），僅能修改 `appearance_variant_id`、`costume_version_id`、`action`、`position`、`panel`；`character_id`、`fixed_appearance`、`appearance_variant` 等角色欄位一律回 400 `immutable_field`，且不影響其他實例或角色原值。
- 未指定外觀變體時採用角色預設 v1；未指定服裝版本時採用角色預設服裝版本（若無則為 null）；`appearance_variant_id: null` 重設為 v1，`costume_version_id: null` 清除服裝。
- 第三方自動抓取來源不繼承柏毅本人授權（`boyi_authorization_effective` 恆為 false）；再散布權僅依另行保存的 `redistribution_authorization_evidence` 判定。
- 授權確認預設值採 ui-ux-v1.1 §7.3 尚未定案時的安全預設：`authorization_confirmed_by_boyi` 未傳時為 `false`。

## 刻意不在本批範圍

畫布 `0–1` 標尺與座標換算、LLM／雲端送出、匯出與確認流程、定案色票 CSS、Prompt 長度估算、Wildcard、快照匯出、ComfyUI 與所有後期階段功能。
