# Cloudflare Worker 版計畫

> 狀態：進行中（階段 1 完成，等待驗證）。本文件記錄已經定案的決定，供之後查閱。
> 完整的 `requirements.md`、`architecture.md` 更新留到階段 6；在那之前以本文件為準。
> 本文件不含任何金鑰或有值的設定。

## 1. 方向

- 老師要求：網頁必須有後台，使用者提問先經過後台，後台使用 API 金鑰，並用 Cloudflare Workers 建立。
- 老師建議後台改用 Google Gemini API，取代原本的 Anthropic 計畫。
- 網頁目前不公開，只有我們看得到。若日後要公開，會再請老師檢查。文件庫只放可公開的文件。
- 部署版只允許 Cloudflare Access 名單內的信箱，名單只存在 Access 後台，不寫進 repo。老師的信箱之後另外提供。
- 已驗證的本機版（FastAPI 加 `claude -p`）保留在 `main`，並以 tag `local-version-v1`（commit 4d38b7e）標記。
- Worker 版在 branch `cloudflare-backend`，放在 `worker/`，與本機版共用 `web/`、`library/`、`data/`。
- 前端與 API 合約（`/api/meta`、`/api/ask`、卡片 JSON）不變，所以前端幾乎不用改。

## 2. 供應商與請求

- 供應商：Google Gemini API，使用免費額度。**不啟用付費帳單**，不連結帳單帳戶。
- 介面：Interactions API（`POST /v1beta/interactions`，header `Api-Revision: 2026-05-20`）。
  官方總覽頁說它是 GA 且是新專案的建議，參考頁卻標為 Beta，兩處不一致，這點記為風險。
- 用 `fetch` 呼叫 REST，**不使用** `@google/genai`（官方文件沒有說明它能否在 Workers 上使用）。
- **隔離規則：** Interactions 專屬的請求組裝與回應解析，只能放在 `worker/src/gemini-client.ts` 一個檔案。
  其餘程式只依賴 `worker/src/model.ts` 的與供應商無關的結果型別，日後想改回 `generateContent` 時只換這一個檔案。
  `worker/test/isolation.test.ts` 會掃描 `worker/src/`（`gemini-client.ts` 除外），找不到 `generation_config`、
  `thinking_level`、`response_format` 這類不易撞名的欄位名稱。
- 請求內容：

  | 要做的事 | 欄位 |
  |---|---|
  | 規則文字 | `system_instruction`（字串） |
  | 文件區塊與問題 | `input`（字串，區塊結束標記先中和） |
  | 結構化輸出 | `response_format`，`mime_type` 為 `application/json`，schema 由 zod 產生 |
  | 輸出上限 | `generation_config.max_output_tokens`：4096（思考也算在內） |
  | 思考 | `generation_config.thinking_level`：`low` |
  | 不保存互動 | `store`：`false`（預設為保存，免費層保留 1 天） |

- **明確不送：** `tools`（搜尋接地、程式執行、網址內容、函式呼叫、地圖、檔案搜尋一律不開）、`tool_choice`、`agent`、
  `environment`、`env`、`previous_interaction_id`、`background`、`stream`、`safety_settings`（用預設）、
  `temperature`／`top_p`／`top_k`（3.6 以上忽略並回棄用警告）。
- 逾時 60 秒，不自動重試。

## 3. 模型

- 預設：`gemini-3.6-flash`（官方標為穩定、免費層可用）。備選：`gemini-3.5-flash-lite`。階段 5 實測後再調整。
- 避開：`gemini-2.5-*`（2026-12-01 起被轉向）。`gemini-3.8-flash` 是最新，但頁面沒有標穩定或預覽。
- 單次輸入上限約 100 萬 token、輸出上限 65,536 token（官方模型頁）。
- 實測重點：結構化輸出只保證語法，不保證 `quote` 真的逐字照抄；出處驗證很嚴，所以不穩會直接變成更多「查不到卡」。
  階段 5 用 4 題 e2e 加 6 題偏重引用的題目，每題重複 5 次，比較 schema 通過率、出處驗證通過率、`incomplete` 比例。

## 4. 次數限制

- 我們自己的限制必須低於免費層上限。免費層的 RPM／TPM／RPD **官方文件沒有公開**，只能在 AI Studio 的
  「View your active rate limits」看；搜尋到的第三方數字互相矛盾，不採用。
- **暫定：** 每位使用者每分鐘 3 次，全站每分鐘 8 次（Workers 的 Rate Limiting binding；各資料中心各自計算，是近似值）。
- 等使用者提供 AI Studio 的數字後調整：全站每分鐘次數不超過免費 RPM 的一半，且全站每分鐘次數乘上每次請求的
  token 數不超過免費 TPM（我們每次送出整份文件，TPM 可能比 RPM 更早碰到上限）。
- 不做每日計數、不做額度用完時自動換模型。每日額度（RPD）在太平洋時間午夜重置；用完時 Google 回 429，
  畫面顯示「無法回答」，只在畫面與紀錄觀察。
- 我們的限制被觸發時，卡片文字為「提問太頻繁，請等約一分鐘再試」，下方附聯絡方式（沿用 `unavailable` 卡片類型，API 合約不變）。

## 5. 錯誤與卡片對應

| Google 回應 | 學生看到 | 紀錄代號 |
|---|---|---|
| 400 `safety`／`jailbreak`／`prohibited_content`／`blocklist` | 範圍外卡 | `safety_blocked` |
| 400 `invalid_request`／`parameter_unknown`／`failed_precondition`、404 | 無法回答 | `api_error` |
| 403 `permission_denied`（含金鑰不合法） | 無法回答 | `api_auth` |
| 429 `rate_limit_exceeded`／`too_many_requests` | 無法回答 | `api_rate_limited` |
| 429 `quota_exceeded`（每日） | 無法回答 | `api_quota_exceeded` |
| 500、503、504、逾時 | 無法回答 | `api_error`／`timeout` |
| 200 但 `status` 為 `incomplete`（用完輸出上限） | 查不到卡 | `max_tokens` |
| 200 但 `status` 為 `failed` 或其他非完成狀態 | 無法回答 | `api_error` |
| 200 完成，但沒有文字、不是合法 JSON、zod 驗證失敗 | 查不到卡 | `bad_format` |
| 回應裡有非預期的步驟（例如函式呼叫） | 查不到卡 | `bad_format` |
| 出處驗證沒過 | 查不到卡 | `verify_failed` |
| 我們自己的每分鐘限制 | 無法回答（文字不同） | `rate_limited` |

- 階段 1 已完成「回應 → 與供應商無關的結果」那一層（`parseInteractionResponse`）；HTTP 錯誤的對應是階段 4。
- 紀錄只有時間、錯誤代號、失敗步驟，代號是固定列舉（`worker/src/applog.ts`），不記問題、階段、回答、設定值、例外訊息。
  代號：`timeout`、`bad_format`、`verify_failed`、`library_empty`、`bad_origin`、`over_budget`、`internal_error`、
  `term_not_in_document`、`term_not_a_semester`、`api_auth`、`api_rate_limited`、`api_quota_exceeded`、`api_error`、
  `safety_blocked`、`max_tokens`、`rate_limited`、`access_denied`、`config_missing`。
  步驟：`select_docs`、`call_model`、`parse`、`verify`、`request_check`、`access_check`、`rate_limit`。

## 6. 金鑰規則

- 變數名稱 `GEMINI_API_KEY`。只放兩處：本機的 `worker/.dev.vars`（被 git 忽略）和 Cloudflare Worker 的 secret。
- 兩處都由使用者自己填。Claude 不讀取、不印出、不建立有值的檔案，也不要求使用者把金鑰貼進對話。
- `worker/.dev.vars.example` 只寫變數名稱，不寫值。
- 金鑰不得出現在 repo、前端、API 回應或紀錄中。測試只用假值；假的 Google 金鑰形狀在執行時才拼接，字面值不進 repo。
- 使用專用的 Google 專案與專用金鑰，限制為 Gemini API only，不連結帳單。
- `.claude/settings.json` deny 讀取與編輯 `.dev.vars*`、`.env*`，不要繞過。
- `worker/test/no-secrets.test.ts` 掃描 repo 裡的文字檔：Google 金鑰形狀、有值的金鑰設定、寫死的 `x-goog-api-key` 值。
  （官方頁沒有寫金鑰格式，`AIza` 開頭只是慣例，所以樣式放寬。）

## 7. 隱私

- 免費額度的內容可能被 Google 用於改進產品，並可能由人工審閱（Google 說明會先去除與帳號、金鑰、專案的關聯）。
  官方明寫不要在免費服務送出敏感、機密或個人資料。使用者須年滿 18 歲。
- 對歐洲經濟區、瑞士、英國的使用者提供服務時，Google 規定只能用付費服務；我們是不公開的內部測試版，不受影響。
- **輸入框旁的固定提示**（`PRIVACY_HINT`，由 `/api/meta` 提供）：

  > 請勿輸入姓名、學號、電話等個人資料。問題會送到 Google Gemini（免費額度）處理，可能被用於改進產品或由人工審閱。

- **資料處理說明**（階段 6 寫進 requirements、architecture、README）：

  > 本服務為不公開的內部測試版。學生輸入的問題會經由 Cloudflare 轉送到 Google Gemini API，使用 Google 的免費額度。
  > 依 Google 的條款，免費額度的輸入與輸出可能被 Google 用於改進產品，並可能被人工審閱（Google 說明會先去除與帳號、
  > 金鑰、專案的關聯）；Google 要求不要在免費服務送出敏感、機密或個人資料。我們送出請求時設定不保留互動紀錄
  > （`store=false`）；Cloudflare 另有請求層級的紀錄，無法完全關閉；我們自己的紀錄只記時間、錯誤代號與失敗步驟，
  > 不記問題內容。使用者須年滿 18 歲；若日後要提供給歐洲經濟區、瑞士或英國的使用者，Google 規定須改用付費服務。

## 8. 平台限制

- Cloudflare 免費方案：每個請求的 CPU 時間 10 ms（付費方案預設 30 秒）。出處驗證要靠「只處理被引用的文件」與
  isolate 內記憶快取。階段 3 實測；若超過上限或打包大小超過限制，**只回報數字，不自行建議升級付費**。
- 打包大小：官方寫未壓縮 64 MiB，沒有壓縮後的上限。
- `wrangler dev` 預設在 `localhost:8787`。相容日期 2026-08-04 以後不需要 `nodejs_compat` 旗標。

## 9. 階段分法

每個階段做完就停下來，等使用者驗證才進下一階段。全程不 commit，由使用者決定。

| 階段 | 內容 | 狀態 |
|---|---|---|
| 0 準備 | tag、branch、`.gitignore`、金鑰與 deny 規則、`CLAUDE.md` | 完成 |
| 1 骨架與純邏輯 | `worker/` 骨架；移植標準化與驗證、prompt、schema、cards、contact、stages、selector、紀錄；Gemini 回應的 zod 與假樣本；與 pytest 共用的測試向量；本文件 | 完成（已 commit：84ef2e8） |
| 2 文件庫打包 | 建置腳本、`generated/`、manifest；只打包可公開文件的檢查 | 完成（已 commit：8a2620e） |
| 3 Worker 服務層（假模型） | fetch 處理、靜態檔、防護 1 到 5、次數限制、`AskService`、示範入口 | 完成，待驗證 |
| 4 Gemini 串接（不消耗額度） | 請求組裝、HTTP 錯誤對應、哨兵金鑰測試 | 未開始 |
| 5 消耗免費額度的手動驗證 | 先 `countTokens` 量實際 token，再做穩定度實測；前置條件：使用者提供 AI Studio 的 RPM／TPM／RPD 並填好 `.dev.vars` | 未開始 |
| 6 文件更新 | requirements、architecture、README、CLAUDE.md、資料處理聲明 | 未開始 |
| 7 部署（等使用者說可以） | Access 設定、部署前清單、部署後檢查 | 未開始 |

階段 5 每一步開始前先問使用者。階段 5 的步驟順序：先對真文件庫做 `countTokens`（量實際 token），再做穩定度實測；
各步驟消耗的免費額度（請求次數與 token 量）在階段 5 開始前列給使用者確認。

## 10. 尚未確認（不要當成已知）

- 免費層的 RPM／TPM／RPD 數字（使用者提供）。
- Interactions API 的實際回應格式：階段 1 的假樣本依官方範例手寫，**待第一次真實呼叫的樣本取代**。
- 結構化輸出與 `thinking_level` 是否能並用、schema 是否被接受（文件沒有明講，階段 5 實測）。
- Interactions API 在文件中同時被標為 GA 與 Beta。
- `countTokens` 是否免費、是否計入每日次數（文件沒寫）。
- 免費層用完後是否一律擋住且不扣款（文件沒有直接寫；不連結帳單帳戶即不會有費用來源）。
- 免費方案的 10 ms CPU 是否足夠（階段 3 實測）。

## 11. 階段 1 的實作決定（供驗證時對照）

- 資料結構的欄位維持 Python 版的 snake_case（`doc_id`、`version_date`、`shown_quotes`…），好與測試向量逐欄對照。
- 字串行為刻意對齊 Python（`worker/src/pystr.ts`）：空白判斷、`strip`、長度都以 Unicode code point 計算，
  `\b` 改用 Unicode 的 lookaround，避免兩個版本的出處驗證結果不同。
- 聯絡方式、階段選單的解析函式只處理「檔案文字」；讀檔是階段 2 建置腳本的工作。
- 新增 `rateLimitedCard`（文字不同的 `unavailable` 卡）與 `PRIVACY_HINT`，其餘文字與本機版逐字相同（由共用向量核對）。
- 紀錄代號移除本機版專屬的 `not_logged_in`、`claude_not_found`、`nonzero_exit`、`busy`，步驟 `run_claude` 改名為 `call_model`。

## 12. 階段 2 的實作決定（文件庫打包）

- **入口：** `npm run build:library`（`worker/scripts/build-library.ts`）是 `library/` 進入 Worker 打包的唯一入口。
  純邏輯在 `worker/scripts/library.ts`（沒有檔案系統呼叫），所以可以直接用共用向量檢查。
- **輸入：** `library/`、`data/stages.json`、`data/contact.json`。**輸出：** `worker/src/generated/`（被 git 忽略）：
  `library.ts`、`data.ts`、`manifest.json`。`manifest.json` 不會被打包進 Worker；產出沒有時間戳，建兩次逐位元組相同。
- **規則與本機版一致：** `public: false` 不進包；`raw_docs/` 不在輸入裡；`library_archive/` 在讀檔前就跳過；
  檔頭有任何問題就一次報完並讓建置失敗（同時清掉舊產出，避免殘留過期的包）；`contact.json` 無效只警告並省略聯絡資料；
  `stages.json` 格式錯則建置失敗；空文件庫不是錯誤（Worker 之後會回 `library_empty`）。
- **比本機版更嚴：** 文件庫裡的符號連結一律拒絕；文件庫路徑落在 `raw_docs` 或 `library_archive` 之下時拒絕；
  建置結束前自我檢查，不公開文件的 id、標題、內文開頭不得出現在任何產出裡。
- **副檔名：** 只載入小寫 `.md`。`.MD`、`.Md` 之類不會被載入，但建置時會印警告並列出檔名（警告不使建置失敗）；
  封存資料夾裡的不警告。
- **manifest：** 每份文件的 id、版本日期、階段、路徑、字數（code point，與 `max_prompt_chars` 同一種算法）與 UTF-8 位元組數，
  另有總字數、最後更新日期、略過的不公開份數（只記份數，不記檔名）、階段選單與聯絡資料是否收錄。階段 5 用它對照 `countTokens`。
- **與本機版的對照：** `tests/vectors/library.json`（73 個案例）由本機版 `load_library` 的實際輸出產生，
  pytest 與 Vitest 讀同一份；涵蓋檔頭規則、BOM、CRLF、封存、重複 id、排序、字數。
- **打包後檢查：** `worker/test/bundle-dry-run.test.ts` 對含 `raw_docs/` 假文件的專案跑 `wrangler deploy --dry-run --outdir`，
  確認打包輸出找不到秘密字（同時比對原文與 `\uXXXX` 跳脫寫法）。這個測試不登入 Cloudflare、不建立憑證；
  如果 dry-run 需要登入，測試會跳過並標成「待使用者決定」。
- **開發相依：** `yaml`（解析檔頭）、`tsx`（執行腳本）、`wrangler`（打包檢查），版本固定、lockfile 進 git，只選發布超過兩週的版本。
  `npm audit`：0 個弱點。

## 13. 階段 3 的實作決定（Worker 服務層，假模型只在測試與示範）

- **檢查順序（所有路徑，靜態檔也一樣）：** Host → Origin → Access 設定 → Access JWT → 路由。`/api/ask` 另有：次數限制 → 本文大小 → JSON → 輸入驗證 → 問答。
  每個回應（含 403、404、靜態檔）都加安全標頭；字串與本機版逐字相同（共用向量 `security_headers.json`）。
  `assets.run_worker_first: true`，標頭一律在 Worker 程式裡加（官方說 `_headers` 檔不套用在 Worker 產生的回應）。
- **Access：** 官方說 Worker 帶靜態檔時不傳 `ctx.access`，所以自己驗證 `Cf-Access-Jwt-Assertion`（jose 6.2.13）：只接受 RS256；
  `iss` 等於團隊網域；`aud` 含有我們的 `ACCESS_AUD`（`aud` 是陣列時任何一項相符即可）；`exp`、`iss`、`aud` 必須存在；`clockTolerance` 為 0 秒。
  公鑰自己抓並快取（10 分鐘；沒見過的 kid 才重抓，30 秒內最多一次），只存在每個 isolate 的記憶體。
  設定缺漏（沒有團隊網域或 `ACCESS_AUD`、網域格式不對）一律 403，記 `config_missing`；token 有問題 403 `access_denied`；公鑰抓不到 503 `access_unavailable`。
- **本機免 Access（`ACCESS_LOCAL_BYPASS`）：** 變數值等於約定字串、`ALLOWED_HOSTS` 每一項都是 localhost 或 127.0.0.1、請求網址的主機也是本機，三者同時成立才生效；
  清單混入其他主機就不生效並記 `config_missing`。只有 `dev` 與 `dev:demo` 兩個指令會帶它（用 `--var`，連同只含 localhost 的 `ALLOWED_HOSTS`、`--ip 127.0.0.1`、`--port 8787`）；
  `wrangler.jsonc` 與 `.dev.vars.example` 不得含它的值（有測試）。
- **次數限制：** Workers Rate Limiting binding，每位使用者每分鐘 3 次、全站每分鐘 8 次（近似值：以資料中心為單位各自計算、背景同步）。
  使用者 key 是信箱的 SHA-256；被限制時回 200 加 `unavailable` 卡（文字「提問太頻繁，請等約一分鐘再試」，附聯絡方式），記 `rate_limited`。
  binding 缺漏時寧可擋住（`config_missing`）。免費方案是否可用：官方查不到，階段 7 部署時確認；不能用時再議（傾向 Durable Object 加 Access 名單）。
- **假模型只能靠注入：** 處理函式只認 `ModelClient` 介面；`src/` 與 `wrangler.jsonc` 沒有任何 fake／mock／stub／demo 或切換模型來源的變數（有測試掃描）。
  階段 3 的正式進入點模型是 `null`，不呼叫任何 API。示範用的假模型在 `worker/demo/`，只有 `npm run dev:demo` 會用，正式打包輸出裡掃不到（有測試）。
- **紀錄：** 只有 `{time, error, step}`；從不直接呼叫 console（輸出經注入的函式）；測試確認問題、信箱、IP、Host／Origin 的值、token、文件標題、回答、引用片段、例外訊息都不會出現。
- **前端：** 個資提示（`privacy_hint`）只在伺服器提供時才顯示，本機版（沒有這個欄位）完全不顯示。
- **本機 `wrangler dev` 的已知差異：** 它的代理會把「主機等於本機代理」的 Origin 標頭改寫成內部網址（包含協定），所以本機看不到協定不符的情況，也會對無法解析的 Host 直接回純文字 500；
  這兩項由單元測試涵蓋，正式環境不經過這個代理。
- **`/index.html`：** 靜態檔 binding 會回 307 導向 `/`（本機版是直接回 200）。
