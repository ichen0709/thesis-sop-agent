# thesis-sop-agent

企管系研究生離校 SOP 問答 agent：學生選階段、輸入問題，agent 只根據文件庫回答並附出處。

- **Worker 版（本 branch `cloudflare-backend`）：** 瀏覽器 → Cloudflare Worker → Google Gemini API（免費額度）。目前不公開，只有 Cloudflare Access 名單內的信箱能開啟；需要 Gemini API 金鑰。
- **本機版（`main`，tag `local-version-v1`）：** 本機網頁，後台呼叫已登入的 `claude -p`，不需要 API 金鑰。這個 branch 的 repo 裡也還保留這份程式。

- 需求：`docs/requirements.md`
- 架構：`docs/architecture.md`
- 開發規則：`CLAUDE.md`
- Worker 版的決定、實測與階段紀錄：`docs/cloudflare-plan.md`
- 資料處理說明（哪些資料送到 Google、不送什麼、紀錄與官方條款）：`docs/data-handling.md`

目前進度：**本機版（main）**的階段 1（防護）、階段 2（文件庫）、階段 3（問答畫面）已完成，流程圖、文件清單、情境範例還沒做（本機版的階段 4、5）。**Worker 版（本 branch）**的階段 0 到 5（含真實呼叫的穩定度實測）已完成，階段 6（文件與提示文字、503 紀錄代號、前端載入狀態）進行中，階段 7（部署）等使用者說可以。階段表見 `docs/cloudflare-plan.md` 第 9 節。

## 環境

### Worker 版（本 branch）

- Node.js 與 npm；在 `worker/` 資料夾執行 `npm install`（相依套件版本固定）。
- 每日計數的鹽值 `DAILY_COUNTER_SALT`：同樣由你自己填進 `worker/.dev.vars`（至少 16 個字元的隨機字串，不要用真實密碼）。沒填時，`npm run dev` 的每次提問都會回「現在無法回答」（紀錄 `config_missing`）；`npm run dev:demo` 有自己的假鹽值，不需要填。
- Gemini API 金鑰：由你自己填進 `worker/.dev.vars`（被 git 忽略；範本 `worker/.dev.vars.example` 只有變數名稱，沒有值）。**不要把金鑰貼進對話、commit 或任何文件。**
- Windows PowerShell 擋 `npm.ps1`、`npx.ps1` 時，改用 `npm.cmd`、`npx.cmd`。

### 本機版（main）

- Python 3.12、[uv](https://docs.astral.sh/uv/)
- 已登入的 Claude Code（`claude`）。不需要 API 金鑰，也不要設 `ANTHROPIC_API_KEY`。

```text
uv sync
```

## 執行測試

```text
uv run pytest
```

Worker 版的測試（在 `worker/` 資料夾；不呼叫真實 API、不花額度、不需要金鑰）：

```text
npm run typecheck
npx vitest run
```

Python 與 Worker 共用 `tests/vectors/` 的測試向量，任何一邊偏離都會失敗。以下是本機版（main）的測試說明：

全部使用假的 `claude`（`tests/fakes/fake_claude.py`），不花額度，約 15 秒。

畫面邏輯（`web/app.js`）的測試用 Node 內建的測試執行器在假的 DOM 上執行（`tests/js/`，由 `tests/test_web_js.py` 呼叫）。
Node 只是開發用工具；沒有安裝 Node 時這幾個測試會被略過，其餘照跑。

## 啟動 Worker 版（本機開發）

在 `worker/` 資料夾：

```text
npm run dev:demo      # 假模型與假文件庫，不花額度、不需要金鑰（每日上限放寬）
npm run dev           # 真的呼叫 Google Gemini，會用掉免費額度，需要先填 worker/.dev.vars
npm run dev:sample    # 真的 Gemini ＋ 範例文件庫（tests/fixtures/library_ok），給展示用；同樣會用掉額度
```

打開 <http://127.0.0.1:8787>。兩個指令都只綁定 `127.0.0.1`，並帶著「本機免 Access」的設定（只在本機開發有效，部署時沒有）。`npm run dev` 的每一次提問都會真的送到 Google，請先讀 `docs/data-handling.md`。

**`npm run dev:sample`（展示用）：** `library/` 已放入系辦的公開文件（repo 已是 13 份（含運籌所修業要點，系辦 2026-12-03 來信確認為公開文件），線上仍是 12 份，待部署；見 `docs/real-library-checks.md`），`npm run dev` 用的是這些真文件；`dev:sample` 用 `tests/fixtures/library_ok` 的範例文件（假資料，`public: false` 的那份會被自動排除）建置到 `worker/sample/generated/`（被 git 忽略），模型是真的 Gemini。
- 啟動時會印出 `*** 使用範例文件庫，非系辦文件 ***`。網頁上的畫面沒有另外的警示，卡片下方仍是 `data/contact.json` 的真實系所聯絡方式。
- Host／Origin 檢查、每分鐘限流（每人 6 次、全站 8 次）、每日限流（每人 30 次、全站 200 次）都和正式版相同，所以展示與彩排的每一題都會用掉 Gemini 的免費額度與每日計數；本機計數存在 `worker/.wrangler/`，刪掉就重設。
- 需要 `worker/.dev.vars` 裡的 `GEMINI_API_KEY` 與 `DAILY_COUNTER_SALT`（至少 16 字元），由你自己填。
- **它不會被部署帶走：** `npm run deploy` 先用 `library/` 重新建置到 `src/generated/`，再用 `wrangler.jsonc` 部署；範例檔案在 `worker/sample/`，`src/` 沒有任何引用，正式的打包輸出也找不到它（`worker/test/sample-config.test.ts`、`worker/test/bundle-production.test.ts`）。

## 部署 Worker 版（階段 7，尚未部署）

部署到 Cloudflare 的 `workers.dev`，前面用 Cloudflare Access 的具名 email 名單擋住。**目前只完成部署前的準備，還沒有部署**；這次部署是基礎設施驗證，`library/` 是空的，所有提問都會顯示「現在無法回答」。

- 完整步驟（後台設定、填入設定、`wrangler login`、`deploy:dry-run`、`deploy`、兩個 secret、部署後驗證清單、補人、登出、回復）見 [`docs/deployment.md`](docs/deployment.md)。
- `npm run deploy` 與 `npm run deploy:dry-run` 會先跑 `npm run check:config`：`ALLOWED_HOSTS`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` 要嘛全空（Worker 會 fail closed，所有請求 403）、要嘛全填好且格式正確，同時檢查預覽網址已關閉、沒有本機略過驗證、`vars` 裡沒有金鑰、沒有範例或示範的痕跡。
- 金鑰與鹽值只能用 `wrangler secret put`，由你自己在終端機輸入；email 名單只存在 Cloudflare 後台的 Access policy，不進 repo。
- 範例文件庫（`npm run dev:sample`）絕對不會被部署帶走。

## 啟動伺服器（本機版 main）

```text
uv run python -m sop_agent.server
```

打開 <http://127.0.0.1:8000>。只綁定 `127.0.0.1`。

- 啟動時載入文件庫一次，**換新版文件要重啟伺服器**。
- 文件庫是空的，伺服器照常啟動（學生提問會看到「無法回答」訊息）；只有文件檔頭有錯才會停下來並列出檔名與問題。
- 階段選單來自 `data/stages.json`。已是正式的四個階段（口試前、口試後、論文上傳、離校），不再有 `placeholder` 旗標（沒有這個旗標就等於 `false`，畫面不標「範例資料，非正式規定」）。`placeholder` 這個機制仍在：日後若又放占位內容，標 `"placeholder": true` 即可。
- 系所聯絡方式來自 `data/contact.json`，顯示在查不到卡、範圍外卡、無法回答訊息下方（回答卡不顯示）。**只放系所層級的公開資訊，不放承辦人個人的姓名或個人信箱。** 資料取自系所官網，**網站改版時要重新核對**，並更新 `checked_on`。`office_hours` 留空就整行不顯示；`sources`（來源網址）只供核對，畫面不顯示。
- **改完 `contact.json` 要重啟伺服器，並看終端機的啟動說明。** 資料有任何問題（找不到檔案、JSON 壞掉、欄位空白或格式錯誤），整份聯絡方式不顯示，畫面上不會有任何錯誤提示，卡片只剩「請洽系辦」；伺服器照常啟動，只有終端機會印「警告：…」，指出是哪個欄位。
- 文件檔頭的 `stages` 有不在階段選單裡的名稱時，啟動時會印警告（那些文件選了階段後會選不到）。
- 請求本文上限在 `config.toml` 的 `limits.max_body_bytes`（預設 8192），超過回 400，不呼叫模型。

| 路徑 | 說明 |
|---|---|
| `GET /` | 問答頁 |
| `GET /api/meta` | 階段選單、文件庫最後更新日期、字數上限、固定文字、聯絡方式 |
| `POST /api/ask` | `{"question": "...", "stage": "口試前" 或 null}` → 四種卡片之一（`answer`、`no_info`、`out_of_scope`、`unavailable`），都回 200；輸入不合格回 400；來源不符回 403 |

## 示範伺服器（不花額度）

```text
uv run python tests/demo_server.py
```

假的 claude ＋ 假文件（`tests/fixtures/library_xss/`），只綁 `127.0.0.1`，套用和正式伺服器同一個 `create_app`（同樣的 Host/Origin 檢查與 CSP）。
在問題裡打關鍵字會得到不同的結果，啟動時會印出完整對照。紀錄檔寫到暫存資料夾，不寫進專案的 `logs/`。

## 文件庫

系辦的文件轉成 Markdown 後放在 `library/`。原始檔（PDF、Word）放 `raw_docs/`，這個資料夾已被 git 忽略，不要 commit。

### 文件命名規則

- **檔名與 `id` 一律用小寫英文與連字號**，例如 `thesis-oral-exam-sop.md`，`id` 也是 `thesis-oral-exam-sop`。
- **檔名（不含 `.md`）必須和 `id` 完全相同。** 不一致程式會報錯。
- 程式實際允許的字元是英數字、底線、連字號，開頭必須是英數字；我們約定只用小寫英文與連字號，統一好找。
- **中文名稱放在檔頭的 `title`**，不要放在檔名。
- 一份文件一個檔案。新版不要改檔名：直接替換檔案，並更新 `version_date`。
- 舊版移到 `library_archive/`（程式不讀）。

### 來源與訪談整理

- **正式規定與表單**：`source` 填文件名稱與發文單位，`version_date` 是文件本身的版本日期。
- **承辦人訪談整理**：`source` 填「承辦人訪談整理」，`version_date` 填訪談日期，`title` 結尾加「（訪談整理）」，學生從出處就分得出這不是正式規定。
- 訪談整理放進 `library/` 之前，必須經承辦人確認。確認紀錄不放進 repo，存在不公開的地方；commit 訊息最多寫「已經承辦人確認」，不寫姓名與內容。理由見 `docs/requirements.md` 第 10 節。
- 這項確認是人的流程，檔頭沒有對應欄位，程式也不會檢查。

### 範例檔頭

每份文件的最前面都要有檔頭，用 `---` 包起來；檔頭下面才是內文。這是 `library/thesis-oral-exam-sop.md` 的樣子（內容為示意）：

```text
---
id: thesis-oral-exam-sop
title: 論文口試辦理流程
source: 系辦（例如：系辦公告、系網頁網址，或提供者與提供日期）
version_date: 2025-09-01
public: true
stages: [口試前, 口試後]
---
（這裡開始是內文，逐字照系辦原文，不要改寫、不要翻譯。）
```

「訪談整理」的範例檔頭（假資料，不是真的文件）：

```text
---
id: oral-exam-common-mistakes
title: 口試申請常見錯誤（訪談整理）
source: 承辦人訪談整理
version_date: 2025-10-15
public: true
stages: [口試前]
---
（這裡開始是經承辦人確認過的整理內容。）
```

欄位說明：

| 欄位 | 必填 | 說明 |
|---|---|---|
| `id` | 是 | 唯一代號，等於檔名 |
| `title` | 是 | 文件的中文名稱，顯示在網頁的出處上 |
| `source` | 是 | 來源：誰提供、從哪裡取得 |
| `version_date` | 是 | 這份文件的版本日期，格式一定要 `YYYY-MM-DD`（例如 `2025-09-01`），必須是真的日期 |
| `public` | 是 | 只能寫 `true` 或 `false`。`false` 的文件**不會被載入**，也不會給模型讀 |
| `stages` | 否 | 適用的階段，寫成 `[階段一, 階段二]`。不寫或寫 `[]`，代表所有階段都適用。階段名稱要和網頁的階段選單一致（名稱還沒決定） |
| `type` | 有 `index.md` 時是 | OKF（Open Knowledge Format v0.3）的類型，小寫英文（機器用的 label），例如 `regulation`、`procedure` |
| `description` | 有 `index.md` 時是 | 一句話的摘要（新寫的，不是原文），只用在 `index.md`，**不送進模型**、不算字數、不做出處比對 |

**OKF 目錄 `library/index.md`：** 文件庫最上層的 `index.md` 是 OKF v0.3 的目錄，不是文件。檔頭只能有 `okf_version`（`"0.3"`）、`title`、`description`、`license`；內文只能是標題、空行或條目 `- [標題](./檔名.md) - 描述`。每份公開文件剛好列一次，標題與描述必須和該文件檔頭的 `title`、`description` 完全相同；不公開的文件不可以列。不一致時建置與本機版啟動都會失敗。其他位置的 `index.md` 與任何 `log.md` 是 OKF 保留檔名，放了會報錯。部署前的 `check:config` 會確認 `library/index.md` 存在。

轉文件時請注意：

- 內文要逐字照系辦原文。網頁顯示的出處片段會和內文逐字比對，改寫過的內文會讓引用對不上。
- 欄位名稱打錯（例如把 `stages` 打成 `stage`）會報錯，不會被默默忽略。
- 轉完檢查一次：

```text
uv run python -m sop_agent.library
```

這個指令會列出載入了哪些文件、略過幾份不公開的、文件庫最後更新日期；檔頭有問題會一次列出所有檔案和問題（只有檔名與問題種類，不印檔案內容），結束碼不是 0。

「文件庫最後更新日期」由程式從所有已載入文件的 `version_date` 取最大值，不需要手動輸入。

### 程式怎麼用文件庫

- `src/sop_agent/library.py`：掃描、讀檔頭、建登記表。`library_archive/` 不讀；`public: false` 不載入。
- `src/sop_agent/selector.py`：依階段選文件。選了階段放「`stages` 為空」加上「`stages` 含該階段」的文件。結果有四種狀態：

| 狀態 | 意思 | 上層（階段 3）怎麼處理 |
|---|---|---|
| `ok` | 有文件可用 | 組 prompt |
| `library_empty` | 文件庫完全沒有可用文件 | 「無法回答」訊息，紀錄 `library_empty` |
| `no_docs_for_stage` | 有文件，但沒有任何一份適用於該階段 | 「查不到卡」 |
| `over_budget` | 總字數超過 `max_prompt_chars`（30,000，`config.toml`） | 暫時走「無法回答」訊息；挑段落尚未實作。Worker 的 `build:library` 會在任何階段超過時讓建置失敗，所以正式環境不會發生 |

- 選出的文件用 `Selection.by_id()` 交給 `verify.py` 核對 `doc_id`、`version_date`，並比對內文（檔頭不算內文）。

## 五項防護在哪裡

每項在程式裡用「防護 N 開始／結束」註解標出，一開始全部開啟。行號是大約值，以搜尋「防護 N 開始」為準。

### 本機版（main）

| 防護 | 檔案 | 大約行號 |
|---|---|---|
| 1 暫存資料夾 | `src/sop_agent/runner.py` | 125–147 |
| 2 權限限制（旗標、移除金鑰環境變數） | `src/sop_agent/runner.py` | 34–76 |
| 3 問題當資料（組 prompt、中和標記） | `src/sop_agent/prompt.py` | 14–81 |
| 3 問題當資料（輸入驗證、階段白名單） | `src/sop_agent/ask.py` | 85–102 |
| 4 輸出檢查（格式） | `src/sop_agent/schema.py` | 29–102 |
| 4 輸出檢查（出處驗證、「適用」欄 term 檢查） | `src/sop_agent/verify.py` | 16–162 |
| 4 輸出檢查（解析、驗證、沒過改查不到卡） | `src/sop_agent/ask.py` | 138–163 |
| 5 請求來源檢查與回應標頭 | `src/sop_agent/server.py` | 28–56、113–125 |
| 5 請求本文大小限制 | `src/sop_agent/server.py` | 59–77 |
| 5 伺服器端移除控制字元 | `src/sop_agent/cards.py` | 46–53 |
| 5 前端安全寫入 | `web/safe.js` | 4–29 |
| 5 畫面只用 safe.js 寫入 | `web/app.js` | 16–80 |

`tests/test_protection_markers.py` 會檢查五項標記都在、開始與結束成對，也會檢查沒有關閉防護的開關。

### Worker 版（本 branch）

| 防護 | 檔案 |
|---|---|
| 1 暫存資料夾（沒有檔案系統與子行程，對應「每個請求獨立、問題與回答不保存」、「不公開文件進不了包」，以及「每日計數只存雜湊、次數、日期」） | `worker/src/index.ts`、`worker/src/daily-count.ts`、`worker/scripts/library.ts`、`worker/scripts/build-library.ts`（兩區） |
| 2 權限限制（請求只有固定欄位、沒有任何工具；金鑰只在一處讀取） | `worker/src/gemini-client.ts`、`worker/src/gemini-env.ts` |
| 3 問題當資料 | `worker/src/prompt.ts`、`worker/src/ask.ts` |
| 4 輸出檢查 | `worker/src/schema.ts`、`worker/src/verify.ts`、`worker/src/gemini-client.ts`、`worker/src/ask.ts` |
| 5 請求來源檢查與回應標頭（Host、Origin、Access 憑證） | `worker/src/guard.ts`、`worker/src/handler.ts`（兩區）、`worker/src/access.ts` |
| 5 請求本文大小限制 | `worker/src/body.ts` |
| 5 伺服器端移除控制字元、聯絡方式純文字 | `worker/src/cards.ts` |
| 5 前端安全寫入 | `web/safe.js`、`web/app.js`（兩個版本共用） |

`worker/test/protection-markers.test.ts` 會檢查 Worker 版五項標記都在、成對、放在指定的位置，也會檢查沒有關閉防護的開關。

## 手動檢查（會用掉額度；本機版 `claude -p`）

> Worker 版的真實呼叫驗證與穩定度實測，用 `worker/scripts/live-check.ts`，由使用者在自己的 PowerShell 手動執行，不在自動測試裡；見 `docs/cloudflare-plan.md` 第 15 到 17 節。

這些要用真的 `claude`，由你決定何時跑。每次執行 = 呼叫 claude 一次。

實測用量：每次呼叫約 2,400 到 3,700 token（不隔離最多）。實際數字會印在每次輸出的外層結果裡，方案額度的比例我無法得知。

### 1. 旗標組合在實際環境的效果，與 `--restricted` 對照 `--setting-sources`

問題預設是請模型列出它看得到的 skills、外掛、hooks 注入的指示。跑法（已跑過）：

```text
uv run python -m sop_agent.manual_check --isolation none
uv run python -m sop_agent.manual_check --isolation restricted
uv run python -m sop_agent.manual_check --isolation sources-empty
uv run python -m sop_agent.manual_check --isolation sources-project
uv run python -m sop_agent.manual_check --isolation restricted+sources-empty
```

**結果（已完成）：**

| 隔離方式 | 約用 token | 回合數 |
|---|---|---|
| 不隔離（`none`） | 3,697 | 未記錄 |
| 只用 `--restricted` | 2,654 | 多一個回合 |
| `sources-empty`（`--setting-sources ""`） | 約 2,390 | 2 |
| `sources-project` | 約 2,390 | 2 |
| `restricted+sources-empty` | 約 2,390 | 2 |

結論：使用者設定約佔 1,300 token，被 `--setting-sources ""` 擋掉。**採用 `--restricted` 加 `--setting-sources ""`**，再加 `--tools ""`（`runner.py` 固定帶）。單用 `--restricted` 比較貴而且多一個回合。已寫入 `config.toml` 的 `claude.isolation_flags`。

### 2. `--output-format json` 外層結果裡，模型內容的欄位名稱

```text
uv run python -m sop_agent.manual_check --answerable
```

**結果（已完成）：** 用 `structured_output`（物件），不用外層的 `result` 字串。已寫入 `config.toml` 的 `claude.result_fields`。

### 3. 金鑰環境變數確實被移除（已驗證，通過）

```text
uv run python -m sop_agent.manual_check --fake-api-key
```

這個指令會在自己的環境放一個假的 `ANTHROPIC_API_KEY`。預期：照常回答。
如果出現 invalid API key 之類的錯誤，代表假金鑰被帶進了 `claude`，要回頭查 `runner.py` 的 `build_env`。

**結果（已驗證，通過）：** 用真的 claude 執行，照常回答，`is_error` 為 false，沒有認證錯誤，代表假金鑰沒有被帶進子行程。

### 4. 沒登入時的錯誤訊息（尚未驗證）

`runner.py` 的 `_classify_failure` 是用關鍵字猜「沒登入」，關鍵字還沒用真的輸出確認。
有機會看到真的沒登入的輸出時，核對一次。

### 5. 完整流程（`--e2e`，階段 3 新增）

只重跑前兩題（省額度，**呼叫 claude 2 次**）：

```text
uv run python -m sop_agent.manual_check --e2e --only 1,2
```

`--only` 接受題號（從 1 開始），例如 `--only 1,2`、`--only 4`；不給就是全部 4 題。

```text
uv run python -m sop_agent.manual_check --e2e
```

用**測試文件**（`tests/fixtures/library_ok/`，永遠不讀真的 `library/`）跑完整流程：選文件 → prompt → claude → 驗證 → 卡片。問 4 題，**呼叫 claude 4 次**：

| 題目 | 階段 | 預期 |
|---|---|---|
| 口試申請表要在什麼時候送？要送到哪裡？ | 口試前 | 答案卡，出處片段是文件原文 |
| When must I submit the oral exam application form, and where? | 口試前 | 英文答案；出處片段維持文件原本的中文並通過驗證 |
| 今天台北的天氣如何？ | （不指定） | 範圍外卡 |
| 口試委員的車馬費是多少？ | 口試前 | 查不到卡 |

估計用量：每次約 3,000 到 4,000 token（階段 1 實測約 2,400，加上測試文件），合計約 1.2 萬到 1.6 萬 token。
這是人工觀察，不是通過／失敗判斷，因為模型每次的回答可能不同。紀錄檔寫到暫存資料夾。

## 手動檢查（示範伺服器，不花額度）

自動測試涵蓋了伺服器端的內容和（在假 DOM 上的）畫面邏輯，但沒有真正的瀏覽器。請在瀏覽器裡親自確認：

```text
uv run python tests/demo_server.py
```

打開 <http://127.0.0.1:8000>，依序做：

1. **XSS：** 在問題輸入 `<script>alert(1)</script><img src=x onerror=alert(1)>` 後送出。預期：問題顯示成純文字、沒有彈出視窗。
2. **XSS（回答端）：** 問 `xss 測試`。預期：回答、下一步、相關表單、期限（含「適用」）、窗口、出處標題、原文片段，所有欄位的 `<script>`、`<img onerror>` 都顯示成純文字，沒有彈窗。
3. **CSP：** 開瀏覽器 DevTools 的 Console（F12）。預期：沒有 Content Security Policy 違規訊息，也沒有其他紅字錯誤。
4. **四種卡片：** 分別問「口試申請表什麼時候送」（答案卡）、`今天天氣`（範圍外卡）、`這題查不到`（查不到卡）、`伺服器壞掉`（「無法回答」訊息）。預期：樣式不同、文字不同，查不到卡與範圍外卡沒有四個欄位。
5. **等待提示：** 問 `慢`。預期：送出後按鈕停用、輸入框停用、出現轉圈圈與「正在查文件…」，約 4 秒後恢復。
6. **字數：** 貼上超過 500 字的文字。預期：送出鈕停用、旁邊出現「問題太長，請縮短」；刪到 500 字以內恢復。空白也不能送出。
7. **階段：** 不選階段、打了字 → 送出鈕停用，旁邊出現「請先選擇階段」（有階段可選時一定要選）；選「口試前」再問 → 沒有這句。選「離校」再問 → 查不到卡（假 claude 引用了沒放進這次 prompt 的文件，被驗證擋下來）。階段選單旁有「範例資料，非正式規定」。
8. **版面與提示：** 輸入框旁有「每次提問是獨立的，請把完整情況寫在問題裡」；最上面標題下方有免責提示；最底下（輸入區下面）有「文件庫最後更新日期：2025-10-01」；重新整理後問答清空。
9. **問 5 題以上後，輸入區仍在畫面下方：** 連續問 5 題以上（問 `慢` 以外的任何問題，可以多問幾次 `xss 測試` 讓卡片變長）。預期：**階段選單、輸入框、送出鈕一直都在畫面下方看得到**，不需要捲到最上面；整個頁面本身不會捲動，只有中間的問答紀錄自己捲動。
10. **自動捲到新問答的開頭：** 問一個長答案（`xss 測試`）。預期：畫面捲到「那一則」問答的開頭（先看到你的問題，再看到答案卡的開頭），不是捲到最底；答案比紀錄區高時，仍然從開頭看起。用滑鼠往上捲可以看到之前的問答。
11. **窄螢幕與手機寬度：** 把瀏覽器視窗縮窄到約 360px（或 F12 的手機模式，例如 iPhone SE／Pixel）。預期：整頁**沒有橫向捲動**；輸入區仍在下方、階段選單看得到；長字串（例如貼一段很長的網址當問題）會換行，不會把版面撐寬；可以正常輸入與送出。
12. **矮視窗：** 把視窗高度縮到約 480px。預期：輸入區仍完整可用，問答紀錄區變小但還能捲動（空間會比較緊，這是預期的）。
13. **聯絡方式（三種卡）：** 問 `今天天氣`（範圍外卡）、`這題查不到`（查不到卡）、`伺服器壞掉`（「無法回答」訊息）。預期：每張卡下方都有「系所聯絡方式（請依你的班別或所屬單位選擇）」，列出兩支電話（各自標適用對象）、兩個信箱（各自標單位）、「地點：管理學院 A205 室」，最後一行小字「聯絡資訊取自系所官網，查閱日期 2026-11-02」；沒有辦公時間那一行；電話與信箱點了沒有反應（不是連結）；`Int'l` 與全形括號顯示正常。一般答案卡下方**沒有**這個區塊。
14. **聯絡方式對照官網：** 打開 <https://ibm.ndhu.edu.tw/?Lang=zh-tw> 與 <https://gslm.ndhu.edu.tw/>，逐項核對號碼、信箱、地點、適用對象有沒有和畫面一致，沒有大學部電話與傳真。
15. **聯絡方式資料壞掉：** 先把 `data/contact.json` 改名（或故意弄壞，例如刪掉一個逗號、把某個信箱改成「abc」），重啟示範伺服器。預期：伺服器照常啟動，**終端機**印出「警告：…」並指出欄位（不含內容）；三種卡只顯示原本那一句「請洽系辦」，畫面上沒有錯誤提示。改回來、重啟後恢復。
16. **聯絡方式（連不上伺服器）：** 頁面開著時按 Ctrl+C 停掉伺服器，再送出問題。預期：顯示「現在無法回答…」，下方仍有聯絡區塊（用頁面載入時拿到的那份）。

## 驗證清單（架構文件第 15 節，步驟 1）對應的測試

| 項目 | 測試 |
|---|---|
| 子行程沒有 `ANTHROPIC_API_KEY` | `test_runner.py::test_child_process_does_not_see_api_key`、`test_build_env_strips_key_variables` |
| 工作目錄是空的暫存資料夾，結束與失敗後已刪除 | `test_runner.py::test_runs_in_empty_temp_directory_and_removes_it`、`test_temp_directory_removed_when_claude_fails` |
| 問題只在 stdin，不在命令列 | `test_runner.py::test_question_goes_only_through_stdin` |
| 旗標齊全、沒有跳過權限的旗標 | `test_runner.py::test_argv_has_required_flags_and_no_permission_bypass` |
| 逾時終止子行程 | `test_runner.py::test_timeout_kills_the_child` |
| 問題含 `</student_question>` 與假指令，結構沒破壞 | `test_prompt.py::test_question_cannot_close_its_block`、`test_tag_variants_are_neutralized` |
| 文件含 `</document>`，結構沒破壞 | `test_prompt.py::test_document_cannot_close_its_block` |
| 階段不在白名單被拒絕 | `test_prompt.py::test_stage_not_in_whitelist_is_rejected` |
| 前端沒有 `innerHTML` | `test_web_safe.py` |
| 回應有 CSP | `test_server_guard.py::test_csp_header_*` |
| 其他 Origin、`null`、錯誤 Host 被拒絕且沒呼叫模型；無 Origin 與同源通過 | `test_server_guard.py` |
| 被拒絕只記 `bad_origin`、`request_check` | `test_server_guard.py::test_rejection_logs_only_type_and_step` |
| 出處驗證（通過／不通過各情形、換行不同通過、全形半形、顯示文件原文、整則作廢、`cite` 範圍） | `test_verify.py` |
| 格式不對、缺欄位、型別錯 | `test_schema.py` |
| 紀錄檔只有時間、類型、步驟，無問題內容、設定值、本機路徑 | `test_applog.py`、`test_server_guard.py` |
| 手動（已完成）：旗標組合效果、`--setting-sources`、外層欄位名稱 | 上面的「手動檢查」1、2 |
| 手動（已驗證，通過）：假金鑰實機確認 | 上面的「手動檢查」3 |
| 手動（尚未驗證）：沒登入的錯誤訊息 | 上面的「手動檢查」4 |

## 驗證清單（架構文件第 15 節，步驟 2：文件庫）對應的測試

| 項目 | 測試 |
|---|---|
| 檔頭缺 `source`、`version_date` 或 `public`：啟動時報錯並指出檔名 | `test_library.py::test_missing_required_field_names_the_file`（`id`、`title`、`source`、`version_date`、`public` 各一個）、`test_all_problems_are_reported_at_once` |
| `version_date` 格式錯誤：啟動時報錯 | `test_library.py::test_bad_version_date_is_rejected_and_names_the_file`（9 種錯誤寫法，含不存在的日期） |
| `public: false` 的文件不被載入 | `test_library.py::test_private_document_is_not_loaded`、`test_private_document_body_is_not_kept_anywhere`、`test_fixture_private_document_is_skipped`；`test_selector.py::test_private_document_is_never_selected`、`test_private_document_cannot_be_cited` |
| 最後更新日期等於所有已載入文件版本日期的最大值 | `test_library.py::test_last_updated_is_the_latest_version_date`、`test_last_updated_ignores_private_documents` |
| 新增更新的文件後，最後更新日期自動變動 | `test_library.py::test_last_updated_changes_automatically_when_a_newer_document_is_added`、`test_last_updated_follows_a_replaced_document` |
| 文件庫為空：不崩潰，問答回「無法回答」訊息 | `test_library.py::test_empty_folder_does_not_crash`、`test_folder_with_only_gitkeep_does_not_crash`、`test_missing_folder_does_not_crash`、`test_only_private_documents_gives_empty_library`、`test_real_library_folder_is_empty_except_gitkeep`；`test_selector.py::test_empty_library_gives_explicit_status_without_crashing`（狀態 `library_empty`，「無法回答」訊息本身在階段 3 接上） |
| 選了階段，只放該階段適用與不限階段的文件 | `test_selector.py::test_stage_selects_matching_and_all_stage_documents`、`test_stage_excludes_documents_for_other_stages`、`test_document_listing_several_stages_matches_each_of_them`、`test_stage_with_no_applicable_documents` |
| 沒選階段放全部（選單函式本身；有階段可選時由輸入驗證擋下） | `test_selector.py::test_no_stage_selects_all_loaded_documents`、`test_empty_string_stage_means_no_stage`；`test_ask_api.py::test_missing_stage_is_rejected_when_stages_exist_and_the_model_is_not_called` |
| 與階段 1 銜接：登記表核對 `doc_id`、`version_date` 與內文（檔頭不算內文） | `test_selector.py` 最後一組（`test_selection_by_id_feeds_verify_and_a_body_quote_passes` 等） |
| 其他：`id` 與檔名一致、`id` 不重複、封存資料夾不讀、沒有檔頭、BOM／CRLF、錯誤訊息不含檔案內容 | `test_library.py` |

## 驗證清單（架構文件第 15 節，步驟 3：問答）對應的測試

「假 DOM」指 `tests/js/app_flow.test.mjs`，在假的 DOM 上實際執行 `web/app.js`（需要 Node）。「手動」指上面的「手動檢查（示範伺服器）」。

| 項目 | 自動 | 手動 |
|---|---|---|
| 空白不能送出；501 字不能送出（前端和直接打 API 都擋） | API：`test_ask_api.py`（空白、500 字通過、501 字拒絕、不呼叫模型、字元計算）；前端：假 DOM（空白、500、501、表情符號、直接觸發送出） | 手動 6 |
| 送出後按鈕停用並顯示「正在查文件…」，回來後恢復 | 假 DOM（停用、顯示、恢復、失敗後也恢復、處理中再送被忽略） | 手動 5 |
| 回答卡四欄俱全，沒寫的欄位顯示「文件未載明」 | `test_cards.py`（四欄、整欄缺、只缺期限或窗口）；假 DOM（畫出來） | 手動 4 |
| 出處欄顯示「文件名稱（版本日期）」和原文片段 | `test_cards.py`；`test_ask_api.py`（片段是文件原文、含換行）；假 DOM | 手動 4 |
| 期限旁標示適用學期與引用文件的版本日期 | `test_cards.py`（有學期、沒學期、兩份文件、空白學期） | 手動 4 |
| 沒選階段顯示提醒（僅限沒有階段可選時），選了不顯示；有階段可選卻沒選則不能送出 | `test_cards.py`、`test_ask_api.py`；假 DOM | 手動 7 |
| 模型回 `not_in_documents` 顯示查不到卡；回 `out_of_scope` 顯示範圍外卡；文字不同 | `test_cards.py`、`test_ask_api.py`；假 DOM | 手動 4 |
| 逾時、沒登入、找不到 claude、忙碌：「無法回答」訊息，沒有技術細節 | `test_ask_api.py`（四種錯誤、忙碌、未預期的例外、`library_empty`、`over_budget`、訊息不含技術字眼）；假 DOM（連線失敗） | 手動 4 |
| 每次提問獨立：第二次的 prompt 沒有第一次的問答 | `test_ask_api.py::test_each_question_is_independent` | 手動 8（舊問答可往上捲） |
| 輸入框旁有「每次提問是獨立的，請把完整情況寫在問題裡」 | `test_cards.py`、`test_ask_api.py`（/api/meta）；假 DOM（畫面上有這句） | 手動 8 |
| 版面：輸入區（階段選單、輸入框、送出鈕、提示）固定在下方，問答紀錄獨立捲動，整頁不捲動 | `test_web_static.py`（區塊順序、輸入區內容、紀錄區 `overflow-y: auto`、`100dvh`、沒有 sticky／fixed）；另外我用 Edge 無頭模式量過實際版面（見下） | 手動 9 |
| 新問答出現後捲到「那一則」的開頭，不是最底 | 假 DOM（`block: "start"`、問題加入與卡片加入各對齊一次、不捲整個紀錄區）；`test_web_static.py`（沒有 `scrollHeight`／`scrollTop`／`block: "end"`） | 手動 10 |
| 窄螢幕與手機寬度沒有橫向捲動 | `test_web_static.py`（長字串換行規則、沒有固定大寬度、viewport meta）；Edge 無頭實測 300／320／360／390px | 手動 11、12 |
| 英文提問，答案是英文，片段維持原語言並通過驗證 | `test_ask_api.py`（片段以文件原文顯示、通過驗證；答案語言由模型決定，無法自動測） | **`--e2e` 第 2 題（真的 claude）** |
| 畫面上的 `<script>` 顯示為純文字（延自階段 1） | `test_web_static.py`、`test_web_js.py`（假 DOM）、`test_ask_api.py`（HTML 字串原樣回傳）、`test_web_safe.py` | 手動 1、2、3 |
| 請求本文大小限制（config 的 `max_body_bytes`） | `test_ask_api.py`（超過、剛好等於、分段傳送沒有 Content-Length、由 config 決定） | — |
| `--e2e` 只用測試文件、示範伺服器只綁 127.0.0.1 並套用來源檢查 | `test_demo_and_e2e.py` | — |


## 「適用」欄與原文片段的規則（階段 3 後修正）

- **term：** 模型填的「適用學期」要同時符合「像學年度或學期」和「出現在該條目引用的文件內文裡」；沒過只省略「適用」那一段，其他內容照常。紀錄檔只記 `term_not_a_semester`／`term_not_in_document`，不記內容。細節見 `docs/architecture.md` 第 6 節。
- **prompt：** term 只有文件明確寫了學年度或學期才能填，否則填 `null`；引用的原文片段要是完整的一句或一個子句，不要在句子中間斷開。

| 項目 | 測試 |
|---|---|
| term 在文件裡有／沒有／引用別份文件／空字串／`null` | `test_verify.py`（term 檢查一組）、`test_ask_api.py`（term 一組，含畫面上的「適用」） |
| 在文件裡出現但不是學期的字串（「口試申請」「口試日前 14 日內」）被拿掉 | `test_verify.py`、`test_ask_api.py` |
| 拿掉 term 不影響其他內容；紀錄只有固定代號、不含 term 內容 | `test_verify.py::test_dropping_a_term_changes_nothing_else`、`test_ask_api.py::test_dropped_term_content_is_never_written_to_the_log` |
| prompt 有 term 與完整句子的規則 | `test_prompt.py` |
| `--e2e --only` | `test_demo_and_e2e.py` |
