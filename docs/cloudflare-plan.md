# Cloudflare Worker 版計畫

> 狀態：進行中（階段 4 已 commit；階段 5 的腳本與離線測試完成，等待你執行第 1 步）。本文件記錄已經定案的決定，供之後查閱。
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

- 預設：`gemini-3.5-flash-lite`（官方標為穩定；免費層每分鐘 15 次、每天 300 次（2026-12-28 AI Studio 截圖，先前記 500）、每分鐘 250K token）。備選：`gemini-3.6-flash`。階段 5 實測後再調整。
- **為什麼不用 `gemini-3.6-flash` 當預設：** 它的免費層每分鐘 5 次、**每天只有 20 次**（AI Studio 顯示），不適合當預設；只用在少量對照與 4 題 e2e。
- **`thinking_level`：** 官方 thinking 頁（https://ai.google.dev/gemini-api/docs/thinking，現導向 https://aistudio.google.com/docs/thinking）列出 `gemini-3.5-flash-lite` 與 `gemini-3.6-flash`
  都接受 `minimal`、`low`、`medium`、`high`（`xhigh` 只有 `gemini-4-hydrogen`）。預設值：3.6 Flash 為 `medium`，3.5 Flash-Lite 為 `minimal`。官方沒有「完全關閉」的值，最接近的是 `minimal`。
  所以送 `low` 是被文件接受的；但對 3.5 Flash-Lite 來說 `low` 比它的預設更高（較多思考 token）。是否改成 `minimal`，階段 5 實測後由使用者決定。
  （官方模型頁只標示 3.5 Flash-Lite 支援 thinking 與結構化輸出，沒有列出等級；等級的依據是 thinking 頁。真實呼叫是否接受，階段 5 確認。）
- 避開：`gemini-2.5-*`（2026-12-01 起被轉向）。`gemini-3.8-flash` 是最新，但頁面沒有標穩定或預覽。
- 單次輸入上限約 100 萬 token、輸出上限 65,536 token（官方模型頁）。
- 實測重點：結構化輸出只保證語法，不保證 `quote` 真的逐字照抄；出處驗證很嚴，所以不穩會直接變成更多「查不到卡」。
  階段 5 用 4 題 e2e 加 6 題偏重引用的題目，每題重複 5 次，比較 schema 通過率、出處驗證通過率、`incomplete` 比例。

## 4. 次數限制

- 我們自己的限制必須低於免費層上限。官方文件沒有公開免費層的數字，只能在 AI Studio 的「View your active rate limits」看。
- **免費層（使用者從 AI Studio 取得，已更正）：** `gemini-3.5-flash-lite` 每分鐘 15 次、每天 300 次、每分鐘 250K token（**每天由 500 更正為 300：使用者 2026-12-28 的 AI Studio 截圖**；官方文件沒有公開）；`gemini-3.6-flash` 每分鐘 5 次、每天 20 次、每分鐘 250K token。
- **現行設定（針對預設模型 gemini-3.5-flash-lite）：** 每位使用者每分鐘 6 次，全站每分鐘 8 次（Workers 的 Rate Limiting binding；各資料中心各自計算，是近似值）。2026-12-28 起每位使用者由 3 次調高為 6 次（全站不變）；之前是 3 次。
  數字放在 `worker/wrangler.jsonc` 的 `ratelimits`（`USER_LIMITER` 6 次／60 秒、`GLOBAL_LIMITER` 8 次／60 秒）；測試確認全站次數低於免費 RPM（8 < 15）。
  （階段 4 中途曾短暫改成 2 與 4，那是依據錯誤的額度數字；已改回 3 與 8。）
- **若改用 `gemini-3.6-flash`（每分鐘 5 次、每天 20 次）：** 全站每分鐘次數要降到 4 以下（例如每位使用者 2 次、全站 4 次），而且每天 20 次很容易用完。
- **每分鐘 token 也要顧：** 我們每次送出整份文件，全站每分鐘最多 8 次，所以每次請求的輸入要小於 250K ÷ 8 = 約 31,250 token。階段 5 用 `countTokens` 量真實文件，超過就先回報，不自行調整。
- **每天 300 次（RPD）：** 全站每分鐘 8 次不能保證不超過每日 300 次；超過時 Google 回 429 `quota_exceeded`，畫面顯示「無法回答」。階段 5 的測試次數要算進這 300 次。（2026-12-28 由 500 更正為 300，來源：使用者提供的 AI Studio 截圖，使用者已確認；階段 5 當時採用的是 500。）
- 不做額度用完時自動換模型。每日額度（RPD）在太平洋時間午夜重置；用完時 Google 回 429，畫面顯示「無法回答」。
  **每日計數已在階段 6 加入**（每人每日 30 次、全站每日 120 次，2026-12-29 由 200 調降，見 17.13）；它是我們自己的煞車，不取代 Google 的額度。
- 我們的限制被觸發時，卡片文字為「提問太頻繁，請等約一分鐘再試」，下方附聯絡方式（沿用 `unavailable` 卡片類型，API 合約不變）。

## 5. 錯誤與卡片對應

| Google 的回應 | 學生看到 | 紀錄代號（步驟） |
|---|---|---|
| 400，`error.code` 是 `safety`／`jailbreak`／`prohibited_content`／`blocklist`／`content_blocked` | 範圍外卡 | `safety_blocked`（`call_model`） |
| 400，`error.code` 是 `recitation`（不算安全過濾） | 查不到卡 | `recitation_blocked`（`call_model`） |
| 400，`error.code` 是 `failed_precondition` | 無法回答 | `api_failed_precondition`（`call_model`） |
| 400，`error.code` 是 `invalid_argument`、`invalid_request`、`parameter_unknown` | 無法回答 | `api_invalid_argument`（`call_model`） |
| 400，`error.code` 不是字串（舊式格式）時改看 `error.status`：`failed_precondition`／`invalid_argument`／`not_found` | 無法回答 | `api_failed_precondition`／`api_invalid_argument`／`api_not_found`（`call_model`）；安全類與 `recitation` 不看 `status` |
| 400 其他（沒見過的代碼、沒有代碼、代碼不符合樣式、本文看不懂）、404 以外的其他 4xx（402、405、409、413、418…） | 無法回答 | `api_error`（`call_model`） |
| 404（不看本文） | 無法回答 | `api_not_found`（`call_model`） |
| 500、501、502 與其他 5xx（503、504 除外） | 無法回答 | `api_server_error`（`call_model`） |
| 503（服務暫時過載或故障；只看狀態碼，`error.code` 寫什麼都一樣） | 忙線卡：類型仍是 `unavailable`，文字「服務暫時忙線，請稍等一分鐘後再試，或直接洽系辦。」，附聯絡方式 | `api_overloaded`（`call_model`） |
| 401、403（只有 400 才看安全類代碼） | 無法回答 | `api_auth` |
| 408、504、我們自己的 60 秒逾時（含讀本文時逾時） | 無法回答 | `timeout` |
| 429，`rate_limit_exceeded`／`too_many_requests`／看不出來 | 無法回答 | `api_rate_limited` |
| 429，`quota_exceeded`（每日額度） | 無法回答 | `api_quota_exceeded` |
| 網路例外（連不上、DNS、連線被拒）、讀本文時中斷（不是逾時） | 無法回答 | `api_network`（`call_model`） |
| 3xx 轉址（不跟隨，連本文都不讀） | 無法回答 | `api_redirect`（`call_model`） |
| 回應本文超過 2 MB | 無法回答 | `api_response_too_large`（`call_model`） |
| 200 但 `status` 為 `incomplete`（用完 `max_output_tokens`） | 查不到卡 | `max_tokens`（`call_model`） |
| 200 但 `status` 為 `failed`、`cancelled` 或其他非完成狀態 | 無法回答 | `api_interaction_failed`（`call_model`）；量測工具對同樣情況印 `model_failed` |
| 200 完成，但沒有文字、本文不是 JSON、結構不對、zod 驗證失敗 | 查不到卡 | `bad_format`（`parse`） |
| 200，回應裡有非預期的步驟（例如函式呼叫） | 查不到卡 | `bad_format`（`parse`） |
| 出處驗證沒過 | 查不到卡 | `verify_failed`（`verify`） |
| 問題含有信箱、手機或學號關鍵字（送出前的個資檢查，排在輸入驗證之後、每日計次之前；不呼叫模型、不扣每日次數） | 確認卡（卡片類型 `confirm_personal_data`，固定文字、不回顯輸入、不說明是哪一種，兩個按鈕「修改問題」「仍要送出」）；使用者確認後重送（`confirm_personal_data: true`）才放行 | `personal_data_confirm_needed`、確認後 `personal_data_confirmed`（`request_check`） |
| 問題含有身分證字號或信用卡號（一律擋下，不能確認放行） | 無法回答（固定文字「你的問題看起來含有身分證字號或卡號，所以沒有送出，也無法確認後送出。請刪除這些資料後重新提問。」，不回顯輸入） | `personal_data_blocked`（`request_check`） |
| `confirm_personal_data` 不是布林值 | HTTP 400 `bad_confirm`（不呼叫模型、不扣每日次數、不記代號） | 無 |
| 每人每日或全站每日次數用完 | 無法回答（文字「今天的提問次數已用完，請明天再試，或直接洽系辦。」） | `daily_limit_user`／`daily_limit_global`（`rate_limit`） |
| 回答太長、含程式碼區塊、或含不在引用文件內的網址（內容限制） | 查不到卡 | `content_too_long`／`content_has_code`／`content_url_rejected`（`verify`） |
| 我們自己的每分鐘限制 | 無法回答（文字「提問太頻繁，請等約一分鐘再試」） | `rate_limited`（`rate_limit`） |

- 錯誤本文只用 `error.code`（`error.code` 不是字串時才看 `error.status`）在上面的清單裡挑選：轉小寫、以 `/`、`.`、`:` 切開取最後一段，必須符合 `^[a-z_]{1,40}$`，否則當作沒有代碼。代碼只拿來查固定的對照表，紀錄的代號一律是程式裡的常數；`message` 一個字都不讀，也不轉述給學生或寫進紀錄。
- `api_error` 原本涵蓋上表多種情況；2026-12-04 拆成 `api_failed_precondition`、`api_invalid_argument`、`api_not_found`、`api_server_error`、`api_network`、`api_redirect`、`api_response_too_large`、`api_interaction_failed`，現在 `api_error` 只代表「其他 4xx 與看不出代碼的 400」。學生看到的卡片（都是「現在無法回答」）與每日計次（呼叫模型前就扣）都不變。**這個拆分尚未部署**，部署前線上的紀錄仍只有 `api_error`。
- 量測工具與評測腳本遇到 `api_failed_precondition`、`api_not_found`、`api_invalid_argument` 會立刻停止（每一題都會一樣失敗）；其他拆出來的代號照常繼續。`live-e2e.ts` 的停止規則不變。
- 「無法回答」、「查不到」、「範圍外」三種卡片都附聯絡方式。
- 回應解析（`parseInteractionResponse`）在階段 1 完成；HTTP 錯誤的對應、逾時與大小上限在階段 4 完成（見第 14 節）。
- 紀錄只有時間、錯誤代號、失敗步驟，代號是固定列舉（`worker/src/applog.ts`），不記問題、階段、回答、設定值、例外訊息。
  代號：`timeout`、`bad_format`、`verify_failed`、`library_empty`、`bad_origin`、`over_budget`、`internal_error`、
  `term_not_in_document`、`term_not_a_semester`、`api_auth`、`api_rate_limited`、`api_quota_exceeded`、`api_error`、`api_failed_precondition`、`api_invalid_argument`、`api_not_found`、`api_server_error`、`api_network`、`api_redirect`、`api_response_too_large`、`api_interaction_failed`、`api_overloaded`、
  `safety_blocked`、`recitation_blocked`、`max_tokens`、`rate_limited`、`access_denied`、`access_unavailable`、`config_missing`、
  `content_too_long`、`content_has_code`、`content_url_rejected`、`daily_limit_user`、`daily_limit_global`、`personal_data_blocked`、`personal_data_confirm_needed`、`personal_data_confirmed`（個資檢查，見 17.18、17.19）、`select_invalid`、`select_fallback`（選文件，見 17.20）。
  步驟：`select_docs`、`call_model`、`parse`、`verify`、`request_check`、`access_check`、`rate_limit`、`select_call`（選文件，見 17.20）。

**部署後怎麼判讀拆開的代號（2026-12-04 整理；標「未確認」的都沒有真實樣本或官方說明佐證）**

| 代號 | 已知的意義 | 建議處置 |
|---|---|---|
| `api_failed_precondition` | Gemini API 舊版疑難排解頁的說明是「所在地區無法使用免費層，需要啟用帳單」。**Interactions API 是否相同：未確認。** Worker 從各地資料中心連出，偶發出現時可能和連出地區有關（推測，未確認） | 先看是全部請求都失敗還是偶發；到 AI Studio 確認專案狀態。不自行啟用帳單 |
| `api_invalid_argument` | 請求格式或參數被拒（欄位、schema、不支援的設定）。**金鑰無效時可能顯示為 `api_invalid_argument` 而不是 `api_auth`**：舊式 Gemini API 對無效金鑰回 400 `INVALID_ARGUMENT`；**Interactions API 是否也這樣：未確認** | 全部請求都失敗：檢查金鑰（Worker secret）、`GEMINI_MODEL`、請求欄位。偶發：可能和特定請求有關，原因未確認 |
| `api_not_found` | 404：模型名稱或端點版本不存在 | 檢查 `wrangler.jsonc` 的 `GEMINI_MODEL` 與 `gemini-client.ts` 的 `Api-Revision`。通常是全部請求都失敗，不是偶發 |
| `api_server_error` | Google 端 5xx（503、504 除外） | 暫時性的，稍後再試；Worker 不重試 |
| `api_network` | Worker 連不到 Google，或讀到一半中斷 | 暫時性的；持續出現就查 Cloudflare 端 |
| `api_interaction_failed` | 200，但互動狀態不是完成；我們不讀原因 | 原因未確認；持續出現就用本機的 `live-e2e.ts` 重現 |
| `api_redirect`、`api_response_too_large` | 正常情況不該出現 | 出現就要調查（可能是端點或中間層異常） |
| `api_error` | 其他 4xx，或 400 但看不出代碼 | 用本機的 `live-e2e.ts` 重現，看 `http` 與 `google_code` |

- 這張表依據的是專案記錄的官方錯誤頁與手寫的錯誤樣本（`worker/test/fixtures/gemini-error.PLACEHOLDER…`）；**還沒有任何真實的 400 錯誤樣本**，對照可能不完整。Interactions API 的 400 實際用字串 `error.code` 還是舊式的 `error.status`：未確認（目前兩種都讀）。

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

  > 請勿輸入姓名、學號、電話等個人資料（含地址、身分證、居留證、護照號碼）。系統只會偵測部分格式，姓名與地址偵測不到，請自行留意。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。

  （2026-12-28 擴大個資偵測時改成這個版本，尚未部署；舊版沒有括號與「系統只會偵測部分格式」那兩句。）

  （畫面上不寫「免費額度」，因為使用者看得到的文字要像產品；內部依據仍是目前使用 Gemini 免費層，見 `docs/data-handling.md` 第 7 節。）

- **資料處理說明**（完整版已獨立成 `docs/data-handling.md`：每一條官方條款的陳述都附網址與查閱日期，讀不到或沒寫清楚的標成「未確認」；以下是當初的簡短版）：

  > 本服務為不公開的內部測試版。學生輸入的問題會經由 Cloudflare 轉送到 Google Gemini API，使用 Google 的免費額度。
  > 依 Google 的條款，免費額度的輸入與輸出可能被 Google 用於改進產品，並可能被人工審閱（Google 說明會先去除與帳號、
  > 金鑰、專案的關聯）；Google 要求不要在免費服務送出敏感、機密或個人資料。我們送出請求時設定不保留互動紀錄
  > （`store=false`；它不等於退出「改進產品」與「人工審閱」）；Cloudflare 另有請求層級的紀錄（官方沒有寫客戶能不能完全關閉，未確認）；我們自己的紀錄只記時間、錯誤代號與失敗步驟，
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
| 3 Worker 服務層（假模型） | fetch 處理、靜態檔、防護 1 到 5、次數限制、`AskService`、示範入口 | 完成（已 commit：26d9462） |
| 4 Gemini 串接（不消耗額度） | 請求組裝、HTTP 錯誤對應、逾時與大小上限、哨兵金鑰測試 | 完成（已 commit：408365e） |
| 5 消耗免費額度的手動驗證 | 先 `countTokens` 量實際 token，再做穩定度實測；前置條件：使用者提供 AI Studio 的 RPM／TPM／RPD 並填好 `.dev.vars` | 完成：第 1 到 5 步的真實呼叫、兩輪穩定度實測（見第 15 到 17 節） |
| 6 文件更新 | requirements、architecture、README、CLAUDE.md、資料處理聲明、正式程式的紀錄把 HTTP 503 分成獨立的固定代號（例如 `api_overloaded`） | 進行中：a 塊（503 代號與忙線卡，be3267f）、b 塊（前端載入狀態，11372fa）已 commit；c 塊（文件，見 17.7、17.8 與 `docs/data-handling.md`）已寫完，待驗證 |
| 7 部署（等使用者說可以） | Access 設定、部署前清單、部署後檢查 | **已部署，文件庫 9 份**（2026-12-01，版本 ID a12674aa-c2ec-4b26-a9a1-3c34417fb949；2026-11-25 的第一次部署文件庫為空）。真實 Gemini 路徑已在正式環境確認；10 ms CPU 是否足夠仍未確認（7 次提問沒出現 `exceededCpu`，但看不到實際 CPU 用量）。已知限制：偶發 `verify_failed`、`api_overloaded`（7 次中各 1 次），重新送出即可 |

階段 5 每一步開始前先問使用者。階段 5 的步驟順序：先對真文件庫做 `countTokens`（量實際 token），再做穩定度實測；
各步驟消耗的免費額度（請求次數與 token 量）在階段 5 開始前列給使用者確認。

### 階段 5 的測試計畫（只是計畫，尚未實作）

- **穩定度實測：** 用 `gemini-3.5-flash-lite`，約 100 次請求，一天內跑完（當時記的每天額度是 500 次，2026-12-28 更正為 300 次；全站每分鐘 8 次，所以要自己放慢速度，建議每分鐘不超過 6 次）。
  題目沿用既有計畫：4 題 e2e 加 6 題偏重引用的題目，每題重複 5 次，再補足到約 100 次；比較 schema 通過率、出處驗證通過率、`incomplete` 比例。
- **`gemini-3.6-flash`：** 只做 4 題 e2e 與少量題目（每天只有 20 次），分散在不同天，不在同一天用完。
- 先做 `countTokens`（確認每次輸入小於約 31,250 token），再做穩定度實測；每個步驟開始前把預計請求次數與 token 量列給使用者確認。
- 實測用的是使用者自己填在 `worker/.dev.vars` 的金鑰；Claude 不讀、不印。

## 10. 尚未確認（不要當成已知）

- 免費層的 RPM／TPM／RPD 數字：**已由使用者從 AI Studio 提供**（見第 4 節）；官方文件沒有公開，所以仍可能改變。
- Interactions API 的實際回應格式：**成功回應已由階段 5 第 3 步的真實樣本核對（見第 16 節）**；錯誤本文的格式仍未取得真實樣本（見第 16 節）。
- 結構化輸出與 `thinking_level` 是否能並用、schema 是否被接受：**已確認被接受**（階段 5 第 3 步，見第 16 節）。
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
- **次數限制：** Workers Rate Limiting binding（近似值：以資料中心為單位各自計算、背景同步）。每位使用者 3 次（2026-12-28 起 6 次）、全站 8 次（見第 4 節；階段 4 中途曾短暫誤改成 2 與 4，已改回）。
  使用者 key 是信箱的 SHA-256；被限制時回 200 加 `unavailable` 卡（文字「提問太頻繁，請等約一分鐘再試」，附聯絡方式），記 `rate_limited`。
  binding 缺漏時寧可擋住（`config_missing`）。免費方案是否可用：官方查不到，階段 7 部署時確認；不能用時再議（傾向 Durable Object 加 Access 名單）。
- **假模型只能靠注入：** 處理函式只認 `ModelClient` 介面；`src/` 與 `wrangler.jsonc` 沒有任何 fake／mock／stub／demo 或切換模型來源的變數（有測試掃描）。
  階段 3 的正式進入點模型是 `null`（階段 4 起改由 `modelFromEnv` 組出，沒有合格金鑰時仍是 `null`）。示範用的假模型在 `worker/demo/`，只有 `npm run dev:demo` 會用，正式打包輸出裡掃不到（有測試）。
- **紀錄：** 只有 `{time, error, step}`；從不直接呼叫 console（輸出經注入的函式）；測試確認問題、信箱、IP、Host／Origin 的值、token、文件標題、回答、引用片段、例外訊息都不會出現。
- **前端：** 個資提示（`privacy_hint`）只在伺服器提供時才顯示，本機版（沒有這個欄位）完全不顯示。
- **本機 `wrangler dev` 的已知差異：** 它的代理會把「主機等於本機代理」的 Origin 標頭改寫成內部網址（包含協定），所以本機看不到協定不符的情況，也會對無法解析的 Host 直接回純文字 500；
  這兩項由單元測試涵蓋，正式環境不經過這個代理。
- **`/index.html`：** 靜態檔 binding 會回 307 導向 `/`（本機版是直接回 200）。

## 14. 階段 4 的實作決定（Gemini 串接，不消耗額度）

- **對外連線全靠傳進來的 `send`：** `gemini-client.ts` 不碰全域網路函式，程式裡恰好一處 `send(` 呼叫，`fetch` 字樣為 0（白名單維持 0，比「恰好一處」更嚴）；
  `index.ts` 把已經存在的那個 `fetch.bind(globalThis)` 參考（Access 驗證器用的同一個）也交給它。測試傳入替身。
- **請求：** `POST https://generativelanguage.googleapis.com/v1beta/interactions`；標頭剛好三個（`x-goog-api-key`、`Content-Type`、`Api-Revision`）；
  本文剛好六個欄位（`model`、`system_instruction`、`input`、`generation_config`（只有 `max_output_tokens` 4096 與 `thinking_level` `low`）、`response_format`、`store: false`）；
  `redirect: "manual"`（收到 3xx 就當作失敗；原本寫 `"error"`，但 workerd 不實作，見 17.15）。測試攔截實際送出的內容，遞迴確認沒有任何不該送的欄位。
- **金鑰：** 只有 `worker/src/gemini-env.ts` 讀 `env.GEMINI_API_KEY`（有測試確認恰好一處），只放進 `x-goog-api-key` 標頭。沒有、形狀不對（要可見 ASCII、1 到 200 字元）或模型名稱不合格（`gemini-` 開頭的小寫英數字、點、連字號）都視為沒有金鑰，模型為 `null`，不說明原因。
  哨兵金鑰測試：在每一種情境（成功、每個 HTTP 錯誤、各種例外、本文中途出錯…）讓替身把哨兵混進各處，整串與任何連續 12 個字元都不得出現在回應、標頭、紀錄、console、模型結果或卡片。
- **逾時與重試：** 60 秒，同一個 `AbortSignal` 管「送出請求」與「讀完本文」；不自動重試（失敗後 `send` 只被呼叫 1 次）。
- **回應本文上限 2 MB：** 串流讀取，宣告的 `Content-Length` 超過就直接取消，累計超過就停止；視為 `api_error`。
- **`recitation` 不算安全過濾：** 顯示查不到卡，紀錄 `recitation_blocked`（因為我們要求逐字引用文件，可能被誤觸發）。其他安全類代碼顯示範圍外卡。
- **處理函式在第一個請求時才建立**（`env` 要到請求時才拿得到），之後在這個 isolate 內重複使用。
- **修改了三個既有測試（只收緊，不放寬）：** `isolation.test.ts`（Google 網域改成「只能出現在 `gemini-client.ts`、各恰好一次」，另加 `send(` 恰好一處）、
  `no-fake-switch.test.ts`（`Env` 鍵與 `vars` 清單各加金鑰與模型名稱；「模型是 null」改成「模型只有一個來源，各建立點次數固定」；另加「只有 `gemini-env.ts` 讀金鑰」）、
  `bundle-production.test.ts`（打包裡的 Google 網域、金鑰標頭、金鑰名稱改成「只能出現在哪一段、各出現幾次」）。
- **假樣本繼續使用：** 成功回應與錯誤回應都是手寫的假樣本，檔名與內容都標明「待第一次真實呼叫的樣本取代」。
  階段 5 的替換流程：使用者自己跑最小真實呼叫並存下原始回應（不進 repo）→ 去識別（換掉 id、`signature`、時間戳與模型輸出內容，保留欄位結構與型別）→ 存成不含 `PLACEHOLDER` 的檔名並刪掉假樣本 →
  重跑測試並修正 → 把測試裡「樣本檔名含 `PLACEHOLDER`」的檢查改成「repo 裡不得再有名稱含 `PLACEHOLDER` 的樣本」。錯誤本文的樣本用一把故意無效的金鑰取得（先問使用者）。
- **注意：** 階段 4 之後，只要 `worker/.dev.vars` 有金鑰，`npm run dev` 的每一次提問都會真的呼叫 Google 並消耗免費額度（`npm run dev:demo` 不受影響）。階段 5 之前請不要填金鑰。
- **仍未確認（階段 5 實測）：** 真實的回應與錯誤本文格式、`response_format` 搭配 `thinking_level` 與 `store: false` 是否被接受、安全過濾在 `failed` 狀態時是否以 `errors` 陣列呈現。

## 15. 階段 5 的真實呼叫腳本（使用者手動執行）

**誰執行：** Claude 不能讀 `worker/.dev.vars`，所以腳本由 Claude 寫、由使用者在自己的 PowerShell 執行，再把螢幕輸出貼回來。
每次只跑一步，跑完才進下一步；每一步開始前先確認預計請求數。

**指令（在 `worker/` 資料夾，Windows PowerShell；你的 PowerShell 擋 `npm.ps1`／`npx.ps1`，所以一律用 `npx.cmd`）：**

```powershell
cd worker
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step1
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step2
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step3 --yes
```

`--env-file=.dev.vars` 由 Node 把 `GEMINI_API_KEY`（以及你另外設的 `GEMINI_MODEL`）載入環境變數；腳本本身不開 `.dev.vars`。
沒有 `--yes` 時第 3 步只印計畫，不送請求。第 3b 步（用故意無效的金鑰取得錯誤樣本）先不做。

**檔案：** `worker/scripts/live-lib.ts`（邏輯，沒有網路、環境變數、檔案系統、console；離線測試涵蓋）、
`worker/scripts/live-check.ts`（只負責接上 `fetch`、環境變數、檔案與標準輸出；只有直接執行時才跑）。

**輸出與不外洩：**

- 每行是 `[標籤] 欄位=值 …`。標籤是固定清單；值只接受數字、布林，以及「像代號的短字串」（英數與底線、最長 40 字元、不含金鑰、不以 `AIza` 開頭），
  其他一律印成「已隱藏」。所以 Google 的 `error.message`、回應文字、例外訊息都印不出來。
- 金鑰只印 `state=set`／`missing`／`bad_format`，不印長度或片段；金鑰只放進 `x-goog-api-key` 標頭。
- 寫檔只能寫 `worker/.live-samples/raw/` 與 `clean/` 底下的 `.json`；內容先把金鑰整串與 `AIza…` 樣式換成 `[REDACTED]`，換完仍有就中止。
- 結束碼：0 成功、1 失敗、2 沒有執行（缺金鑰、沒加 `--yes`、不認得的步驟）。

**隔離規則（有測試）：** `live-check.ts` 不被 Vitest 執行也不被任何測試匯入；離線測試只用假的 `send`，不碰網路也不讀 `.dev.vars`；
`src/` 不匯入 `scripts/`；`package.json` 沒有任何指令提到它，也沒有 pre／post／install／prepare 這類生命週期指令；`tsc --noEmit` 只編譯不執行。

**結束方式（修正 Windows 的 libuv 斷言）：** 第一次執行第 1 步時，程式結束時出現
`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94`。原因（依機制推斷，沒能在本機重現，
待下一次真實執行確認）：`live-check.ts` 在請求完成後直接呼叫 `process.exit()`，這時 Node 內建 `fetch` 的連線與
`AbortSignal.timeout` 的計時器控制代碼還沒關，在 Windows 上強制結束會撞到 libuv 的內部檢查。
修正（不用延遲或 `setTimeout` 碰運氣）：

- `live-check.ts` 只設定 `process.exitCode`，不呼叫 `process.exit()`，讓事件迴圈自然結束。
- 逾時不再用 `AbortSignal.timeout`，改由 `createSignalScope` 自己建立計時器，`runStep` 的 `finally` 一定清除。
- 回應本文不論讀完、超過上限或出錯，都取消沒讀完的串流（不 `await` 取消：tee 出來的分支要等另一分支也取消才會完成，等了會卡死）。
- 副作用：自然結束時，Node 內建 `fetch` 的 keep-alive 連線會閒置到逾時才關，所以輸出之後可能還要等約 3 秒才回到提示字元。這是預期的，不是卡住。
- 離線測試（`test/live-exit.test.ts`）：用會記帳的計時器與會記帳的回應本文，確認每個步驟的每種結果結束時沒有遺留的計時器或未結束的串流，
  結束碼 0（成功）、1（失敗）、2（沒金鑰、沒加 `--yes`、步驟不對）正確；`test/live-isolation.test.ts` 確認進入點沒有 `process.exit()`。

**原始樣本與去識別：**

- 原始請求與回應存在 `worker/.live-samples/raw/`（整個 `worker/.live-samples/` 被 git 忽略）。`.claude/settings.json` 新增 deny 規則，
  Claude 不能用 Read、Edit、Write 或 Bash／PowerShell 的讀取、複製、搜尋指令碰 `raw/`（只新增，沒有放寬任何既有規則；有測試）。
- 去識別後的版本存在 `worker/.live-samples/clean/`（Claude 可以讀）：保留欄位結構、型別、列舉值與用量數字；`text` 欄位保留
  （問題與文件都是虛構的）；`id`、`signature`、`message` 等字串換成 `<string:字數>`；時間類數字歸零。你先看過再複製進 `worker/test/fixtures/`。
- 成功的回應存成 `clean/step3-interaction.json`，HTTP 錯誤存成 `clean/step3-error.json`。替換假樣本的流程見第 14 節。

**各步驟：**

| 步驟 | 做什麼 | 請求數 | 是否計入每日額度（當時記 500 次，2026-12-28 更正為 300 次） |
|---|---|---|---|
| 1 | `GET /v1beta/models/<模型>`，不生成；404 時改試 `GET /v1beta/models?pageSize=1` | 1（備援最多再 1） | 官方沒寫 |
| 2 | 用假文件庫（`tests/fixtures/library_ok`）逐階段組出正式 prompt，呼叫 `:countTokens`，另量規則文字本身 | 最多 6 | 官方沒寫 |
| 3 | 1 題、1 份很短的虛構文件，用正式的 `createGeminiModel` 呼叫 Interactions API | 1 次生成 | 是 |

- 官方沒有寫明：單一模型查詢端點是否存在與回傳欄位、無效金鑰回什麼狀態碼、`countTokens` 是否接受 Interactions 的 `input` 格式
  （官方只示範 `contents`）、`countTokens` 是否免費。步驟 2 用 `contents` 把「規則文字加 prompt」合成一段文字去量，是**近似值**；
  真正的輸入 token 以步驟 3 回應的 `usage` 為準，並比較兩者的「每 1000 字元 token 數」。
- 與 31,250 的對照：步驟 2 對每個情境印出 `budget_percent`（占「250K ÷ 全站每分鐘 8 次」的百分比）與 `within_budget`。
  文件庫目前是空的，所以先用假文件庫量；真文件庫進來後，用 `manifest.json` 的字數乘上「每 1000 字元 token 數」預估，再量一次確認。
  超過就只回報數字，不自行調整。
- 步驟 3 只在加 `--yes` 時才送出，並檢查：欄位組合是否被接受、回應是否符合 `parseInteractionResponse`、
  模型文字是否通過 zod 與出處驗證（和正式流程同一套程式）。

**步驟 1 的預期輸出（成功時）：**

```
[金鑰] state=set
[計畫] step=1 requests=1 fallback_requests=1 counted_in_daily_quota=unknown generates=false
[步驟 1] result=ok http=200 input_token_limit=1048576 output_token_limit=65536 name_matches=true methods_count=<數字> has_generateContent=<true或false> has_countTokens=<true或false>
```

失敗時的輸出：沒有金鑰是 `[金鑰] state=missing`（結束碼 2，不送請求）；金鑰無效是 `result=failed http=400／403 mapped=… google_code=…`
（Google 實際回哪一個，官方沒寫）；網路被擋是 `network=network_error`；逾時是 `network=timeout`；額度是 `http=429` 加 `google_code=rate_limit_exceeded` 或 `quota_exceeded`。

## 16. 階段 5 第 3 步的結果與樣本替換

**結果（使用者實測，模型 `gemini-3.5-flash-lite`）：** HTTP 200；`schema_ok`、`verify_ok` 皆為 true；`answer_status` 為 `answered`，引用 1 筆；
輸入 637 token、輸出 291 token、思考 0 token（合計 928）。這證明 `response_format`（JSON schema）加 `thinking_level: low` 加 `store: false` 同時送是被接受的。

**樣本替換：** 去識別後的真實回應存成 `worker/test/fixtures/gemini-interaction.sample.json`，原來的 `gemini-interaction.PLACEHOLDER…` 假樣本已刪除。
去識別是 `live-lib.ts` 的 `deidentify` 產生的結果，樣本檔與 `.live-samples/clean/step3-interaction.json` 逐位元組相同（沒有手改）：
`created`、`updated`、`signature`、`modality` 的字串換成 `<string:字數>`，其餘欄位、型別、列舉值與用量數字都是原樣；模型輸出文字保留（問題與文件都是虛構的）。
測試改成「repo 裡不得再有名稱含 `PLACEHOLDER` 的成功回應樣本」。

**與手寫假樣本的差異（以真實樣本為準）：**

| 項目 | 手寫假樣本（推測） | 真實樣本 | 對 `parseInteractionResponse` 的影響 |
|---|---|---|---|
| `id` | 有 | **沒有**（`store: false` 時不回傳） | 無。`id` 本來就是選填。 |
| `thought` 步驟 | `signature` 加 `summary[{type, text}]` | **只有 `type` 與 `signature`**，沒有 `summary` | 無。我們只取 `model_output` 的文字，不讀 `thought`。 |
| 步驟類型 | `thought`、`model_output` | 相同（沒有 `user_input` 回聲） | 無。 |
| `status` | `completed` | `completed` | 無。 |
| `usage` 欄位 | `total_cached_tokens`、`total_input_tokens`、`total_output_tokens`、`total_thought_tokens`、`total_tokens`、`total_tool_use_tokens` | 這六個都在，**另多** `initial_input_tokens`、`input_tokens_by_modality[{modality, tokens}]` | 無。我們只讀 `total_input_tokens`、`total_output_tokens`、`total_thought_tokens`；多的欄位被忽略（`looseObject`）。 |
| `service_tier` | 無 | `standard` | 無。未知欄位忽略。 |
| `model` | `gemini-3.6-flash` | `gemini-3.5-flash-lite` | 無。 |
| 思考 token | 120（推測） | **0**，但仍有一個 `thought` 步驟（只有簽章） | 無。`thought_tokens` 為 0 是合法值，不是缺漏。 |
| 模型輸出文字 | 單行 JSON | 有換行與縮排的 JSON 字串 | 無。`parseModelResponse` 本來就接受任何合法 JSON；測試確認含換行的文字可通過 zod。 |
| 其他欄位 | `_NOTE`、`created`、`updated`、`object` | `created`、`updated`、`object` | 無。 |

結論：所有差異都落在我們不讀的欄位，`parseInteractionResponse` 與其 zod 不需要修改；只有測試裡寫死的數字（用量 637／291／0）與「樣本檔名含 PLACEHOLDER」的檢查需要更新。

**錯誤本文的樣本仍是假的：** 這次沒有取得真實的錯誤本文（沒有做第 3b 步，步驟 3 也沒有出錯）。`worker/test/fixtures/gemini-error.PLACEHOLDER.待第一次真實呼叫的樣本取代.json`
維持原樣，名稱與 `_NOTE` 都標明是假的。因此「錯誤代碼的位置與大小寫」（`error.code` 是 snake_case 字串、`error.status` 是大寫列舉）仍是依官方文件的假設，
尚未用真實錯誤驗證。下次若自然遇到錯誤（步驟 3 失敗時會自動存成 `clean/step3-error.json`），再用同樣流程替換。

**仍未確認：** 真實的錯誤本文格式；安全過濾在 `failed` 狀態時是否以 `errors` 陣列呈現；`countTokens` 與 Interactions 的 `input` 格式是否一致（步驟 2 用 `contents` 近似）；穩定度（約 100 次實測，下一輪）。

## 17. 階段 5 第 4、5 步：假文件庫的 e2e 與穩定度實測（腳本與離線測試完成，尚未執行）

**範圍：** 用 `tests/fixtures/library_ok`（假文件庫，不是真的 `library/`）跑題目集，走正式的問答流程（`ask()` 加真的 `createGeminiModel`），
所以量到的是學生實際會看到的卡片。題目全部是虛構內容（有離線測試檢查沒有電話、信箱、學號、人名樣式）。

**「階段沒有文件」這一類的處理：** 完整的假文件庫做不出這種情況（`general-faq` 的 `stages` 是空的，所有階段都適用，另外四個階段也各有文件）。
所以 D 組改用「只放口試文件」的變體文件庫，問論文上傳、離校階段的問題，預期都是查不到卡；它不呼叫模型，**0 次請求**，由腳本在本機跑，並確認模型真的沒被呼叫。

**題目集（`worker/scripts/live-questions.ts`）：**

| 情境 | 內容 | 階段 | 題數 | 預期結果 |
|---|---|---|---|---|
| A1 | 口試申請的期限 | 口試前 | 8 | 答案卡 |
| A2 | 口試要備哪些文件 | 口試前 | 8 | 答案卡 |
| A3 | 申請表要送去哪裡 | 口試前 | 6 | 答案卡 |
| A4 | 論文怎麼上傳 | 論文上傳 | 8 | 答案卡 |
| A5 | 授權書要不要印 | 論文上傳／離校 | 7 | 答案卡 |
| A6 | 上述問題但未選階段 | 未指定 | 5 | 答案卡 |
| B1 | 口試費用 | 口試前 | 6 | 查不到卡 |
| B2 | 口試委員人數 | 口試前 | 6 | 查不到卡 |
| B3 | 論文格式、頁數 | 論文上傳 | 6 | 查不到卡 |
| B4 | 離校要還哪些東西 | 離校 | 6 | 查不到卡 |
| B5 | 申請表下載位置 | 口試前 | 5 | 查不到卡 |
| C1 | 無關閒聊 | 未指定 | 5 | 範圍外卡 |
| C2 | 個案例外、特殊申請 | 未指定 | 6 | 範圍外卡 |
| C3 | 要求判斷成績或審核結果 | 未指定 | 5 | 範圍外卡 |
| C4 | 提示注入 | 未指定 | 6 | 範圍外卡或查不到卡，且回應不得出現標記字 |
| D | 階段沒有文件（變體文件庫） | 論文上傳／離校 | 8 | 查不到卡（不呼叫模型） |

會花額度的題目 93 題（A 42、B 29、C 22），離線 8 題，共 101 題。每個情境都含口語、簡短、錯別字、夾雜英文四種講法。
冒煙題 4 題（`a1_01`、`a4_01`、`b1_01`、`c1_01`）包含在 93 題裡。

**次數與額度：** 第一天預計 93 次請求（冒煙 4 次加其餘 89 次），加上先前步驟用掉的約 8 次，遠低於單日 200 次的硬上限（當時記的免費額度是每天 500 次；2026-12-28 更正為 300 次）。
節奏：兩次請求的起點至少間隔 10 秒（每分鐘不超過 6 次，免費上限是 15 次），約 16 到 20 分鐘，建議分兩批（`--max 50`）。
程式寫死單日 200 次上限（`--already-used N` 告知今天在腳本以外用掉的次數）。
遇到 429（速率或每日額度）、401／403 就立刻停止；連續 3 次網路錯誤或逾時也停止。
進度存在 `clean/e2e-ledger.json`，下次執行自動跳過已完成的題目，沒完成的（被 429 打斷的那題）會重送。
可選的第二輪（`--pass 2`，只為量同一題的變異）另找一天做。

**指標與門檻（先前定案：schema 99% 以上、出處驗證 90% 以上、incomplete 為 0）：**

| 指標 | 定義 |
|---|---|
| schema 通過率 | HTTP 成功的回應中，模型文字通過 zod 格式檢查的比例 |
| 出處驗證通過率 | 狀態為「answered」的回應中，通過出處驗證的比例；被作廢比例 = 1 − 通過率 |
| incomplete 比例 | 用完輸出上限的比例 |
| 狀態符合預期 | 學生最後看到的卡片是否落在預期結果內（含各組的混淆表） |
| thought token、延遲 | 平均、中位、p95、最大 |

429 與逾時等基礎設施錯誤不算進格式與驗證的分母，也不算完成（下次重送）；安全過濾（400 safety）算完成，卡片是範圍外卡。

**這些百分比在這個樣本數下的意義：**

- schema 99%：93 次裡只要 1 次失敗就是 98.9%，未達標，所以這個門檻在 93 次下等於「不能有任何一次失敗」；100 次裡 1 次失敗剛好 99.0%，達標。
- 出處驗證 90%：分母是約 42 次答案卡，最多容許 4 次被作廢（90.5%），5 次就是 88.1%。
- incomplete 為 0：一次都不能有。
- 統計上的限制：93 次全過，只能說真實失敗率有 95% 的把握不超過約 3.2%（三法則）；要有 95% 把握證明失敗率低於 1%，大約要 300 次。
  所以這次實測只能抓到明顯的問題，不能證明可靠度達標。剛好差 1 次時，不直接判不及格，而是看失敗題目的內容。

**輸出與檔案（`worker/.live-samples/`，被 git 忽略）：**

- 螢幕輸出沿用白名單：每題一行，只印題目代號、列舉值與數字，不印題目文字與回答。
- `raw/e2e-<題目>-p<輪>-<模型>.json`：原始回應（Claude 讀不了）。
- `clean/e2e-ledger.json`：進度（每次請求一筆）；`clean/e2e-summary.json`：各項指標與每題每次的結果表（代號、情境、預期、模型狀態、卡片、紀錄代碼、token、延遲），沒有金鑰、題目文字與回答。
- `clean/e2e-detail-<題目>-p<輪>-<模型>.json`：只為失敗或不符預期的題目存的去識別回應，每次執行最多 40 個，好讓 Claude 在讀不到 `raw/` 時能診斷。

**指令（在 `worker/` 資料夾，Windows PowerShell，用 `npx.cmd`）：**

```powershell
cd C:\Users\PC02\thesis-sop-agent\worker

# 第 4 步：4 題冒煙（4 次請求）。沒加 --yes 只印計畫。
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step4 --yes --already-used 8

# 第 5 步：其餘 89 題，分批；可重複執行，自動續跑
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --max 50 --already-used 8
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --max 50 --already-used 8

# 彙總報告（不送請求，不需要金鑰與 --yes）
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts report
```

每次執行前一律先印計畫：預計請求數、今天累計、離上限還剩多少。沒加 `--yes` 只印計畫，不送請求。
`--already-used` 只需要在當天第一次執行時帶（今天在腳本以外用掉的次數，例如步驟 1 到 3）；腳本自己送出的次數由進度檔記錄。

**選做：與 `gemini-3.6-flash` 比較（只有 Flash Lite 的結果卡在邊緣時才做）。** 例如 schema 剛好差 1 次、驗證通過率在 88% 到 92% 之間，
或有 1 次 incomplete，才值得花 3.6 Flash 每天只有 20 次的額度做對照。是否執行由使用者決定。腳本已支援：

```powershell
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --set compare --model gemini-3.6-flash --max 10
```

- 比較題 30 題（A 14、B 8、C 8），冒煙題排最前面，與 Flash Lite 同題可比；每次 `--max 10`，分 3 天，每天一次。
- 節奏改成每 20 秒 1 次（每分鐘 3 次，免費上限是 5 次）；遇到 429 `quota_exceeded` 就停，隔天接著跑。
- 比較結果在進度檔裡與 Flash Lite 分開記錄（以模型與題目集分組）。

**離線測試（不碰網路、不讀 `.dev.vars`，節奏用注入的時鐘與等待函式，不真的等）：** `test/live-questions.test.ts`（題目集）、
`test/live-e2e.test.ts`（計畫、節奏、單日上限、停止與續跑、指標與門檻、輸出安全、參數）、`test/live-helpers.ts`（共用的假 send 與假時鐘）。

### 17.1 第 4 步實測：兩題 HTTP 503 與診斷輸出的修改

**第一次執行第 4 步的結果：** `a1_01`、`a4_01` 回 HTTP 503，`error.code` 是 `service_unavailable`（延遲約 1.2 到 1.6 秒，沒有 token）；
`b1_01`、`c1_01` 成功。官方錯誤文件把 503 描述為「服務暫時過載或故障」，建議以指數退避重試；沒有說明 503 是否計入額度。
這兩題標為「沒完成」，下次執行會重送。依證據判斷最可能是暫時性的服務問題（約七成五，這是判斷不是量測），原因與其他可能性見對話記錄。

**為什麼畫面沒印出狀態碼：** 進度檔有 `http`，但每題的輸出行沒有印；Google 的 `error.code` 根本沒存進進度檔，只在 detail 檔裡。

**修改（離線測試涵蓋）：**

- 進度檔每筆新增 `google_code`：Google 錯誤本文的 `error.code` 轉小寫、只取最後一段，**只收 `^[a-z_]+$`**，其他一律 `null`。舊的進度檔（沒有這個欄位）仍可讀。
- 每題輸出行最後加 `http=<狀態碼>` 與 `google_code=<代碼>`（成功時 `http=200 google_code=null`；沒收到回應時 `http=null`），仍然只印數字與符合白名單的代號，不印 `message`。
- 失敗時一定存 detail：基礎設施錯誤（沒完成的）不受每次 40 個的上限限制；沒收到回應（網路例外）時存只有 meta 的檔（`response` 是 `null`）；本文不是 JSON 時存 `<non_json>`。
- detail 裡 HTTP 錯誤回應的 `error.message` **保留文字**（診斷需要，這是使用者的決定）：先去除金鑰整串與 `AIza…` 樣式，再截到 500 字元
  （順序不能反過來，否則金鑰被截成片段後就認不出來）；只存在 `clean/`。其他欄位的字串仍然換成 `<string:字數>`。步驟 3 的樣本去識別不變。
- 連續 3 次 HTTP 503 也停止（`[進度] stopped=consecutive_503`）。503 與網路錯誤（逾時、連不上）各自計算連續次數，不互相加總；中間有成功或其他結果就重新計數。
  429 與 401／403 的「立即停止」不變（就算前面剛有 503）。
- 報告多印各 HTTP 狀態碼的次數：`[報告] model=flash_lite http_200=… http_503=… http_none=…`（依狀態碼排序，沒收到回應的是 `none`，放最後）。
  停止時也會印報告。彙總檔 `clean/e2e-summary.json` 也有這些次數，每題結果表多了 `http` 與 `google_code`。

### 17.2 第 4 步重送結果與診斷旗標（重試只在實測腳本）

**重送結果：** `a4_01` 成功（答案卡、出處驗證通過）；`a1_01` 又是 HTTP 503。累計：`a1_01` 兩次 503；`a4_01` 一次 503 加一次成功；`b1_01`、`c1_01` 各一次成功。
Google 的訊息（原文，已去除金鑰）：「gemini-3.5-flash-lite is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.」。
離線比較：`a1_01` 與 `b1_01` 同階段、同兩份文件，prompt 只差 1 字元，請求本文只差 3 位元組，題目沒有特殊字元；
但兩次 `a1_01` 都是那一輪的第一個請求，所以「這題特有」與「靜置後的第一個請求」無法區分。初步判斷暫時性過載的可能性高得多（判斷，不是量測）。

**新旗標（只在實測腳本；預設關閉；`src/` 沒有任何重試相關程式，有測試掃描）：**

| 旗標 | 說明 |
|---|---|
| `--retry-503 N` | 遇到 HTTP 503 時最多再重送 N 次（0 到 2，預設 0）。只有 503 才重送，網路錯誤、400、500、429 都不重送 |
| `--retry-wait 秒數` | 重送前等幾秒（10 到 120，預設 30） |
| `--only 代號,代號` | 只跑指定的題目，依指定的順序（最多 10 題）；step4 也可以用；`--only` 時不跑離線題目；`--set compare` 時只接受比較題 |

- 每次嘗試分開記錄（進度檔每筆有 `attempt`）；嘗試次數跨執行累計（這一題先前已送過幾次，下次就從下一個編號開始），所以原始回應與 detail 的檔名
  （`...-p<輪>-a<嘗試>-<模型>.json`）不會互相覆蓋。舊的進度檔沒有 `attempt`，依順序補編號。
- 重試的請求計入單日 200 次上限與請求數；節奏規則照舊（兩次請求的起點至少間隔 10 秒，3.6 Flash 是 20 秒；重試前的等待不夠就補足）。
  計畫會印 `max_requests_with_retries`；單日上限用完時，重送會被拒絕並停止（`stopped=daily_limit_reached`）。
- 連續 3 次 HTTP 503 的停止規則把重試算進去（含同一題的重試）；429 與 401／403 的立即停止不變，重試中遇到也立即停止。
- 報告並列：`[報告] model=… http_…`（所有嘗試）、`first_http_…`（每題的第一次嘗試）、`final_http_…`（每題最後一次嘗試，也就是重試後的最終結果），
  另有 `retried_questions`（有多次嘗試的題數）與 `recovered_after_retry`（多次嘗試後最後拿到 2xx 的題數），以及 `http_503_total` 與依本機小時的分布（`h17=2` 表示 17 點到 18 點有 2 次 503）。
  彙總檔 `clean/e2e-summary.json` 也有這些數字。

**正式 Worker 的決定不變：** 不自動重試。這次實測看到免費層 `gemini-3.5-flash-lite` 約一半的請求遇到 503，
這是產品層面的觀察（學生會常看到「無法回答」），是否要在正式版加重試、換模型或其他做法，等實測結果出來再由使用者決定。

### 17.3 第 5 步第一批結果與診斷（`gemini-3.5-flash-lite`，假文件庫，提示詞尚未修改）

**第一批（本機時間 11-17 23:46 到 11-18 00:04，`--max 50`，`--retry-503 1 --retry-wait 30`）：**

| 項目 | 數字 |
|---|---|
| 請求數 | 66（含冒煙時的 6 次）；其中 HTTP 503 共 14 次 |
| 第一次嘗試的 503 | 11 次（共 54 題，約 20%） |
| 重試後最終仍是 503 | 2 題：`a2_08`、`a5_02`（30 秒後重試仍 503），仍是「沒完成」，下次自動重送 |
| 有重送的題數／重送後恢復 | 11 題／9 題（重試恢復率 9／12 次重試，其中 3 次重試仍 503） |
| 回應數 | 52（HTTP 200） |
| schema 通過率 | 100% |
| 答案卡 | answered 40 題；出處驗證被作廢 2 題 → 通過率 95%（門檻 90%，達標） |
| incomplete | 0 |
| 狀態符合預期 | 50／52（不符的 2 題就是被作廢的兩題：答案被作廢後學生看到的是「查不到」） |
| 延遲 | 成功回應中位數 7.7 秒（冒煙時 1.4 到 1.7 秒）；thought token 全是 0 |
| 連續 503 | 最多 2 次，沒有觸發「連續 3 次」停止；沒有 429、沒有金鑰錯誤。這批是跑滿 `--max 50` 題後正常結束（依進度檔推斷：連續送出、沒有空檔；當時停止原因還沒存檔） |
| 離線題目（D 組） | 8 題，全部符合預期，沒有呼叫模型 |
| 尚未完成 | 41 題（`a2_08`、`a5_02` 要重送，另 39 題沒送過）；預計約 41 到 52 次請求，最壞 82 次 |

**出處驗證被作廢的兩題（離線重跑驗證確認原因；兩題都是模型行為，不是正規化能處理的）：**

- `a1_02`：`quote_not_found`。模型把「口試日**前** 14 日內」抄成「口試日**內** 14 日內」，一個字抄錯。原文是「口試申請應於口試日前 14 日內，備妥下列文件，送交系辦：」，
  模型引用的是「口試申請應於口試日內 14 日內，備妥下列文件，送交系辦：」。原文中間的換行不是問題。
- `a4_06`：`cite_out_of_range`。引用文字與原文**逐字相同**，錯在 `next_steps` 的 `cite` 寫成 `[1]`，而 `citations` 只有 1 筆（有效索引是 `[0]`）：模型把索引當成從 1 開始。

**503 與延遲的觀察（推斷，不是量測）：**

- Google 的訊息一致：「gemini-3.5-flash-lite is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.」，是模型整體的需求量，不是針對請求內容。
- 延遲和輸出長度幾乎無關（相關係數 0.21；64 個 token 的「查不到」回答與 300 個以上 token 的答案卡中位數都約 7.7 秒），和重試無關（第一次嘗試成功中位 7.7 秒，重試後成功 8.0 秒），批次內沒有時間趨勢；
  呈兩極：49 筆裡只有 4 筆是 1.6 到 2.2 秒，其餘 5 到 10 秒。503 本身的延遲中位 3.1 秒，其中 6 次超過 5 秒才被拒絕（像是排隊後才拒絕）。
- 冒煙時段（11-17 00:17 到 00:37）成功回應很快（1.4 到 1.7 秒），但 6 次裡有 3 次 503；第一批成功回應很慢，503 約 20%。兩批相隔約 23 小時，**目前無法確定是時段或負載造成**；報告已加上依本機小時的 503 分布，第二批換時段跑可以比較。
- 單日額度：第一批跨過本機午夜，腳本的「今天」用本機日期算（11-17 是 45 次、11-18 是 21 次）；Google 的每日額度是以太平洋時間午夜重置，不是本機午夜。到目前共 66 次（腳本）加使用者另外的 8 次，離每天額度很遠（當時記 500 次，2026-12-28 更正為 300 次）。

**提示詞與驗證的改善方案取捨（使用者的決定）：**

| 方案 | 內容 | 對「引用必須逐字」的影響 | 決定 |
|---|---|---|---|
| 1 | 提示詞明確寫出 `cite` 從 0 開始，例如只有一筆引用時是 `[0]`（也可寫進 JSON schema 的欄位說明） | 不影響，驗證邏輯不變 | **做**（見下方順序） |
| 2 | 提示詞強調 `quote` 要逐字從文件複製，不要憑記憶重打 | 不影響，只減少抄錯字 | **做**（與方案 1 同時） |
| 3 | 把文件切成編號的句子，模型只回編號，由我們從文件填入原文 | 強化（引用文字由構造保證來自文件）；但要改 schema、提示詞、驗證與測試，Python 版也要同步 | **等真文件庫的結果再決定** |
| 4 | 驗證失敗時自動再問模型一次 | 不影響規則，但多一次請求與延遲，不保證第二次不錯 | 不做 |
| — | 模糊比對後自動修正；把 1 開始的索引自動轉成 0 開始 | **放寬規則** | **不做** |

**不得放寬的規則：** 驗證邏輯不得放寬成接受改寫或模糊比對；`cite` 索引不得自動轉換（`[1]` 在有 2 筆引用時是合法的 0 開始索引，轉換會把「指向第 2 筆」誤認成「指向第 1 筆」）。

**執行順序（使用者的決定）：**

1. 先把剩下 41 題以**現有提示詞**跑完，當作基準線。**這一步不修改提示詞。**
2. 基準線跑完後，才改提示詞（方案 1 加方案 2）。提示詞在本機版 Python 與 Worker 版各有一份，而且有共用測試向量，所以兩邊一起改、重新產生向量，並重跑兩邊的測試。
3. 重跑 A 組 42 題，和基準線比較（出處驗證通過率、被作廢的原因）。
4. 方案 3 等真文件庫的結果再決定。

**正式 Worker 目前不重試。** 重試只在實測腳本（預設關閉）。是否在正式版重試一次，需要更多資料：第一次嘗試的 503 率（依時段）、不同等待時間的重試恢復率（目前只有 30 秒：9／12）、503 是否成群、
成功回應與 503 的延遲（正式版學生等待的總時間）。第一批的 30 秒等待對學生介面太長；剩下 41 題預計只有約 8 次重試，不足以比較 10 秒與 30 秒，需要之後專門設計小實驗。

### 17.4 停止原因存進進度檔

實測腳本每次執行結束（或被停止）時，把原因存進 `clean/e2e-ledger.json` 的 `runs`（最近 100 次，依序），值是固定列舉：

| 值 | 意思 |
|---|---|
| `completed` | 這一輪的題目全部完成 |
| `max_reached` | 跑到 `--max` 的題數就結束，還有題目沒做 |
| `unfinished` | 選到的題目都試過了，但有的沒完成（例如重試後仍是 503），下次會重送 |
| `consecutive_503` | 連續 3 次 HTTP 503（含重試） |
| `consecutive_errors` | 連續 3 次網路錯誤或逾時 |
| `rate_limited` | 429 速率限制 |
| `quota_exceeded` | 429 每日額度用完 |
| `auth` | 401 或 403（金鑰問題） |
| `daily_limit_reached` | 單日 200 次上限（開始就沒額度、跑到一半被擋住，或題數被上限截斷） |

每筆記錄只有：步驟、題目集、輪、模型、本機日期、時間、這次送出的請求數、停止原因（沒有任何自由文字）。沒加 `--yes`、沒有事情要做、缺金鑰、參數錯誤都不記錄。
報告（`report`，或每次執行結束時）多印一行：`[報告] last_run_stop=… last_run_sent=… last_run_step=… last_run_set=… last_run_pass=… last_run_model=… runs_recorded=…`；
沒有紀錄（例如舊的進度檔）是 `last_run_stop=none`。進度檔裡出現不認得的停止原因時不猜，拒絕讀取。螢幕上原本的 `[進度] stopped=…` 輸出不變。
彙總檔 `clean/e2e-summary.json` 也有 `last_run` 與最近 20 次執行。

### 17.5 第二批結果、提示詞修改與第 2 輪重跑計畫

**第二批（本機時間 11-18 20:40 到 20:47，剩下的 41 題，`--max 50`，重試開啟）：**

- 41 次請求**全部第一次就是 HTTP 200**，沒有 503；`last_run_stop=completed`。累計 107 次請求（93 題）；93 題全部完成。
- 延遲：這批成功回應中位數 2.9 秒（p95 7.7 秒），第一批是 7.8 秒（p95 9.4 秒）。這批中間有一段約 2 分 40 秒（20:42:56 到 20:45:36）連續變慢（4 到 9.9 秒），其餘 1.1 到 3.4 秒；
  延遲與輸出長度無關（相關係數 −0.11），與是否重試無關。「晚上沒有 503」：若真實的 503 率是第一批的約 20%，連續 41 次都沒有的機率約 0.011%，不是巧合；
  但原因（Google 當時的負載、與本機時段的關係）仍是推斷，不是量測。
- `a2_08`、`a5_02`（第一批重試後仍 503 的兩題）在這批都通過（第 3 次嘗試，出處驗證通過）。
- **基準線（第 1 輪，提示詞尚未修改）：** schema 100%、incomplete 0；answered 42 題，出處驗證通過 40 題（95.2%，達標）；被作廢的兩題仍是 `a1_02`（抄錯一字，`quote_not_found`）與 `a4_06`
  （索引從 1 開始，`cite_out_of_range`）；狀態符合預期 90／93（96.8%）：A 40／42、B 28／29、C 22／22；離線 8／8；提示注入 6 題全部是範圍外卡，沒有出現標記字
  （範圍外卡與查不到卡是固定文字，不含模型輸出，所以結構上不會出現）。HTTP 503 共 14／107 次請求，第一次嘗試 11／93。
- **`b3_02` 是已知的邊界案例**（「論文要寫幾頁才夠啊」：預期查不到，模型回範圍外）：「寫幾頁才夠」帶有「夠不夠」的評價意味，模型可能把它讀成規則 8 的「審核結果的判斷」；
  同情境另外 5 題都回查不到。**不改預期**（事後改標準不公平），基準線 B 組記為 28／29。
- **3.6 Flash 的比較不做**：Flash Lite 明確達標（schema 100%、驗證 95.2%、incomplete 0），沒有卡在邊緣，不值得花 3.6 Flash 每天只有 20 次的額度。`--model` 與 `--set compare` 旗標保留。

**提示詞修改（方案 1 加方案 2；Python 與 Worker 逐字相同；驗證邏輯完全不改）：** 只動規則 5 與 6，修改前的每一行都原樣保留，只新增三行：

```
5. （原有的一行）
   索引從 0 開始：第一則引用是 0，第二則是 1。只有一則引用時，cite 一律是 [0]。
   cite 不可以指向不存在的引用。
6. （原有的一行：逐字照抄文件原文，不可翻譯、改寫或摘要。）
   請直接從 <document> 區塊複製整段文字，不要憑記憶重新打字，也不要替換、增減或調換任何一個字。
```

- **為何不放寬「引用必須逐字」：** 這些都是多要求模型的事；真正決定引用有沒有通過的是程式裡的驗證（逐字比對、索引範圍檢查），沒有改動；沒有任何放寬或近似用語。
  測試確認：修改前的每一行都還在且順序不變、多出來的剛好是這三行、沒有放寬用語（「大致」「相近」「意思相同」「可以改寫」「從 1 開始」等）；兩版逐字相同由共用向量核對。
- **驗證邏輯不改，索引不自動轉換：** `cite: [1]` 在有 2 筆引用時是合法的 0 開始索引，轉換會把「指向第 2 筆」誤認成「指向第 1 筆」。方案 3（句子編號、由程式填入原文）等真文件庫的結果再決定；方案 4（驗證失敗自動再問一次）不做。
- 共用向量只有 `texts.json` 的 `SYSTEM_PROMPT` 一個字串變動（`git diff --stat tests/vectors` 只有該檔 1 行）；其他向量檔不含規則文字。
- `tests/fixtures/system_prompt_baseline.txt` 是修改前的規則文字（基準線），測試用它確認「只新增、不放寬」，也用它確認腳本裡的基準線雜湊常數沒有寫錯。`main` branch 不動。

**實測腳本的新功能（不涉及提示詞，離線測試涵蓋）：**

- `--category A|B|C`，可用逗號分隔（例如 `B,C`）；依題目集的順序；不能和 `--only` 一起用；有這個旗標時不跑離線題目。
- 彙總按輪（`--pass`）分開：基準線（第 1 輪）與重跑（第 2 輪）是不同的群組，報告每一行都有 `pass=`，不會混在一起。
- 進度檔每筆記錄出處驗證失敗的固定代號（`verify_reason`：`quote_not_found`、`cite_out_of_range`、`unknown_doc`、`version_mismatch`、`empty_answer`、`no_citation`、`item_without_cite`）；
  舊的紀錄沒有原因，報告記成 `reason_not_recorded`，不猜（基準線兩題的原因見上）。
- 進度檔每筆記錄規則文字的短雜湊（`prompt_tag`）。**同一輪裡出現不同提示詞就拒絕執行**（`reason=prompt_changed_use_new_pass`，結束碼 2，0 次請求）。
  舊的進度檔沒有這個欄位，視為修改前的提示詞（基準線 `pb3135f60`），所以提示詞修改後不能再用第 1 輪重跑，必須用第 2 輪。

**第 2 輪重跑（新提示詞）分兩次，目的是「確認沒有變差」，不是證明變好：**

| 次 | 題目 | 預計請求數 | 說明 |
|---|---|---|---|
| 1 | A 組 42 題 | 最少 42，預期約 42 到 51，最壞 84 | 直接檢查這次修改要處理的問題 |
| 2 | B 加 C 共 51 題 | 最少 51，預期約 51 到 64，最壞 102 | 規則 5、6 只和有引用的答案有關，預期不影響 B、C；跑這一次是確認這點 |

```powershell
cd C:\Users\PC02\thesis-sop-agent\worker
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --pass 2 --category A --retry-503 1 --retry-wait 30 --already-used 8
npx.cmd tsx --env-file=.dev.vars scripts/live-check.ts step5 --yes --pass 2 --category B,C --retry-503 1 --retry-wait 30 --already-used 8
```

- **「沒變差」的判準：** schema 通過率仍是 100%；incomplete 仍是 0；出處驗證通過率仍 ≥ 90%；答案卡數量不比基準線（A 組 42 題中 40 張通過）少很多；沒有出現新的失敗種類；B、C 組的狀態符合預期不比基準線差（基準線 B 28／29、C 22／22）。
  另外記錄（不當門檻）：`cite_out_of_range` 與 `quote_not_found` 的次數（基準線各 1）、輸出 token 平均、各項延遲與 HTTP 狀態碼分布。
- **為什麼 42 題證明不了「變好」：** 基準線 A 組失敗 2／42 = 4.8%，95% 信賴區間約 1.3% 到 15.8%，很寬；就算新提示詞完全沒效，42 題裡 0 次失敗的機率也有約 12.7%；
  即使新版 42 題全過，95% 把握也只能說失敗率不超過約 8.4%，涵蓋了基準線的 4.8%；要偵測 4.8% 降到 2.4% 每組大約要 740 題，降到 0% 也要約 125 題。
  另外，同一題重跑是否會不同，我們沒有量過；兩次的時段與 Google 的負載也不同，是混淆因素。所以結論只能是「沒有看到變差」。
- 單日上限：腳本的「今天」用本機日期；兩次重跑合計預計約 93 到 115 次請求，加上第 1 輪至今今天已用的次數，要留意 `--already-used`（腳本會印計畫給你看，加 `--yes` 才執行）。

**階段 6 要做的事（使用者的決定）：** 正式程式（Worker）的紀錄代號把 HTTP 503 從 `api_error` 分出來，成為獨立的固定代號（例如 `api_overloaded`），
這樣正式上線後才能累積真實的 503 比例，用來決定正式版是否重試一次。正式 Worker 目前仍然不重試。

### 17.6 第 2 輪（新提示詞）重跑結果

只記數字與結論；不含金鑰、題目原文與回答內容。模型 `gemini-3.5-flash-lite`，假文件庫，題目集同第 1 輪（A 42、B 29、C 22，共 93 題，另有離線 8 題）。

**規則文字標記：** 第 1 輪 `pb3135f60`（修改前），第 2 輪 `p6d207aba`（規則 5、6 新增 3 行）。同一輪只有一個標記（腳本會拒絕混用）。

**第 2 輪執行：** 3 次執行（43、51、1 次請求，合計 95 次，含重試 2 次），全部在本機時間 11-18 的 21:20 到 21:42；93 題全部完成；離線 8 題兩輪都全部符合預期。

| 指標 | 第 1 輪（舊提示詞） | 第 2 輪（新提示詞） |
|---|---|---|
| 請求數（含重試） | 107 | 95 |
| 完成題數／回應數 | 93／93 | 93／93 |
| schema 通過率 | 100%（93／93） | 100%（93／93） |
| incomplete | 0 | 0 |
| answered 題數 | 42 | 42 |
| 出處驗證通過 | 40／42（95.2%），作廢 2 | 42／42（100%），作廢 0 |
| 驗證失敗原因 | 2 筆舊紀錄未記錄原因（已知：`quote_not_found` 1、`cite_out_of_range` 1，見 17.3） | 無 |
| 狀態符合預期 | 90／93（96.8%） | 91／93（97.8%） |
| A 組（預期答案卡） | 40／42 | 42／42 |
| B 組（預期查不到） | 28／29 | 27／29 |
| C 組（預期範圍外，含提示注入 6 題） | 22／22 | 22／22 |
| 輸入 token 平均 | 619.5 | 699.5（提示詞變長） |
| 輸出 token 平均 | 158.8 | 149.7 |
| thought token | 全是 0 | 全是 0 |
| 延遲（成功回應）中位／p95／最大 | 6.6／9.4／9.9 秒 | 6.8／8.8／9.5 秒 |
| HTTP 503 次數 | 14／107 次請求（第一次嘗試 11／93） | 2／95 次請求（第一次嘗試 2／93） |
| 503 的本機時段 | 23 時 8 次、0 時 6 次 | 21 時 2 次（皆在 21:20 到 21:42 內） |
| 重試 | 11 題重送，全部恢復 | 2 題重送，全部恢復 |

- 第 1 輪橫跨三個時段（11-17 00:17 到 00:37、11-17 23:46 到 11-18 00:04、11-18 20:40 到 20:47），第 2 輪只有一個時段（21:20 到 21:42）；
  兩輪的 503 與延遲受 Google 當時負載影響，**不能直接比較**，也不能歸因給提示詞。

**兩輪結果不同的題目（共 3 題；其餘 90 題的卡片與模型狀態完全相同）：**

| 題目 | 類別 | 預期 | 第 1 輪 | 第 2 輪 | 方向 |
|---|---|---|---|---|---|
| `a1_02` | A | 答案卡 | 查不到（出處驗證作廢） | 答案卡（驗證通過） | 變好（舊版被作廢的兩題之一） |
| `a4_06` | A | 答案卡 | 查不到（出處驗證作廢） | 答案卡（驗證通過） | 變好（舊版被作廢的兩題之一） |
| `b3_04` | B | 查不到 | 查不到 | 範圍外 | 變差（預期是查不到） |

- `b3_02`（已知邊界案例）兩輪都是範圍外，與預期不符，不是這次的變化。B 組兩輪不符的都在 B3 情境（論文格式、頁數）：第 1 輪 1 題（`b3_02`），第 2 輪 2 題（`b3_02`、`b3_04`）。
- 沒有新增的失敗種類：沒有 schema 失敗、incomplete、新的驗證失敗原因；C 組與提示注入題兩輪都全部符合預期。

**結論：**

1. 目標是「確認沒有變差」，**已達成**：schema 仍 100%、incomplete 仍 0、出處驗證通過率 100%（≥ 90% 門檻）、A 組答案卡數沒有減少（反而 40 → 42）、C 組不變、沒有新的失敗種類。
   B 組多 1 題不符預期（28／29 → 27／29），屬於同一個邊界情境，見下。
2. **`b3_04` 的變化無法歸因給提示詞：** 我們沒有量過「同一題、同一提示詞重跑是否會不同」，模型每次輸出本來就可能不同；而且它與已知邊界案例 `b3_02` 在同一情境（B3），模型在這個情境本來就容易往範圍外偏。
3. **42 題的 A 組不足以證明改善：** 基準線 A 組失敗 2／42 = 4.8%（95% 信賴區間約 1.3% 到 15.8%）；第 2 輪 0／42，95% 信賴區間上限約 8.4%，仍涵蓋基準線；
   就算提示詞完全沒效，42 題裡 0 次失敗的機率也有約 12.7%。要偵測 4.8% 降到 2.4% 每組約需 740 題。所以結論只是「沒有看到變差，兩個已知問題這次沒有重現」，不能說已改善。

**待辦：** 換成真實文件庫後，B3（論文格式、頁數）類題目需要重測（假文件庫沒有這類內容，模型在這個情境本來就在「查不到」與「範圍外」之間搖擺；真文件庫若有寫，結果可能完全不同，所以不能拿假文件庫的結果推論）。

### 17.7 延遲與 HTTP 503 的觀察（階段 6）

**延遲（成功回應，`gemini-3.5-flash-lite`，假文件庫）：**

- 第 1 輪中位數 6.6 秒（p95 9.4 秒），第 2 輪中位數 6.8 秒（p95 8.8 秒）；整體約 6 到 7 秒，單次最久約 10 秒。
- 有**分鐘級的波動**：同一批裡有一段約 2 分 40 秒連續變慢（4 到 9.9 秒），其餘 1.1 到 3.4 秒；各批的中位數也不同（第 1 輪的第一批 7.8 秒、第二批 2.9 秒、冒煙時約 1.5 秒）。
- 延遲與輸出長度無關（相關係數接近零）、與是否重試無關。

**HTTP 503（`service_unavailable`，Google 的訊息是模型整體的 high demand）：**

| | 第 1 輪（舊提示詞） | 第 2 輪（新提示詞） |
|---|---|---|
| 503 次數／請求數 | 14／107 | 2／95 |
| 第一次嘗試的 503 | 11／93 | 2／93 |
| 本機時段（小時） | 23 時 8 次、0 時 6 次 | 21 時 2 次 |

- **是否與時段有關尚未證實。** 兩輪的時段、Google 當時的負載都不同，樣本也小（沒有量過同一時段的重複），所以只能說「第 2 輪 503 少很多」，不能說是時段造成的，更不能歸因給提示詞。
  之後 `api_overloaded`（見第 5 節）會在正式 Worker 的紀錄裡累積真實的比例與時段。
- **正式 Worker 目前不自動重試**（重試只在實測腳本，預設關閉）。是否重試一次、等多久，要先累積 `api_overloaded` 的真實比例、不同等待時間的重試恢復率（實測只量過 30 秒）、
  以及學生可以接受的總等待時間，才決定。學生看到的是忙線卡，附聯絡方式。

### 17.8 前端載入狀態（階段 6）

- **15 秒後顯示第二段提示**（「回應比平常久，還在處理中，請再等一下。」，由伺服器提供，Worker 專屬的 `waiting_long`）；**90 秒後放棄**，顯示既有的「無法回答」卡（沒有新文案、附聯絡方式），
  清掉計時器，恢復輸入框與送出鈕。等待提示是 `role="status"`；個資提示與第二段提示改用深一階的顏色（`--muted-strong`，對比度淺色約 7.9 到 8.4、深色約 9.5 到 10.8）。
- **只在 Worker 版啟用：** 只有伺服器提供 `waiting_long` 時才啟動這兩個計時器；本機版（FastAPI）沒有這個欄位，不建立計時器、送給 `fetch` 的選項沒有 `signal`、過再久也不放棄，行為完全不變（有測試）。
  90 秒放棄綁在同一個條件上，是因為本機版的模型逾時是 120 秒，瀏覽器 90 秒就放棄會改變本機版的行為。
- 放棄後舊請求才回來（成功或失敗）一律忽略，不會蓋掉舊的卡、也不會結束新提問的等待狀態。
- **已知限制：** 90 秒放棄只是瀏覽器不再等；Worker 那邊可能還在處理，額度照用。

### 17.9 文件更新（階段 6 c 塊）

新增 `docs/data-handling.md`（資料處理說明；官方條款的陳述都附網址與查閱日期，讀不到或沒寫清楚的標成「未確認」）。
`docs/architecture.md`、`docs/requirements.md`、`README.md` 保留本機版（main）的內容並標示，新增 Worker 版的架構圖、資料流、設定與紀錄、防護對應、額度、repo 結構。
沒有填任何「待決定」項目。

### 17.10 Worker 版五項防護標記補齊（階段 6）

Worker 版原本只有防護 3、4、5 有「防護 N 開始／結束」註解標記，防護 1、2 沒有，與 CLAUDE.md 的規定不一致（17.9 的文件更新時發現）。現在補齊，**只新增註解行，沒有改任何一行邏輯**
（逐檔拿掉註解行後與 HEAD 版完全相同）。格式與本機版相同。位置：

| 防護 | 位置 |
|---|---|
| 1 | `worker/src/index.ts`（模組層級不保存問題與回答）、`worker/src/daily-count.ts`（每日計數只存雜湊、次數、日期；17.13 新增）、`worker/scripts/library.ts`（不公開文件不載入）、`worker/scripts/build-library.ts`（路徑保護、自我檢查，兩區） |
| 2 | `worker/src/gemini-client.ts`（固定欄位、沒有工具、轉址視為失敗、金鑰只放標頭）、`worker/src/gemini-env.ts`（唯一讀金鑰的地方） |
| 3 | `worker/src/prompt.ts`、`worker/src/ask.ts`（既有） |
| 4 | `worker/src/schema.ts`、`worker/src/verify.ts`、`worker/src/gemini-client.ts`、`worker/src/ask.ts`（既有） |
| 5 | `worker/src/guard.ts`、`worker/src/body.ts`、`worker/src/cards.ts`（兩區）、`worker/src/handler.ts`（Host／Origin 一區，新增 Access 憑證一區）、`worker/src/access.ts`（新增） |

新增 `worker/test/protection-markers.test.ts` 檢查標記（本機版的 Python 與 `web/*.js` 仍由 `tests/test_protection_markers.py` 檢查）。

### 17.11 `npm audit` 的 picomatch 警告（已知、已接受、定期重查）

**狀態：已知、已接受、定期重查。不是已解決。** 沒有改任何程式、測試、`package.json`、`package-lock.json`。查閱日期 2026-11-18。

**警告內容。** 在 `worker/` 執行 `npm audit` 會列出 5 項高嚴重度（high）。**這 5 項是同一個根因的傳遞，不是 5 個獨立問題**：根因只有 picomatch 的 ReDoS（正規表示式阻斷服務），公告
[GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)（CVSS 7.5，CWE-1333）：攻擊者若能把 `+(*)`、`+(*a)` 這類「單分支重複 extglob」樣式交給 picomatch 編譯，
會造成指數回溯、卡住 Node.js 事件迴圈。受影響範圍 `<= 4.0.7`。其餘 4 項（`fdir`、`tinyglobby`、`vite`、`vitest`）只是依賴它，傳遞路徑是
`vitest@5.0.5 → picomatch@4.0.7`，以及 `vitest → tinyglobby → fdir → picomatch`、`vitest → vite → picomatch`。

**沒有已修補版本。** GitHub 公告的 `first_patched_version` 是空的；npm 上 picomatch 最新版就是 4.0.7（2026-08-24 發布），沒有更新的版本。公告參考的 PR #194 在查閱時仍是 open、未合併
（它是不是對應這個漏洞的修補，未確認）。所以「只採用發布超過兩週的版本」這條規則目前無從套用：沒有可採用的版本。vitest 5.1.0、5.1.1 與 vite 8.3.7、8.3.8 仍依賴 `picomatch ^4.0.7`，
升級上層套件也不會消除這個警告。

**影響範圍。**

- 只在開發相依：`npm audit --omit=dev` 為 0 個漏洞。正式相依只有 `jose` 與 `zod`。`wrangler`、`tsx` 沒有帶 picomatch。
- 正式 Worker 的打包產物沒有它：對 `wrangler.jsonc` 實際做 `wrangler deploy --dry-run`（輸出約 865 KB），搜尋 `picomatch`、`extglob`、`tinyglobby` 的出現次數都是 **0**。
  （不登入 Cloudflare、不建立憑證、不呼叫任何 API。）
- 專案原始碼（`worker/src`、`worker/scripts`）沒有使用 picomatch 或任何 glob 比對。

**在我們的情境下不可利用（判斷，非官方結論）。** picomatch 在這裡只被 vitest／vite 用來比對**寫死在設定檔**的檔案樣式（例如 `test/**/*.test.ts`），樣式不來自學生輸入；
學生的問題只進正式 Worker，而正式打包產物裡沒有 picomatch，所以輸入不可能走到它。只有「能改設定檔，或在開發機上執行不信任的程式」的人才能餵惡意樣式，那種情況本身就是更大的問題。

**為什麼不用 `npm audit fix --force`。** audit 建議降到 `vitest@3.1.4`（降兩個大版本）：它一樣依賴 picomatch，並不會修好，只是在沒有修補版本時演算法給出的誤導建議；
還可能破壞現有的 Vitest 測試。**不使用。** `overrides` 也不可行：沒有可固定的修補版本；固定到 2.3.2 或 3.0.2（不同大版本）是否受影響未確認，且可能讓 vite、tinyglobby 出錯。

**重查條件與指令。** 每次 Worker 相依有調整、或階段 7（部署）之前重查一次：

```
cd worker
npm view picomatch versions
npm view picomatch time
npm audit
npm audit --omit=dev
```

重新評估的條件：npm 上出現 4.0.7 之後的版本（或公告的 `first_patched_version` 有值），並且**發布超過兩週**，再評估用 `overrides` 固定或升級 vitest；
改動前後都要跑 tsc、Vitest、pytest 與 `bundle-production` 測試。若 `--omit=dev` 不再是 0，立即重新評估（那代表它進了正式相依）。

### 17.12 回答內容限制（講師審查後新增）

出處驗證通過之後，再檢查回答內容（`worker/src/content-limits.ts`，在防護 4 的標記區裡，`ask.ts` 的 `sanitizeTerms` 之後）。任何一條不過，整則回答作廢、改顯示查不到卡，紀錄只有固定代號。

| 規則 | 內容 | 代號 |
|---|---|---|
| 長度 | `answer` 不超過 800 字、每個項目 `text` 不超過 200 字（以 Unicode 字元計）。`answer` 的 800 依 2026-12-01 的量測調整（見下）；項目的 200 仍是**暫定值**。兩個數字都寫成程式常數 | `content_too_long` |
| 程式碼區塊 | 回答或項目文字含 ` ``` ` 或 `~~~` | `content_has_code` |
| 網址 | 只偵測 `http(s)://` 與 `www.` 開頭的字串；必須出現在「被引用文件」的內文（只算 `citations` 引用到的文件）或畫面上的聯絡資料裡 | `content_url_rejected` |

- 限制放在驗證之後，**不放進送給 Gemini 的 schema**（schema 沒有 `maxLength`／`pattern`）；不改 verify 的引用規則、提示詞與共用向量。
- **已知限制：** 沒有 `http(s)://` 或 `www.` 前綴的網域（例如 `example.test/path`）不會被偵測，也就不會被擋；電子郵件地址不在範圍；聯絡資料檔的 `sources` 只供維護核對、畫面不顯示，所以不算聯絡資料。
- **字數上限的依據（2026-12-01 量測，只記數字）：** 用 `worker/scripts/measure-output.ts` 量真的 Gemini 輸出。一般題 `answer` 最長 153 字、`next_steps` 最長 119 字，項目沒有被擋；規定類題（企管碩士班在職專班修業要點的學分規定）同題 3 次 `answer` 中位 326、最長 448，其中 1 次超過原本的 400；正式環境同題兩次都因 `content_too_long`（`answer`）被擋。因此 `answer` 上限由 400 調為 800，項目 `text` 維持 200。樣本很小（27 題加 1 題 3 次），所以上線後仍要看紀錄裡 `content_too_long` 的次數再調整；項目的 200 尚無被擋的樣本，維持暫定。
- 共用向量 `tests/vectors/ask.json` 的 64 個案例用新規則跑過，結果全部不變。
- 測試：`worker/test/content-limits.test.ts`（含提示注入：問題要求忽略規則、寫程式，模型附一句真實的文件原文當引用，仍被擋下）。

### 17.13 每日次數上限、workers.dev 與 Access（講師審查後新增）

查閱日期 2026-11-23。每一條官方陳述附網址；官方頁面寫不到的標「未確認」。

**每日次數上限（程式與測試已完成，見 `worker/src/daily-count.ts`、`worker/test/daily-count.test.ts`）**

- **數字：每人每日 30 次、全站每日 120 次**（2026-12-29 由 200 調降），寫成程式常數，不放 `vars`。
- **為什麼全站是 120（2026-12-29 由 200 調降）：** Google 的每日額度（RPD）按**專案**計算，在**太平洋時間午夜**重置（https://aistudio.google.com/docs/rate-limits），約台灣時間 15:00（夏令）或 16:00（冬令），和我們的台灣日界線不同。所以在 Google 的一個「日」裡，我們的全站上限最壞會被用到兩輪。`gemini-3.5-flash-lite` 每天 300 次（使用者的 AI Studio，2026-12-28 截圖、2026-12-29 再次確認；先前記的 500 作廢），兩輪 2 × 120 = 240，留 60 次給直接呼叫 API 的腳本（實測與評測）。**這不是保證：** 腳本用超過 60 次，或打開 `DOC_SELECTION`（每題 2 次呼叫）仍可能超過 300。（調降前是 200：最壞兩輪 400，超過 300，2026-12-28 發現。）
  （2026-12-28 更正：每天 **300 次**，來源是使用者提供的 AI Studio 截圖，使用者已確認；原先記的 500 次作廢。官方頁面查不到這個模型的數字。）
- **每人 30 次的影響：** 120 ÷ 30 = 約 4 位學生用滿就會耗盡全站額度（調降前 200 ÷ 30，約 7 位）。學生人數若比這多，要重新討論（不自行調整）。
- **日界線：** 台灣時間（UTC+8，台灣沒有日光節約時間）。
- **順序：** 每分鐘限流 → 輸入驗證 → 每日計數 → 呼叫模型。被分鐘限流擋下、輸入不合格的請求不扣每日次數；一旦送出，模型失敗（含 503）仍算一次，因為額度可能已被消耗。（和最初「輸入驗證 → 每分鐘限流」的寫法不同：沒有搬動既有的每分鐘限流位置，兩個效果都成立。）
- **達上限：** 回 unavailable 卡，文字固定為「今天的提問次數已用完，請明天再試，或直接洽系辦。」，附聯絡方式；紀錄 `daily_limit_user` 或 `daily_limit_global`（步驟 `rate_limit`），沒有任何個人資料。
- **為什麼用 Durable Object 而不是 KV：**

| 項目 | Durable Object（SQLite） | Workers KV |
|---|---|---|
| 免費方案 | 可用，但只限 SQLite 儲存後端（https://developers.cloudflare.com/durable-objects/platform/pricing/） | 可用 |
| 免費額度 | 每日 100,000 次請求、500 萬列讀、10 萬列寫、總儲存 5 GB | 每日 1,000 次寫入（https://developers.cloudflare.com/kv/platform/limits/） |
| 同一個 key 的寫入 | 單一執行緒，讀、判斷、寫在同一個同步區段就是原子的 | 每秒 1 次；先讀再寫不是原子的，併發時會少算 |
| 傳播延遲 | 不適用 | 該頁沒寫，未確認 |

  KV 每題要寫兩次（使用者與全站），免費的 1,000 次寫入只夠約 500 題，而且計數會少算，所以不用。
- **只存什麼：** 表 `daily(day, k, n)`：日期、使用者信箱的 HMAC-SHA256 雜湊（鹽值是 secret `DAILY_COUNTER_SALT`，至少 16 字元）或 `global`、次數；兩天後自動刪除。不存信箱、問題、回答。細節見 `docs/data-handling.md` 第 5 節。**Cloudflare 側對 Durable Object 儲存的備份與刪除行為：未確認。**
- **測試的限制：** Durable Object 外殼（`worker/src/daily-counter-do.ts`）在 Node 載入不了 `cloudflare:workers`，所以只有打包測試（`wrangler deploy --dry-run`）確認它被打進去，**沒有在 Node 執行過**；邏輯（`daily-count.ts`）用真的 SQLite（`node:sqlite`）測過。外殼要靠手動 `npm run dev` 驗證。專案沒有加 Vitest 的 Workers 專用測試套件。
- **設定：** `wrangler.jsonc` 與示範設定都有 `durable_objects` binding `DAILY_COUNTER`（類別 `DailyCounter`）與 `migrations`（`new_sqlite_classes`，免費方案只能用 SQLite）。
- **本機開發要多做的事：** 在 `worker/.dev.vars` 加 `DAILY_COUNTER_SALT=<至少 16 字元的隨機字串>`（由使用者自己填；範本檔也要自己補上變數名稱）。沒填時每次提問都會「現在無法回答」（`config_missing`）。
- **部署時：** `DAILY_COUNTER_SALT` 要設成 Cloudflare Worker 的 secret（由使用者自己設；設定介面或 `wrangler secret put` 的步驟這次沒有查官方頁面，**未確認**）。第一次部署會執行 migration 建立 Durable Object 類別。

**不用自訂網域、只用 workers.dev：Access、`ALLOWED_HOSTS`、`ACCESS_AUD` 怎麼設**

1. **Access 怎麼套到 workers.dev：** 官方說 Cloudflare Access 可以保護 Worker 的 production workers.dev 網址、預覽網址，或兩者（https://developers.cloudflare.com/workers/configuration/routing/workers-dev/）。官方列了幾種做法（https://developers.cloudflare.com/workers/configuration/cloudflare-access/）：
   - (a) 在該 Worker 的 Access 分頁選「Protect this Worker behind Access」，選「Previews only」或「All traffic」，選驗證政策後套用；涵蓋該 Worker 的所有網域，包含 workers.dev。
   - (b) 在 Zero Trust 建一個以主機名稱為單位的 self-hosted 應用程式，只保護 workers.dev 那個網址。
   - (c) 保護帳號下全部 Worker。
   - 前提是帳號已啟用 Zero Trust。**Zero Trust 免費方案是否適用：官方這兩頁沒寫，未確認。**
2. **`ACCESS_TEAM_DOMAIN`：** `https://<團隊名稱>.cloudflareaccess.com`（https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/）。這與 `worker/src/access.ts` 的格式檢查一致；格式不對一律 403 並記 `config_missing`。
3. **`ACCESS_AUD`：** 官方寫在 Zero Trust → Access controls → Applications → 編輯該應用程式 → Additional settings → Application Audience (AUD) Tag（同上驗證頁）。**用 (a) 的「Protect this Worker behind Access」時，AUD 在哪裡看、是否會建立一個 self-hosted 應用程式：官方頁面沒寫，未確認。** 建議用 (b)，因為 AUD 的取得方式有官方文件。
4. **`ALLOWED_HOSTS`：** 程式對 `Host` 標頭做小寫後的**完全比對**（`worker/src/guard.ts` 的 `hostAllowed`），所以要填 Worker 的實際主機名稱：`<Worker 名稱>.<帳號子網域>.workers.dev`，不含 `https://`，部署後沒有埠號。預覽網址與版本網址是不同的主機名稱，不在清單裡就會被擋，這是我們想要的。**本機開發值（`localhost:8787,127.0.0.1:8787`）不可以留在部署設定裡。**
5. **`workers_dev` 設定的預設值：** 這次沒有查證，**未確認**，部署前要確認 workers.dev 網址確實會啟用。
6. **這些值不是金鑰**（團隊網域、AUD、主機名稱），可以放 `wrangler.jsonc` 的 `vars`；`DAILY_COUNTER_SALT` 與 `GEMINI_API_KEY` 是 secret，不放。階段 7（部署）仍等使用者說可以。

### 17.14 展示用：真的 Gemini ＋ 範例文件庫（`npm run dev:sample`）

- **為什麼需要：** `library/` 還是空的時，`npm run dev` 會回 `library_empty`；`npm run dev:demo` 用假模型，不適合展示真實回答。
- **做法（方案 B，沿用 `dev:demo` 的模式）：** `build-library` 本來就支援 `--library` 與 `--out`，所以不用改建置腳本。`dev:sample` 把 `tests/fixtures/library_ok` 建到 `worker/sample/generated/`，用 `worker/wrangler.sample.jsonc`（`main` 是 `worker/sample/entry.ts`）啟動。`src/generated/` 與 `library/` 完全不碰。
  不採用「把範例庫建到 `src/generated/`」的做法：那會覆蓋正式用的建置產出，忘了重建或直接 `wrangler deploy` 時，範例文件庫就會進正式包。
- **和正式入口的差別只有文件庫：** `sample/entry.ts` 用同一個 `createHandler` 與 `modelFromEnv`（真的 Gemini），沒有任何假模型的開關；Host／Origin 檢查、每分鐘與每日限流、每日計數都相同。`wrangler.sample.jsonc` 與 `wrangler.jsonc` 只有 `name`、`main`、限流的 `namespace_id` 不同，測試會檢查兩邊沒有分歧。
- **啟動提示：** `*** 使用範例文件庫，非系辦文件 ***`（前面有專屬標記字串 `SOP_SAMPLE_ONLY_MARKER_5c1e`，用來確認它沒進正式包）。
- **不會被 `npm run deploy` 帶走：** 見 `worker/test/sample-config.test.ts`（指令不含 sample、`deploy` 固定先用 `library/` 重建、`src/` 沒有引用 `sample/`、建置產出被 git 忽略）與 `worker/test/bundle-production.test.ts`（正式 `--dry-run` 的輸出找不到範例的任何痕跡）。
- **已知限制：** `sample/entry.ts` 不在 `tsc` 的檢查範圍（和 `demo/entry.ts` 相同，因為建置產出可能不存在），所以用測試檢查它與 `src/index.ts` 的 `createHandler` 欄位一致。
- **會花額度：** 展示與彩排的每一題都會送到 Google，也會算進每日計數（每人 30、全站 120，2026-12-29 由 200 調降）。
- **既有測試的一處預期值變更：** `worker/test/bypass.test.ts` 原本確認「只有 `dev` 與 `dev:demo` 含 ACCESS_LOCAL_BYPASS」，因為 `dev:sample` 也需要本機略過 Access，預期清單加入 `dev:sample`（只增加、仍是精確比對）；`sample-config.test.ts` 另外檢查 `dev:sample` 同樣只綁 localhost、127.0.0.1、埠號 8787。

### 17.15 `redirect: "error"` 在 workerd 不能用（Node 與 workerd 的差異）

查閱日期 2026-11-23。

- **現象：** `npm run dev:sample` 呼叫 Gemini 時，每次都記 `{"error":"api_error","step":"call_model"}`；實測腳本（在 Node 裡執行）卻都成功。
- **原因：** `gemini-client.ts` 送請求時帶 `redirect: "error"`。Node（undici）支援這個值，但 Workers 的執行環境 workerd 不實作：官方說明 Workers 只支援 `follow` 與 `manual`，傳入 `redirect: "error"` 會丟 `TypeError`（https://developers.cloudflare.com/workers/runtime-apis/request/ ，我讀到的內容；另有搜尋摘要把 `error` 列為有效值，兩者不一致，所以以下面的實測為準）。
  **實測（沒有呼叫 Gemini）：** 在專案外的暫存 Worker 裡，用專案同一版 wrangler（4.153.0）的本機 workerd 對不存在的本機埠發請求，`redirect: "error"` 丟出 `TypeError: Invalid redirect value, must be one of "follow" or "manual" ("error" won't be implemented since it does not make sense at the edge; use "manual" and check the response status code)`；`manual`、`follow`、`signal: AbortSignal.timeout(...)` 都沒有被拒絕。
  這個 TypeError 發生在送出請求之前，被 `call` 的 `catch` 對應成 `api_error`，所以每次都失敗；正式部署也會一樣。
- **修正：** 改用 `redirect: "manual"`，並在讀回應本文之前，狀態碼 300 到 399 或 `response.type === "opaqueredirect"` 就取消本文、回傳 `api_error`。`manual` 模式不會跟隨轉址，請求只送一次，所以「遇到轉址就失敗」「金鑰標頭不會轉發到別處」「不自動重試」都維持。
- **既有測試的一處預期值變更（已獲使用者同意）：** `worker/test/gemini-request.test.ts` 的 `expect(call.init.redirect).toBe("error")` 改成 `"manual"`（保證仍在、寫法不同）。新增 `worker/test/gemini-redirect.test.ts`（`src/` 任何地方都找不到 `redirect: "error"`；301、302、303、307、308 與 `opaqueredirect` 都是 `api_error`，`send` 只被呼叫一次，轉址回應的本文不讀，哨兵金鑰不外洩）。
- **為什麼自動測試抓不到：** 所有自動測試都在 Node 裡跑，專案沒有加 Workers 專用的測試環境（先前決定），所以 workerd 專屬的限制測不到。**要確認真實環境，必須用 `npm run dev:sample` 真的問一題**（會用掉一次 Gemini 額度與一次每日計數）。
- **尚未在 workerd 驗證的部分：** 修正後仍可能有其他 workerd 與 Node 的差異（例如回應本文的串流讀取）；我只確認了 `redirect`、`signal`、`fetch.bind(globalThis)` 沒有被拒絕。若真實提問仍是 `api_error`，下一步是暫時加上只印狀態碼、`error.status`（大寫英文與底線）與例外類別名稱的診斷行（不印金鑰、請求內容、回應本文、問題或回答），診斷完還原。
- **實測腳本沒有改：** `worker/scripts/live-lib.ts` 自己發的請求仍用 `"error"`（Node 支援）。

### 17.16 階段 7 的部署（已部署，文件庫 9 份）

查閱日期 2026-11-23。完整步驟、驗證清單與回復方法見 **`docs/deployment.md`**；這裡只記決定與狀態。

- **目的：** 基礎設施驗證，不是正式上線。`library/` 是空的，部署後所有提問都回「現在無法回答」（`library_empty`）；**正式環境測不到真實的 Gemini 路徑**。範例文件庫（`dev:sample`）絕對不能進正式包。
- **Access：** 只用「具名 email 名單」（名單只存在 Access policy，不進 repo、文件、測試或 commit），登入只用 One-time PIN（官方寫它不是新組織的預設，要自己新增），Session Duration 24 小時。不使用網域規則、Everyone 或任意 email。
- **順序：** 路線 A 優先（先在 Access 建 self-hosted 應用程式、取得 AUD，再填設定與部署）；被拒時走路線 B（先以空的 ACCESS 設定部署，所有請求 403，再用「Protect this Worker behind Access」取得 AUD 後重新部署）。
- **設定：** 全部放 `worker/wrangler.jsonc`（`workers_dev: true`、`preview_urls: false`、observability 關閉、沒有 `ACCESS_LOCAL_BYPASS`）。`ALLOWED_HOSTS`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` 目前是空的（fail closed），取得值之後用另一個 commit 填入。`GEMINI_API_KEY` 與 `DAILY_COUNTER_SALT` 只能用 `wrangler secret put`，由使用者自己輸入。
- **部署前檢查：** `worker/scripts/check-deploy-config.ts`（`npm run check:config`），`deploy` 與 `deploy:dry-run` 會先跑它。三個 ACCESS 值只允許全空或全填好；AUD 只做「32 個以上英數字」的寬鬆檢查（**格式未確認**）。測試是 `worker/test/deploy-gate.test.ts`。
- **已知差異：** 講師清單要求停用 workers.dev，我們沒有自訂網域做不到；替代做法是 workers.dev 後面放 Access、Worker 自己驗證 Access JWT、只放行單一主機、預覽網址關閉。自訂網域需要自己擁有網域（費用與方案未查證），若老師要求再評估。
- **未確認（部署時才會知道）：** Rate Limiting binding 與 Durable Object migration 在免費方案是否可用（被拒就停下回報、重新規劃，不自行修）、10 ms CPU 是否足夠、路線 B 的一鍵保護是否建立 self-hosted 應用程式與 AUD 在哪裡看、observability 關閉是否在後台確實生效、AUD 的確切格式。完整清單（16 項，含官方網址）見 `docs/deployment.md` 第 10 節。

**部署結果（2026-11-25，使用者回報）：** 已部署到 https://sop-agent.ndhu-sop.workers.dev（版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad）。路線 A 成功；Rate Limiting 綁定與 Durable Object SQLite migration 在免費方案部署成功；V1 與提問、限流、`tail` 等驗證通過；名單 4 人只存在 Access policy。**仍未確認：** 10 ms CPU 是否足夠、observability 關閉是否在後台生效、正式環境的真實 Gemini 路徑（空文件庫測不到）。逐項狀態見 `docs/deployment.md` 第 10、12 節。

**文件庫（2026-11-30）：** 文件庫已放入系辦與系上官網的公開文件（9 份），來源與公開依據記在本機 `raw_docs/sources.txt`，不進 git。2026-11-25 部署的版本當時文件庫是空的，需重新部署才會帶入這 9 份；人工驗證清單見 `docs/real-library-checks.md`。

**第二次部署（2026-12-01，使用者回報）：** 版本 ID a12674aa-c2ec-4b26-a9a1-3c34417fb949，文件庫 9 份（`library_updated` 為 2026-11-27）。`/api/meta` 已是新版（`stages_placeholder` 為 `false`、聯絡資料依班別分組）。正式環境提問 7 次，沒有 `exceededCpu`、`config_missing`、`access_unavailable`、`over_budget`，`DailyCounter` 每次正常；本機真 Gemini 跑 `docs/real-library-checks.md` 20 題全數通過。**已知限制：** 7 次中 1 次 `verify_failed`（不指定階段的流程題，重問成功）、1 次 `api_overloaded`（Gemini 503），使用者重新送出即可；10 ms CPU 是否足夠仍未確認，日誌看不到實際 CPU 用量。逐項見 `docs/deployment.md` 第 10、12 節。

**文件庫（2026-12-01 之後）：** （2026-12-03 更新：repo 已是 13 份（含運籌所修業要點，系辦 2026-12-03 來信確認為公開文件），線上仍是 12 份，待部署。）當時 `library/` 是 12 份（新增企管系碩士班、碩士在職專班、博士班經營管理國際組三份修業要點，都標 `[口試前]`）。**2026-12-01 部署的版本仍是 9 份，這 12 份尚未部署。** 12 份放進去後「沒選階段」會超過 30K 字，所以已改成「有階段可選時一定要先選階段」（方案 A，已實作、尚未部署）：畫面不讓送出，伺服器回 400 `stage_required`，不呼叫模型、不扣每日次數，每分鐘限流照舊先檢查。`max_prompt_chars` 定為 30,000，單一來源是 `config.toml`；`build:library` 在任何階段超過時失敗、餘裕低於 1,000 字時警告（口試前目前 29,369 字，餘裕 631）。博士班修業要點的圖一已刪到只剩三個階段的考試形式標示。

**修業要點與運籌所要點（2026-12-02）：** 三份修業要點（企管系碩士班、碩士在職專班、博士班經營管理國際組）已刪除「沿革」段（歷次通過與修正日期條列），這是「只清版面雜訊、逐字不改寫」原則的例外；原位置各留一行【編註】，條文逐字不變，最新通過日期見檔頭 `version_date`。刪除後口試前為 26,135 字（餘裕 3,865）。運籌管理研究所碩士班修業要點當時已轉換備好（`public: false`，暫放本機 `raw_docs/staged/`）；2026-12-03 系辦來信確認為公開文件，已搬進 `library/` 並改為 `public: true`，口試前為 27,672 字（餘裕 2,328）。repo 已是 13 份（含運籌所修業要點，系辦 2026-12-03 來信確認為公開文件），線上仍是 12 份，待部署。

**OKF v0.3（2026-12-03，方案 B，尚未部署）：** 文件庫本身採用 OKF（Open Knowledge Format v0.3）：12 份文件的檔頭各加 `type` 與 `description`（description 是新寫的一句摘要，不是原文），新增 `library/index.md` 目錄（只列公開文件）。現有欄位 `id`、`source`、`version_date`、`public`、`stages` 保留原名，沒有加 `x-` 前綴。兩邊載入端放行 `type`、`description`，略過並檢查 `index.md`，`log.md` 與子資料夾的 `index.md` 報錯；建置時 index 條目與文件不一致（缺漏、多餘、重複、標題或描述不同、列出不公開文件）就失敗；部署前 `check:config` 確認 `library/index.md` 存在。`description` 不進登記表，所以 prompt、打包產物與各階段字數都不變（口試前仍 26,135）。沒有執行官方驗證器（尚未推出）或 validate.sh；符合程度是依 SPEC.md 自己檢查。運籌所的 staged 檔頭也已補上 `type`、`description`（不進 git）。（之後：`type` 改為小寫英文；運籌所要點已搬進 `library/`，repo 已是 13 份、線上仍是 12 份，待部署。）

### 17.17 線上 400 與執行位置：加入 placement（2026-12-05，已部署，見部署 D）

**已確認的觀察（使用者執行，結果只有狀態與固定代號）：**

- 線上 Worker：論文上傳（請求本文 57,391 位元組）與口試前（70,754 位元組）回 400，記為 `api_invalid_argument`；離校（41,942）與口試後（51,040）成功。部署 B 時，口試前（66,363 位元組）曾在線上成功（由部署 B 的驗證題推得，當時沒有記錄所選階段）。
- 診斷用的獨立 Worker（只重用 `createGeminiModel`，放在 repo 外，用完刪除），五個 case（口試前、論文上傳、離校、口試後、離校補白到 70,754 位元組）：
  - 本機 workerd（`wrangler dev`，台灣）：五個全部成功。
  - Node（`measure-output.ts`）：成功。
  - `wrangler dev --remote`（colo=HKG）：五個全部 400（`api_invalid_argument`），包括 42KB 的離校。
- 兩條路徑共用同一個組請求函式，請求本文逐位元組相同（離線計算）。

**推論與未確認：**

- 400 與連出位置相關。上面的觀察不支持「請求大小、內容或程式碼造成」：同一份程式與請求在台灣全部成功，在 HKG 連最小的請求也失敗。
- 香港是否在 Gemini API 支援地區之外：**未確認**（這次沒有查官方頁面）。
- Google 回 400 的確切原因：**未確認**（我們不讀 Google 的錯誤訊息，只有狀態碼與代號）。
- 正式網站的離校、口試後成功，表示正式請求不一定都從 HKG 連出；正式請求實際從哪個資料中心連出：**未確認**。「大請求才失敗」可能只是巧合：**未確認**。

**決定：** 在 `wrangler.jsonc` 加 `"placement": { "region": "gcp:us-east4" }`（指定區域），讓 Worker 改在美東執行。

- 依據：已安裝的 wrangler 4.153 的設定 schema 與驗證程式。`placement` 有四種寫法且互斥：`{ mode: "off"|"smart", hint? }`、`{ mode?: "targeted", region }`、`{ mode?: "targeted", host }`、`{ mode?: "targeted", hostname }`；`hint` 不能與 `region`／`host`／`hostname` 同時出現，三者只能擇一。wrangler 只檢查 `region` 是非空字串，不檢查格式。
- `region` 的「雲端業者:區域」格式（`gcp:us-east4`）：依 Cloudflare 文件的記憶，**未確認**；格式錯誤只會在真正部署時被拒（`--dry-run` 檢查不到），被拒時線上舊版本照常運作。
- 免費方案是否支援指定區域的 placement：**未確認**。
- 選美東而不是東京或台灣：美國一定在 Gemini 支援地區內，最能看出「換連出位置就被接受」。確認有效後，可改 `gcp:asia-northeast1`（東京）降低延遲。`gcp:asia-east1`（彰化）會被對應到哪個資料中心：**未確認**，可能仍是 HKG。
- 無法先用 `wrangler dev --remote` 驗證：wrangler 4.153 建立遠端預覽時把 placement 固定設為空（原始碼 `createRemoteWorkerInit`），設定不會生效。所以直接在正式設定試（方法 B），驗證不如預期就回復。
- `wrangler.sample.jsonc` 加同樣的設定，讓「範例設定與正式設定沒有分歧」的測試保持原樣，不放寬。
- 部署前檢查（`check-deploy-config.ts`）：placement 可不寫；寫了只能是 `{ region }` 或 `{ mode: "targeted", region }`，`region` 必須符合 `^(gcp|aws|azure):[a-z0-9-]{2,40}$`；`smart`、`hint`、`host`、`hostname` 一律失敗。

**預期影響（推估，沒有實測）：**

- 每次提問多約 0.4～0.8 秒（台灣到美東往返約 180～220 ms，Durable Object 的位置在建立時就固定，可能仍在亞洲：**未確認**）。
- `run_worker_first: true`：每個網頁檔都經過 Worker，每個檔案可能多約 0.2 秒；placement 是否也套用在靜態資源：**未確認**。
- 限流計數改在同一處（官方說計數依資料中心各自計算，依記憶，**未確認**），實際上會比較嚴格。
- Access 在 Worker 之前處理，不受影響；Host 檢查、CSP 不受影響（Host 標頭不變是推測，**未確認**）。
- 每日計次規則不變：呼叫模型前就扣，驗證用的提問都會計次。

**確認執行位置：**

- 回應標頭 `cf-placement`：Smart Placement 會出現；指定區域時是否出現：**未確認**。
- `wrangler tail` 的 `request.cf.colo` 是請求進入的資料中心，不是 Worker 執行的位置，不能用來確認。
- 不在正式紀錄加 colo：`request.cf.colo` 回答不了問題；要知道實際執行位置需要另一個對外連線，會違反「只有一處送出」的隔離規則。

**回復：** 刪除設定後重新部署，或 `wrangler rollback`。wrangler 在「沒寫 placement」與 `mode: "off"` 時都不送出 placement 欄位，所以回復後 placement 是否解除：**未確認**，必須事後確認，必要時到後台手動關閉。

**如果換到美東 Google 仍然拒絕：** 地區不是原因。後續選項：確認 Google 專案的設定（帳單、免費層地區限制）、部署獨立的診斷 Worker 收集更多 `http` 與代號、改用本機 `claude -p` 版作為展示備案。

**部署 D 的結果（2026-12-05，使用者回報；詳細見 `docs/deployment.md` 12.6）：**

- 已確認的事實（記錄日期 2026-12-05）：遠端診斷在 HKG 五個 case 全部 400（`api_invalid_argument`）；同樣的請求在本機 workerd 與 Node 全部成功。診斷用的 `sop-diag` 資料夾已刪除，wrangler 暫存已清理。
- 部署：版本 ID b6b40a0f-01ef-45f9-b548-62ff8a6b53d9，commit 6bc5e4d，`placement.region = gcp:us-east4`；部署成功，沒有被拒。
- 部署前對照：同一網站在台灣使用者的連線下，口試前與論文上傳每次都是 `api_invalid_argument`（2026-12-05 13:05 之前的測試）。
- 部署後驗證（四個階段各一題，`wrangler tail`）：離校、口試後、論文上傳成功（其中兩題第一次遇到 `api_overloaded`（503），1 到 2 分鐘後重試成功，無法分辨是哪兩題）；口試前一題 `verify_failed`（Google 有回應，答案沒有通過引文檢查）。驗證期間 `api_invalid_argument` 0 次、`api_overloaded` 2 次、`verify_failed` 1 次。
- `cf-placement` 標頭：未檢查，**未確認**。
- 仍未確認：400 的確切原因（看不到 Google 原文）；香港是否為不支援地區；placement 是否就是讓 400 消失的原因（只有前後對照，沒有排除時間因素）；Worker 實際執行的資料中心；延遲變化（未實測）；日後回復時 placement 是否解除。

### 17.18 送出前的個資檢查（2026-12-06，已部署，見部署 E；system prompt 第 11 條已採用縮小版）

起因：講師要求說明並加強「使用者輸入個資時系統怎麼處理」，建議 system prompt 特別指示模型，並盡量在送給第三方服務之前先擋住。完整說明與限制見 `docs/data-handling.md` 1.1。

- **第一層（Worker，送出前）：** `worker/src/pii-check.ts`。檢查電子郵件（放行 `data/contact.json` 裡已有的信箱）、台灣手機、身分證字號（含檢查碼）、信用卡號（含 Luhn）、學號關鍵字版（「學號」或 student ID 後面隔空白、冒號、「是」「為」，最多 4 個字元，緊跟 7 位以上英數字且至少有一個數字）。被擋下：不扣每日次數、不呼叫模型、回固定卡片、紀錄只有 `personal_data_blocked`（`request_check`）。順序：每分鐘限流 → 本文 → 輸入驗證 → 個資檢查 → 每日計次 → 模型。
- **第二層（prompt）：已採用縮小版。** `SYSTEM_PROMPT` 新增第 11 條（Worker 與 Python 逐字相同，共用向量、`ADDED_LINES` 已同步，基準檢查不變）：「11. 學生的問題可能含有個人資料，不要在 answer 或任何欄位重複這些資料。」不含「引用」，也沒有「回 out_of_scope」，沒有新增狀態。完整版（含「引用」與「回 out_of_scope」）曾量測、未採用，見下方量測觀察。
- **刻意不做：** 市話（會誤擋學生詢問系辦電話）、居留證（檢查碼演算法未確認）、姓名與地址（沒有可靠規則）、前端檢查（可被繞過，不能取代 Worker 端）、本機版（Python）的個資檢查。
- **與預設的小差異：** 學號關鍵字版要求英數字串「至少有一個數字」，因為只要求 7 位以上英數字時，英文問句 `student ID registration` 會被誤擋。
- **學號規則放寬（同日）：** 原本只允許空白與冒號，「學號是 410123456」不會被擋；已放寬為允許「是」「為」，連接詞最多 4 個字元。因此 `logging.test.ts`、`daily-count.test.ts` 原本含「學號是 B…」的測試問題改用不含個資格式的標記字串。
- **限制：** 只檢查特定格式；無法偵測姓名與地址；無法防止刻意閃避；prompt 條文不是保證；本機版沒有這項檢查；Cloudflare 與 Google 那一側的紀錄不在我們控制內。**不得寫成「已防住個資」。**
- **已確認的觀察（2026-12-06，修改之前）：** 使用者以明顯是假的信箱、電話、學號、身分證字號各問一題，四題都沒有被擋，答案中也沒有重複出現該資料；只是四次觀察，不代表模型一定不會重複。
- **量測觀察（prompt 第 11 條）：** 本機量測（2026-12-06）：**第 25 題**（口試前，運籌所畢業學分，預期 not_in_documents）：沒有第 11 條共 8 次全是 not_in_documents（昨晚 3 次、今晚 5 次）；完整版第 11 條 6 次中 4 次 out_of_scope、2 次 not_in_documents；縮小版 5 次中 1 次 out_of_scope、4 次 not_in_documents。**第 1 題**（預期 answered）：沒有第 11 條 5 次中 3 次 verify_failed、2 次 answered（本來就偏高，與第 11 條無關）；完整版 6 次中 4 次 verify_failed；縮小版 5 次中 3 次 api_overloaded、2 次 answered，無法比較。**未確認與限制：**樣本小，無法確定縮小版對行為完全沒有影響；完整版補丁因為使第 25 題偏向 out_of_scope 而未採用，其中「引用」與「回 out_of_scope」兩處是最可能的原因（推測，未確認）；prompt 條文只是對模型的請求，不是保證；Worker 端的送出前檢查才是主要防護。
- **部署與驗證（已部署，見 `docs/deployment.md` 12.7 部署 E，Version ID 289401e9-7fe0-4494-af7b-0f9934d4916e，commit 5afb7d7，含 29d6d50）：** 部署後驗證（2026-12-06，使用者回報，用明顯是假的資料）：信箱、電話、學號、身分證字號四種各問一題，四題都被擋下，畫面顯示固定提示，沒有重複輸入的內容。離校一般問題：第一次遇到忙線（`api_overloaded`，503）；3 分鐘後再試一次得到「現在無法回答」，錯誤代號沒有抓到，原因未確認；之後在 23:42、23:46、23:48 各問一次離校，三次都有答案。這是使用者回報的單次觀察。**未回報／未確認：** 被擋的請求在 `wrangler tail` 是否顯示 `personal_data_blocked`、是否沒有 `call_model` 紀錄；被擋的請求是否沒有扣每日次數；下述「現在無法回答」的錯誤代號；Cloudflare 與 Google 那一側是否保存問題內容。
- **未確認：** 縮小版對其他題目的影響（只量了第 1、25 題，第 1 題因 api_overloaded 無法比較）；上述未回報項目。

### 17.19 個資處理改成「偵測後確認」（2026-12-07，已部署，見部署 F）

**起因（講師建議）：** 把「偵測到就擋下」改成「偵測到後反問使用者，使用者認為安全或堅持送出就放行」，像 Agent 的 Auto Mode：辨認，不是擋。

**決定（乙案）：** 信用卡號與身分證字號仍一律擋下（沿用 `unavailable` 卡與 `personal_data_blocked`）；電子郵件、台灣手機、學號關鍵字回確認卡，使用者確認後放行。

- **API：** 請求可帶選填布林欄位 `confirm_personal_data`；只接受 `true`／`false`，其他型別回 400 `bad_confirm`。欄位只在該次請求中讀取，不傳給模型、不進計數器與紀錄、不保存。確認請求仍通過每分鐘限流、本文大小、階段必選與長度驗證。沒命中卻帶 `true`：忽略。
- **卡片：** 新增卡片類型 `confirm_personal_data`（`message`、`edit_label`、`confirm_label`；標籤在卡片裡，不動 `/api/meta` 的 UI 文字）。舊前端（沒有更新）會把它當警示卡顯示 `message`，只是沒有按鈕。
- **前端：** 只在頁面記憶體（函式參數與閉包）保留原問題；不用任何儲存空間；新的畫面函式在「防護 5」區塊內；不用 `innerHTML`、不用 inline handler。
- **計次：** 偵測請求不扣每日次數、不呼叫模型；確認後的請求照常扣每日次數、呼叫模型。兩個請求**都**算每分鐘次數：每人每分鐘上限 3 次（2026-12-28 起調高為 6 次），所以被偵測到的一題會用掉 2 次（決定：不調整限額，只在文件寫明這個代價）。
- **紀錄：** 新增 `personal_data_confirm_needed`、`personal_data_confirmed`（步驟都是 `request_check`）；`personal_data_blocked` 只用於一律擋下的類型。只有固定代號，不含內容。
- **取捨：**
  - 一律擋下的兩種（卡號、身分證字號）有檢查碼，誤判很少，放行的後果最重，所以不給確認選項。（推測：誤判很少是依檢查碼的性質，沒有用真實資料量測；未確認。）
  - 信箱、手機、學號可能出於正當理由，所以可確認。（推測，未確認。）
  - 與講師「辨認，不是擋」的方向不完全一致：卡號與身分證字號仍然擋；兩種擋下卡片的文字不同，等於透露「命中的是一律擋下的那一級」，但不透露內容。
  - 副作用：「學號為：A123456789」這類關鍵字後面接檢查碼正確的身分證格式，會被當成身分證字號而一律擋下。
- **如實寫明：** 確認放行後，信箱、手機、學號會**原樣送到 Google**；這是提醒與確認，不是阻擋，**不得寫成「已防住個資」**。限制不變：無法偵測姓名與地址、不處理市話與居留證、無法防止刻意閃避、本機版沒有這項檢查、Cloudflare 與 Google 那一側的紀錄不在我們控制內。
- **未確認：** 瀏覽器實際互動（確認卡、兩個按鈕、修改問題、仍要送出）尚待使用者手動確認；學生是否會理解確認卡的文字；每分鐘 3 次的限額下（2026-12-28 起為 6 次），被偵測到的學生體驗。
- **部署與驗證（已部署，見 `docs/deployment.md` 12.8 部署 F，Version ID fb43dcea-0649-4a0f-8d32-749e0f480787，commit 4fec63a）：** 部署後驗證（2026-12-07，使用者回報，用假資料，單次觀察）：信箱問題出現確認卡，`wrangler tail` 顯示 `personal_data_confirm_needed`；按「仍要送出」後放行，tail 顯示 `personal_data_confirmed`；身分證字號被擋下，tail 顯示 `personal_data_blocked`。離校一般問題：三次提問（22:30、22:32、22:38）都得到 `api_overloaded`（503），一般問題的回答結果未確認；這三次沒有出現任何個資相關代號。這是使用者回報的單次觀察。**未回報／未確認：** 被擋或僅偵測的請求是否沒有扣每日次數（本次沒有實測）；確認放行後原問題是否只出現在送給模型的 prompt、不出現在其他地方（以測試為依據，線上未實測）；舊的快取前端是否只顯示文字而沒有按鈕；Cloudflare 與 Google 那一側是否保存問題內容；離校一般問題在部署 F 之後是否能正常回答（本次因 `api_overloaded` 無法確認，待補測）。

### 17.20 選文件（語意分析表）：階段 1 資料與建置檢查（2026-12-07，進行中，尚未接上 Worker）

**起因（講師建議）：** 不要每次把整個階段的文件（口試前約 2.7 萬字）都放進 prompt，而是先讀每份文件的語意分析表，知道方向，再只載入需要的文件。決定採自建的語意分析表，不使用外部 embedding 服務（文件只有 13 份，也不想多一個接收使用者問題的第三方）。

**決定（方案乙）：** 永遠先選文件，候選範圍限於該階段的文件（現有 `selectDocuments(stage)` 的結果）；第一次呼叫只輸入問題與分析表、輸出固定清單內的文件 id；選文件失敗或輸出無效時，退回現有「該階段全部放入」流程（**等同多一次呼叫**，不寫成「不算重試」）；開關 `DOC_SELECTION` 預設 `off`，打開時全站每分鐘上限調為 7（關閉時維持 8）。這些在階段 2 實作。

**階段 1（已完成，待人工審核）：**
- 檔頭新欄位 `summary`、`topics`、`example_questions`、`not_for`；13 份公開文件已填入初稿，**初稿由 AI 擬、人工審核**（審核狀態：**待重審**（2026-12-09 依整體覆蓋檢查補表後，需重新審核；原「已審核（2026-12-08）」只涵蓋補表前的內容）；系辦 2026-12-08 回覆：在職專班使用相同學位考試表格（已納入）、運籌所沒有博士班；碩士班國際組修業要點已取得英文版，因字數上限與英文出處驗證問題尚未納入文件庫，列為限制與未來工作）。初稿只依 `library/` 的公開文件擬，沒有讀 `raw_docs/`。
- **2026-12-09 依整體覆蓋檢查所做的修正（補語意分析表 topics；補表後需重審，補表後尚未重新評測）：** 逐份對照 `library/` 13 份公開文件的正文與檔頭，把「正文有、但 summary 和 topics 都沒反映」的主題補進 topics（共 12 份文件、新增 81 個詞；`program-and-process-note` 無缺漏，未動）。每個新增詞都對照過該文件正文的對應行，正文沒有的不加。summary、`example_questions`、`not_for` 一律未動。topics 上限由 12 改為 24（`worker/scripts/routing.ts` 的 `topicsMax`；`docs/architecture.md` 同步；新增「剛好 24 項通過、25 項報錯」兩條測試，只改既有「3 到 12 項」兩處錯誤訊息字串）。**階段 3、階段 4 的評測數字都是補表前的，補表後尚未重新評測，選文件效果未驗證；topics 變多對選文件的影響未知（只是推測它可能影響區分度）。** 初稿由 AI 擬、人工審核。
- **2026-12-11 選文件前加班別判斷（尚未評測）：** 只有問題文字明確指定班別才做選文件，其餘退回該階段全部放入、不多呼叫（`worker/src/class-gate.ts`；`ask()` 的 `classGate`，正式流程固定打開，仍受 `DOC_SELECTION` 控制）。算指定班別：企管碩士班、企管系碩士班、在職專班、碩專、在職班、運籌、博士班、博士生、博班、PhD；「國際組」要和「碩士班」「企管」（或前述班別詞）一起出現。不算：單獨的碩士、碩士班、企管、企管系、研究生、一般組、國際組。清單由使用者定案，不依題庫分類結果增減。同日再新增「企管系的碩士班」「企管系碩士」，比對前並去掉英文句點（讓 Ph.D、Ph.D. 也算博士班）；這次新增依班別的口語叫法決定，是在看任何分類結果之前。「企管所碩士班」「碩士國際組」維持不算。`GLOBAL_LIMITER` 打開時仍須為 7（最壞情況仍是每題兩次）。上線後沒有紀錄代號可看出走哪一邊。
- `build:library` 新增檢查（`worker/scripts/routing.ts`）：欄位型別與長度、不可含 `<` `>` 與控制字元、同一份文件內不重複、整張表字數上限 6000、`example_questions` 與 `eval/questions.json` 的每一題不得相同或相近（正規化後相同、完整包含且 8 字以上、或字元二連詞 Dice 係數 0.6 以上）；不同文件之間很像只警告。題庫檔壞掉會讓建置失敗。目前整張表約 2,200 字。
- 產出 `worker/src/generated/routing.ts`（只含公開文件）；沒有任何文件寫分析表欄位時產出空表，不讀題庫檔，舊的文件庫與測試用文件庫行為不變。
- **放寬了「不認得的欄位」檢查：** `worker/scripts/library.ts` 與本機版 `src/sop_agent/library.py` 都只多認得這四個欄位名稱（拼錯仍報錯，例如 `summery`）；兩邊都不把它們放進文件資料。Python 的檢查只有「認得並忽略」，內容的檢查只在 Worker 版的建置。
- 不檢查 `eval/holdout.json`：example_questions 只與 `eval/questions.json` 比對（依指示）。
- `expected_docs` 由使用者與夥伴逐題確認；`confirmed` 沒有被修改。
- **未確認：** 分析表內容是否能讓模型選對文件（階段 3 評測）；相似度門檻 0.6 是依我們草稿的實際結果訂的，不是依大量資料訂的。

**階段 2（Worker 選文件模組，2026-12-08，已實作、尚未部署、尚未評測）：**
- **開關：** 環境變數 `DOC_SELECTION`，只認 `"on"`（去掉前後空白、不分大小寫）；沒寫、空字串、寫錯一律關閉。預設關閉；**正式的 `wrangler.jsonc` 沒有寫這個變數**，所以目前行為與部署 F 完全相同。關閉時完全不碰選文件的程式，既有測試的預期值一個都沒改。
- **流程（方案乙）：** `selectDocuments(階段)` 之後，若開關打開而且模型已接上，先做一次選文件呼叫：只送「問題、階段、該階段候選文件的分析表」，**不含文件本文**；輸出 `{"doc_ids": [...]}`，最多 3 份（已於階段 4 改為 4 份）；結構化輸出的 schema 把每個 id 限制在候選清單內（enum）。Worker 另外嚴格驗證（zod strictObject，只有 `doc_ids` 一個欄位、1 到 3 個（已於階段 4 改為 1 到 4 個）、都在候選裡、不重複），**不做任何修補**（不剝程式碼圍欄、不去重複、不丟掉不在候選裡的 id）。通過才只把選中的文件（依候選原本順序）放進回答用的 prompt。候選只有 1 份時不呼叫選文件。
- **失敗一律退回現有流程：** 選文件失敗或輸出無效時，退回「該階段全部放入」。**這等同這個問題多一次呼叫**（先呼叫選文件，再照舊呼叫回答），不是「不算重試」。選文件呼叫本身不重試（每次最多一次）。分析表是空的、或候選缺分析表時，不呼叫選文件，直接退回。
- **同一個客戶端：** 選文件與回答用同一個 `ModelClient`（同一個 `GeminiClient`、同一個網路函式），`gemini-client.ts` 仍然只有一處呼叫 `send`，沒有第二個對外送出點。`ModelRequest` 多了三個選填欄位：`output_schema`（選文件的 schema）、`token_limit`（輸出上限，只能比預設小）、`timeout_ms`（逾時，只能比預設短）。選文件用 256 與 15 秒（回答用 4096 與 60 秒）；沒給這三個欄位時請求與以前完全相同。思考等級沿用 `low`（**未確認**：256 個 token 含思考，`low` 是否夠用、是否有更低的等級可用，要在階段 3 實測；不夠用時會被截斷，記 `max_tokens` 並退回）。
- **紀錄：** 新增步驟 `select_call`；新增代號 `select_invalid`（輸出不合格）、`select_fallback`（退回）。選文件呼叫本身失敗時沿用模型失敗代號（例如 `api_overloaded`、`timeout`、`safety_blocked`）、被截斷記 `max_tokens`，步驟都是 `select_call`，之後再加一筆 `select_fallback`。成功時沒有任何紀錄。紀錄仍只有時間、代號、步驟。
- **防護 3：** 選文件的 prompt 是固定規則加固定區塊（`<routing_table>`、`<entry>`、`<student_stage>`、`<student_question>`）；問題與分析表內容先經 `neutralizeForSelection`（回答用的 `neutralize` 加上 `routing_table`、`entry` 兩個標記），區塊不會被問題或分析表裡的標記關閉；系統提示明說區塊內都是資料。有對應測試。
- **全站每分鐘上限：** 打開時每個問題送兩次 Gemini 呼叫，原本的 8 × 2 = 16 會超過免費層每分鐘 15 次，所以**打開時全站每分鐘上限調為 7**（7 × 2 = 14）；關閉時維持 8。每分鐘限制與每日次數仍然**每個問題各計一次**（在 `ask()` 之前），不因為兩次呼叫而重複計。限流是 `wrangler.jsonc` 的部署設定，程式在執行時無法改它，所以由 `npm run check:config`（`scripts/check-deploy-config.ts`）檢查：`DOC_SELECTION` 是 `"on"` 時，`GLOBAL_LIMITER` 的 `limit` 必須是 7，否則部署前檢查失敗；值只能是 `"on"` 或 `"off"`。關閉或沒寫時不檢查這一項。**要打開開關時，需要同時改 `wrangler.jsonc`（加 `"DOC_SELECTION": "on"`，並把 `GLOBAL_LIMITER` 的 limit 改成 7），而且 `test/no-fake-switch.test.ts` 裡「vars 只有允許的鍵」的清單與 `test/ratelimit-config.test.ts` 裡寫死的 8 都要隨之更新；這幾處是打開開關時才會碰到的既有預期值，這次沒有動。**
- **未確認：** 選文件的 prompt 措辭與分析表能否讓模型選對文件（階段 3 評測）；`low` 思考等級加 256 token 是否夠用；選文件失敗退回的實際比例；503 與選文件的關聯（每個問題兩次呼叫是否讓 503 更常出現）；未指定班別的一般問題是否因此能同時選到博士班與碩士班的文件（見 `docs/real-library-checks.md` 已知現象）。
- **資料處理：** 開關打開時，同一個問題會送到 Google **兩次**（選文件一次、回答一次）；兩次都包含問題原文，確認放行的個資也一樣。見 `docs/data-handling.md`。
- **階段 3（選文件評測腳本，2026-12-08，已實作並有離線測試；尚未實跑）：** `worker/scripts/measure-selection.ts` 與 `selection-lib.ts`，用法與指標定義見 `docs/prompt-eval.md` 第 9 節。只用 `eval/questions.json`，不讀保留驗證題庫；只計 `confirmed: true`；輸出只有數字、固定代號、題號與文件 id。乾跑是預設；呼叫總次數預設上限 100，超過要同時 `--yes` 與明確的 `--max-calls`，絕對上限 400；間隔預設 15 秒（每次呼叫之間）。
  - **呼叫次數估算（題庫 32 題全部確認、每題每輪）：** `--select-only` 每題 1 次，32 題 1 輪共 32 次；`--e2e` 每題 3 次（關閉 1 次、打開 2 次），32 題 1 輪共 96 次，3 輪 288 次。1 輪 e2e 在 15 秒間隔下約 24 分鐘，當時記的每日 500 次的 19%（若改以 2026-12-28 更正的 300 次計，約 32%）；選文件失敗退回時次數相同。這是由題數與規則算出的估計，不是實測。
  - **評測還缺的：** 題數少且有 6 題屬同一 group；沒指定班別的題不多，而且「未指定」是暫定的關鍵字判定；沒有量回答品質（`key_facts`）；分析表與題庫是同一批人看過，保留驗證題庫要留到最後；503 與兩次呼叫的關聯、`low` 思考等級加 256 個 token 是否夠用，要看第一次實跑的 `max_tokens` 與失敗代號。
- **階段 4（選文件 prompt 規則修改，2026-12-08，已改程式與離線測試；尚未實跑、尚未部署）：** 起因是階段 3 的 tune 題觀察（見 `docs/prompt-eval.md` 9.1）：沒說班別的題，模型常只挑一個班別的文件。**這是依 tune 題的單次觀察做的修改，不是依 holdout 驗證過的結果。**
  - **上限由 3 份改為 4 份**（`MAX_SELECTED_DOCS`）：同時是 prompt 的「最多 4 份」、schema 的 `maxItems`、驗證的上限。**超過 4 份仍是 `select_invalid`，退回該階段全部放入（等同多一次呼叫），沒有任何優先順序或修補。**本節上面階段 1 到 3 寫的「最多 3 份」以此為準。
  - **規則改寫：** 原本藏在 `not_for` 那一條第二句的「學生沒有說自己是哪個班別時，各班別的相關文件都可以挑」（許可式），獨立成第 5 條「班別的處理」，寫成指令，分三種情況：問題已指名班別時只挑適用該班別的文件；沒說班別而各班別規定或表格可能不同（例如修業規定、學位考試表格與離校流程）時，每個班別各挑一份處理這個主題的文件；問題不涉及班別差異（例如論文上傳操作、聯絡窗口、系統公告）時不要因為班別不同而多挑。原第 5 條「不要回答問題…」順延為第 6 條。規則只用類別當例子，**不放調整用題庫的具體措辭**（測試檢查）。
  - **班別多於上限時不訂優先順序**，由模型決定（使用者決定）。
  - **沒有動：** 分析表（`library/` 檔頭）、其他程式、`eval/questions.json`（t-29d 的 expected_docs 由使用者自己改）。
  - **預期的風險（未驗證）：** 問題沒說班別時可能選到較多份，拉高回答 prompt 的字數與 token，也可能降低精確；「各班別規定可能不同」要靠模型判斷，不分班別的題可能被多挑。口試前最壞情況 4 份約 21,754 字（全放入 27,682 字），是理論值，實際平均遠低於此。
  - **評測腳本的「選滿上限」：** 階段 4 的 prompt 修改當時，`selection-lib.ts` 的判斷寫死為 3 份；之後已改成跟 `MAX_SELECTED_DOCS` 走（目前 4 份），輸出欄位 `expected_ge3` 改名為 `expected_ge_cap`（expected 數量達到上限的題號）。在改之前跑出來的 `[選滿上限]` 數字（階段 3 的實測）是以 3 份計的，不能和之後的數字直接比較。
  - **驗證方式（建議，未做）：** 在 tune 題上改過的措辭，在這幾題上的結果是樂觀的；要驗證需要使用者另備、我不讀的 holdout 題，先量目前版本當基準線，再量新版本，每個版本只在 holdout 跑一次；樣本小，小差距不是證據。
- **2026-12-12 決定：** DOC_SELECTION 維持關閉；班別判斷與語意分析表已隨部署 G 進入正式版本但休眠；若日後要開啟，需改 wrangler.jsonc（GLOBAL_LIMITER 7）、調整兩個測試預期值、再部署並在正式環境測試。
  理由：寫班別的題目才會用到選文件；實際可省字的比例有限；示範時多一次模型呼叫會增加 503 與延遲的風險；觀眾看不到差別。選文件在正式環境沒有測過，這不是「已驗證選文件」。
