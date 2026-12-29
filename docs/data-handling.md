# 資料處理說明（Worker 版）

> 適用範圍：本 branch（`cloudflare-backend`）的 Worker 版：瀏覽器 → Cloudflare Worker → Google Gemini API。
> 本機版（`main`，`claude -p`）不在這份說明範圍內；它的資料流見 `docs/architecture.md` 第 4 節的「本機版」段落。
> 查閱日期：**2026-11-18**。官方頁面會改版，**換成真實文件、或要提供給更多人之前，必須重新查閱**。

## 標記方式

- **【官方】**：Google 或 Cloudflare 的條款、文件所寫，每一條都附網址與查閱日期（見第 9 節的查閱記錄表）。
- **【設計】**：我們自己的程式與設定的行為，來源是程式與測試（附檔名），不是外部頁面。
- **【未確認】**：官方頁面讀不到，或寫得不夠清楚。**不拿記憶或推測補上**，只寫出已確認的部分。

不要在這份文件、commit 訊息或任何紀錄裡放金鑰、學生的問題原文或模型的回答內容。

## 1. 學生在頁面上看到的提示

輸入框旁固定顯示（由 Worker 的 `/api/meta` 提供，文字在 `worker/src/cards.ts` 的 `PRIVACY_HINT`；本機版沒有這個欄位，所以不顯示）：

> 請勿輸入姓名、學號、電話等個人資料（含地址、身分證、居留證、護照號碼）。系統只會偵測部分格式，姓名與地址偵測不到，請自行留意。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。

（2026-12-28 隨「擴大個資偵測」改成這個版本，**尚未部署**；線上目前仍是舊版：「請勿輸入姓名、學號、電話等個人資料。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。」）

（畫面上不寫「免費額度」，因為使用者看得到的文字要像產品；內部依據仍是目前使用 Gemini 免費層，見第 7 節。）

這句話的依據是第 7 節的官方條款；它是提醒，**不能防止學生自己把個資打進問題裡**，所以才要求不要輸入。送出前另有一道只檢查特定格式的攔截，見下一節（1.1），範圍很有限。

## 1.1 送出前的個資檢查與確認（盡力而為，2026-12-06 新增；2026-12-07 改成部分類型可確認放行）

**重要：這是提醒與確認，不是保證。不得寫成或說成「已防住個資」。**

**確認放行後，信箱、手機、學號會原樣送到 Google。** 只有信用卡號與身分證字號一律擋下。

**部署狀態：** 2026-12-07 的「偵測後確認」已部署（部署 F，見 `docs/deployment.md` 12.8）；部署 E（2026-12-06）是所有類型一律擋下的版本。

- **檢查什麼：** 問題文字在送給 Google 之前，Worker 用固定規則找出幾種格式明確的個人資料：
  - 電子郵件（系辦公開的信箱，即 `data/contact.json` 裡已有的，不算）：**可確認放行**。
  - 台灣手機號碼（`09xx` 加 6 位數字，或國碼 886；允許空白、`-`、`.` 分隔）：**可確認放行**。
  - 身分證字號（1 個英文字母、性別碼 1 或 2、8 位數字，並驗算檢查碼）：**一律擋下**。
  - 信用卡號（13 到 19 位數字，並做 Luhn 檢查）：**一律擋下**。
  - 學號關鍵字版：只在出現「學號」或 student ID（不分大小寫），後面隔一小段連接詞（空白、冒號含全形冒號、「是」「為」，最多 4 個字元）、緊跟 7 位以上英數字，且至少有一個數字時才算。**不做格式判斷**（東華學號的格式未確認）。**可確認放行**；但關鍵字後面若是檢查碼正確的身分證格式（例如 `A123456789`），會被當成身分證字號而一律擋下。
  - 市話（**2026-12-28 新增，尚未部署**）：區碼（02 到 08 開頭，2 碼或 3 碼）後面**必須有分隔**（空白、`-`、`.` 或括號），區碼加號碼剛好 9 或 10 位；也接受國碼 886 的寫法。沒有分隔的連續數字不算（避免把文件字號當成電話），0800 免付費電話不算。系辦的公開電話（`data/contact.json` 的 `phones`，只比對數字）不算。**可確認放行**。
  - 居留證格式（**2026-12-28 新增，尚未部署**）：新式為 1 個字母、第二碼 8 或 9、8 位數字；舊式為 2 個字母（第二個是 A 到 D）加 8 位數字。**沒有檢查碼**（演算法未確認），格式是依記憶寫的，官方來源**未確認**，所以只能**可確認放行**，不一律擋下。
  - 護照關鍵字版（**2026-12-28 新增，尚未部署**）：只在出現「護照」「護照號碼」或 passport（可接 no、number）後面，隔一小段連接詞（空白、冒號、「是」「為」、`#`，最多 4 個字元）、緊跟 6 到 9 位英數字且至少有一個數字時才算；像 YYYYMMDD 的 8 位數字視為日期，不算。**不偵測單獨的數字**（與學號等無法區分）。**可確認放行**。
  - 檢查前先做全形轉半形（NFKC）並移除零寬字元。
- **放在哪裡、命中時：** 流程是每分鐘限流 → 本文 → 輸入驗證 → **個資檢查** → 每日計次 → 模型。
  - **可確認放行的類型（信箱、手機、學號）：** 第一次請求回一張**確認卡**（新的卡片類型 `confirm_personal_data`，固定文字，不回顯輸入、不說明是哪一種），有兩個按鈕「修改問題」「仍要送出」。這一次**不扣每日次數、不呼叫模型**，紀錄只有固定代號 `personal_data_confirm_needed`（步驟 `request_check`）。學生按「仍要送出」時，前端用同一個問題與階段重送，請求多帶布林欄位 `confirm_personal_data: true`（非布林值回 400 `bad_confirm`）；這一次請求仍通過所有限流與輸入驗證，照常扣每日次數、呼叫模型，紀錄 `personal_data_confirmed`。確認欄位只對那一次請求有效，不保存、不傳給模型。**這是提醒與確認，不是阻擋：確認後問題裡的個資會原樣送到 Google。**
  - **一律擋下的類型（身分證字號、信用卡號）：** 沿用 `unavailable` 卡片類型，固定文字「你的問題看起來含有身分證字號或卡號，所以沒有送出，也無法確認後送出。請刪除這些資料後重新提問。」，不回顯輸入；紀錄 `personal_data_blocked`；不扣每日次數、不呼叫模型；帶 `confirm_personal_data: true` 也一樣擋下。
  - 同時命中兩種時，取較嚴格的一律擋下。
  - **每分鐘次數的代價：** 每個請求都先過每分鐘限流（每人 6 次／60 秒，2026-12-28 由 3 調高）。被偵測到的一題要送兩次請求（偵測一次、確認一次），**會用掉每分鐘 2 次**；一分鐘內（調高前上限 3 次時）只剩 1 次可用，調高為 6 次後剩 4 次。一律擋下的請求也算 1 次。
  - 前端只在頁面記憶體保留原問題（不用 localStorage、sessionStorage、cookie、indexedDB）；按鈕按過一次就失效；「修改問題」會把原問題放回輸入框。
  【設計】`worker/src/pii-check.ts`（分級函式 `classifyPersonalData`）、`worker/src/handler.ts`、`worker/src/ask.ts`、`worker/src/cards.ts`、`web/app.js`；測試 `worker/test/pii-check.test.ts`、`worker/test/personal-data.test.ts`、`tests/test_web_static.py`。
- **system prompt 第 11 條（已採用縮小版）：** 「11. 學生的問題可能含有個人資料，不要在 answer 或任何欄位重複這些資料。」Worker 與本機版逐字相同；不含「引用」，也沒有「回 out_of_scope」。它只是對模型的請求，**不是保證**；主要防護是 Worker 端的送出前檢查（本節上方）。
- **限制（如實寫明）：**
  1. **只檢查上面列的特定格式。**
  2. **無法偵測姓名與地址。**
  3. **市話、居留證、護照（2026-12-28 新增，尚未部署）只請使用者確認，不擋下。** 市話沒有檢查碼，所以只認「區碼後有分隔」的寫法，沒有分隔的連續數字偵測不到；居留證沒有檢查碼（演算法未確認，格式依記憶、官方來源未確認）；護照只在關鍵字後面才偵測，沒有寫關鍵字的護照號碼偵測不到。
     - **已知的誤判（接受，不處理）：** ① 圖書館文件裡不在 `data/contact.json` 的電話（例如教務處櫃台 `03-890-6112` 到 `6116`）會被當成市話，出現確認卡；不另外維護第二份清單。② 10 位數字的文件字號若以 09 開頭（例如「教育部台高(二)字第 0980040687 號」）會被當成手機（這是原本就有的行為，測試已記錄現況）。③ 長得像市話的其他格式（例如 `03-2026-1205`）也會被偵測。誤判都只是出現確認卡，可以按「仍要送出」。
  4. **無法防止刻意閃避**，例如把數字拆開、夾雜文字、用文字描述。
  5. **學號關鍵字版：** 關鍵字（「學號」或 student ID）與英數字之間只允許空白、冒號、「是」「為」，最多 4 個字元（例如「我的學號是 410123456」「學號為：A123456789」會被擋）；連接詞更長或換成別的字、沒有關鍵字的學號、後面不足 7 位英數字（或沒有數字）的寫法都不會被擋。
  6. **prompt 條文不是保證。** 沒被規則擋下、或確認放行的個資仍會送到 Google，模型也可能重複該資料。
  7. **本機版（Python，`claude -p`）沒有這項檢查。**
  8. **前端沒有做偵測**（偵測在 Worker 端，前端只負責畫確認卡與按鈕）；輸入框旁的提示文字（第 1 節）仍是主要的提醒。
  9. **Cloudflare 與 Google 那一側的紀錄不在我們控制內**（見第 6、7 節）。請求本文必然先經過 Cloudflare 才到 Worker，所以這項檢查保護的是「送給 Google 之前」，不是「送給 Cloudflare 之前」。
  10. 被擋下或等待確認的問題仍會留在學生當下畫面的歷史紀錄上（只在瀏覽器畫面，重新整理即消失）。
  11. **確認放行後沒有任何保護：** 信箱、手機、學號會原樣送到 Google（免費層內容可能被用於改進產品或由人工審閱，見第 7 節）；使用者自己負責決定。
- **已確認的觀察（2026-12-06，在這次修改之前）：** 使用者以明顯是假的信箱、電話、學號、身分證字號各問一題（共四題），四題都沒有被擋，答案中也沒有重複出現該資料。當時沒有個資檢查，也沒有 prompt 第 11 條。**這只是四次觀察，不代表模型一定不會重複。**
- **部署後的觀察（2026-12-06，部署 E，使用者回報，用明顯是假的資料）：** 信箱、電話、學號、身分證字號四種各問一題，四題都被擋下，畫面顯示固定提示，沒有重複輸入的內容。**這是單次觀察，不代表一定擋得住；**被擋的請求在 `wrangler tail` 的紀錄、是否沒有扣每日次數、Cloudflare 與 Google 那一側是否保存問題內容，都未回報或未確認。
- **部署後的觀察（2026-12-07，部署 F，使用者回報，用假資料，單次觀察）：** 信箱問題出現確認卡，`wrangler tail` 顯示 `personal_data_confirm_needed`；按「仍要送出」後放行，tail 顯示 `personal_data_confirmed`；身分證字號被擋下，tail 顯示 `personal_data_blocked`。離校一般問題：三次提問（22:30、22:32、22:38）都得到 `api_overloaded`（503），一般問題的回答結果未確認；這三次沒有出現任何個資相關代號。 **確認放行後，信箱、手機、學號會原樣送到 Google**；這是提醒與確認，不是阻擋，單次觀察不代表一定擋得住或一定放行正確。未回報／未確認：被擋或僅偵測的請求是否沒有扣每日次數（本次沒有實測）；確認放行後原問題是否只出現在送給模型的 prompt、不出現在其他地方（以測試為依據，線上未實測）；舊的快取前端是否只顯示文字而沒有按鈕；Cloudflare 與 Google 那一側是否保存問題內容；離校一般問題在部署 F 之後是否能正常回答（本次因 `api_overloaded` 無法確認，待補測）。
- **量測觀察（system prompt 第 11 條）：** 本機量測（2026-12-06）：**第 25 題**（口試前，運籌所畢業學分，預期 not_in_documents）：沒有第 11 條共 8 次全是 not_in_documents（昨晚 3 次、今晚 5 次）；完整版第 11 條 6 次中 4 次 out_of_scope、2 次 not_in_documents；縮小版 5 次中 1 次 out_of_scope、4 次 not_in_documents。**第 1 題**（預期 answered）：沒有第 11 條 5 次中 3 次 verify_failed、2 次 answered（本來就偏高，與第 11 條無關）；完整版 6 次中 4 次 verify_failed；縮小版 5 次中 3 次 api_overloaded、2 次 answered，無法比較。**未確認與限制：**樣本小，無法確定縮小版對行為完全沒有影響；完整版補丁因為使第 25 題偏向 out_of_scope 而未採用，其中「引用」與「回 out_of_scope」兩處是最可能的原因（推測，未確認）；prompt 條文只是對模型的請求，不是保證；Worker 端的送出前檢查才是主要防護。

## 2. 資料怎麼走

```text
學生的瀏覽器
  → Cloudflare Access（只放行名單內的信箱；名單只存在 Access 後台，不在 repo）
  → Cloudflare Worker（Host／Origin 檢查、次數限制、輸入驗證、選文件、組 prompt）
  → Google Gemini API（Interactions，免費額度）
  → Worker（格式檢查、出處驗證；沒過就改成「查不到」）
  → 學生的瀏覽器（只含純文字的卡片 JSON）
```

【設計】`worker/src/handler.ts`、`worker/src/ask.ts`、`worker/src/gemini-client.ts`。

## 3. 會送到 Google 的資料

每一次提問，Worker 送出**一個**請求給 Google（不自動重試），內容是：

> **選文件開關打開時（`DOC_SELECTION=on`，預設關閉，目前正式環境沒有打開）：問題有明確指定班別時，同一個問題會送到 Google 兩次；沒指定或判斷不出來時仍只送一次（放該階段全部文件）。** 班別判斷在 Worker 內用固定關鍵字比對完成（`worker/src/class-gate.ts`），不多送任何資料。 第一次是選文件：送「固定的選文件規則、學生輸入的問題**原文**、階段名稱、該階段候選文件的語意分析表（標題、摘要、關鍵詞、問題範例、不適用對象；不含文件本文）」，輸出上限 256、逾時 15 秒；第二次才是下面這個表的內容（只含選中的文件，選文件失敗時是該階段全部文件）。兩次都帶問題原文，所以學生打進去的任何內容、以及確認放行的信箱、手機、學號，都會原樣送到 Google 兩次，Google 那一側可能因此保存兩筆（第 7、11 節的未確認事項同樣適用）。選文件失敗退回時同樣是兩次呼叫（選文件一次、回答一次）。兩次用同一個金鑰與同一個網路函式，沒有其他對外連線。關閉時只有下面的一次。見 `docs/cloudflare-plan.md` 17.20。

| 內容 | 說明 |
|---|---|
| 規則文字 | 固定的系統提示（`worker/src/prompt.ts`），告訴模型只能依文件回答、引用要逐字、區塊內都是資料 |
| 選出的文件全文 | 依學生選的階段挑出的**公開**文件（`public: true`），包含文件代號、標題、版本日期與內文 |
| 階段名稱 | 學生選的階段；沒選就是「（未指定）」 |
| 學生輸入的問題 | 問題文字本身；**學生自己打進去的任何內容都會一起送出**（只有第 1.1 節列的幾種特定格式會在送出前被擋下或要求確認，姓名、地址等不會；確認放行的內容會原樣送出） |
| 固定參數 | 模型名稱、輸出上限（4096）、思考等級（`low`）、回應格式（JSON schema）、`store: false` |
| 金鑰 | 放在 `x-goog-api-key` 請求標頭，**只用於驗證身分**；不屬於上面任何一項內容（見第 4 節） |

【設計】`worker/src/gemini-client.ts` 的 `buildRequestBody`、`worker/src/prompt.ts` 的 `buildPrompt`；
測試 `worker/test/gemini-request.test.ts` 攔截實際送出的內容，遞迴確認沒有任何不該送的欄位（工具、搜尋、檔案等）。

## 4. 不會送到 Google 的資料

- **個人身分與連線資訊：** 學生的信箱（Cloudflare Access 的身分）、IP 位址、Cookie、`Host`／`Origin` 標頭、Access 的 token，都不會放進請求。
  信箱只用來算兩種鍵：每分鐘次數限制的鍵（SHA-256 雜湊，不落地，只留在 Cloudflare 的次數限制機制裡），以及每日計數的鍵（HMAC-SHA256 加鹽雜湊，**會被存起來**，見第 5 節）。原始信箱不會存。【設計】`worker/src/ratelimit.ts`、`worker/src/daily-count.ts`、`worker/test/ratelimit-body.test.ts`、`worker/test/daily-count.test.ts`。
- **不公開的文件：** `public: false` 的文件在打包時就被排除，不會進 Worker，也不可能被送出；`raw_docs/` 不是打包的輸入。【設計】`worker/scripts/build-library.ts`、`worker/test/bundle-dry-run.test.ts`、`worker/test/bundle-production.test.ts`。
- **紀錄內容：** 我們自己的紀錄不會送出，Google 也看不到。
- **聯絡方式：** 只用來在畫面上顯示，不在 prompt 裡。
- **金鑰不會出現在：** 問題、prompt、模型的回應、畫面、API 回應、紀錄、錯誤訊息、repo。金鑰只放兩處：本機的 `worker/.dev.vars`（被 git 忽略）與 Cloudflare Worker 的 secret。
  【設計】`worker/test/gemini-key-sentinel.test.ts` 用一把假的金鑰，在 23 種情境（成功、各種 HTTP 錯誤、例外、本文中途出錯…）確認它只出現在送給 Google 的 `x-goog-api-key` 標頭；
  `worker/test/no-secrets.test.ts` 掃描 repo 沒有金鑰樣式。

## 5. 我們自己保存什麼

- **不保存學生的問題、階段、回答或個人資料。** 沒有資料庫、沒有 KV、沒有檔案；瀏覽器端也不存任何東西（沒有 localStorage、Cookie）；重新整理頁面就清空。**唯一例外是下一條的每日計數**，它只有雜湊、次數、日期。
  【設計】`worker/wrangler.jsonc` 沒有任何 KV、D1、R2 等儲存綁定（只有靜態檔、次數限制，以及下一條的每日計數用的 Durable Object）；`tests/test_web_static.py` 有「前端不存任何東西」的檢查；`worker/test/daily-count.test.ts` 確認設定檔沒有 KV、D1、R2、queues、vectorize。
- **每日計數（唯一會保存的東西）：只存雜湊、次數、日期，兩天後刪除。** 為了限制每人每日 30 次、全站每日 120 次（2026-12-29 由 200 調降），Worker 在一個 Durable Object（SQLite 儲存）裡存一張表 `daily(day, k, n)`：
  - `day`：台灣時間的日期（`2026-11-23` 這種格式）。
  - `k`：使用者信箱的 **HMAC-SHA256 雜湊**（64 個十六進位字元），或固定字串 `global`（全站計數）。鹽值是 Worker secret `DAILY_COUNTER_SALT`（至少 16 字元，由使用者自己填，不進 repo）。加鹽是因為這個值會被存起來，校內信箱的格式固定、可以被猜；不加鹽的雜湊可以用字典反推。信箱先轉小寫、去頭尾空白。
  - `n`：當天的次數。
  - **不存**信箱、問題、階段、回答、IP、時間戳記。沒有設鹽值（或少於 16 字元）時整個每日計數拒絕運作，學生看到「現在無法回答」，紀錄記 `config_missing`。
  - **兩天後刪除：** 每次計數時自動刪掉比昨天更早的列，所以最多只留今天與昨天兩天。
  - 達上限時學生看到「今天的提問次數已用完，請明天再試，或直接洽系辦。」，紀錄只有固定代號 `daily_limit_user`／`daily_limit_global`。
  【設計】`worker/src/daily-count.ts`、`worker/src/daily-counter-do.ts`、`worker/test/daily-count.test.ts`（用真的 SQLite 確認儲存的列只有日期、雜湊或 `global`、次數三欄，找不到信箱與問題；日界線；兩天後刪除）。
  【官方】Durable Object 免費方案可用，但只限 SQLite 儲存後端（見第 9 節 C4）。
  **【未確認】Cloudflare 那一側對 Durable Object 儲存資料的備份與刪除行為**：官方定價頁沒有寫備份、保留或我們刪除列之後實際何時從儲存空間清除；所以只能保證「我們的程式會刪掉兩天前的列」，不能保證 Cloudflare 側的底層儲存是否另有備份。這一點在換成真實使用者前要再查。
- **Worker 的紀錄只有三樣：時間、固定的錯誤代號、失敗的步驟。** 不記問題、階段、回答、設定值、信箱、IP、`Host`／`Origin` 的值、例外訊息、Google 的錯誤訊息。
  紀錄函式只接受固定列舉的代號，從介面上就擋掉誤記。【設計】`worker/src/applog.ts`、`worker/test/logging.test.ts`（用標記字掃描所有情境的紀錄與回應）。
- **Worker 的 observability 已關閉**（`worker/wrangler.jsonc` 的 `"observability": { "enabled": false }`），所以 Cloudflare 的 Workers Logs 不會保存我們的請求與 `console.log` 輸出。
  【未確認】官方文件只寫「新建立的 Worker 預設啟用 observability」，**沒有寫明設成 `false` 的效果**（見第 9 節）；若啟用，官方寫明保留期限是免費方案 3 天、付費方案 7 天。

## 6. Cloudflare 那一側（我們控制不到的紀錄）

- **Cloudflare Access 的登入紀錄**會記錄登入者的信箱、IP 位址、時間、Ray ID、國家等。【官方】見第 9 節 C2。
  【未確認】該頁沒有寫保留期限；其他 Cloudflare 頁面的數字互相不一致，所以不採用。
- **Cloudflare 會處理並保存網路層級的紀錄**（含 IP 位址等請求中繼資料）。【官方】見第 9 節 C3。
  【未確認】官方沒有寫客戶能不能完全關閉；我們在 Worker 設定裡**沒有能關閉它的選項**，所以不能保證「完全沒有請求層級紀錄」，只能說「我們自己的紀錄只有固定代號」。
- 每分鐘次數限制使用 Cloudflare 的 Rate Limiting 機制，鍵是信箱的 SHA-256 雜湊。【未確認】該機制內部的保留方式沒有查。
- 每日計數存放的 Durable Object，備份與刪除行為：**【未確認】**（見第 5 節）。

## 7. Google 那一側（免費額度）

以下全部是【官方】，見第 9 節 G1 與 G2。

- **免費額度（Unpaid Services）：** Google 會使用你送出的內容與產生的回應，用來「提供、改進與開發」產品與機器學習技術；人工審閱者可能閱讀、標註與處理 API 的輸入與輸出；
  資料在審閱前會先和 Google 帳號、API 金鑰與 Cloud 專案脫鉤。
- **官方明確建議：** 不要在免費額度的服務送出敏感、機密或個人資料。
- **付費服務的差別：** 付費服務（Cloud 專案有啟用計費）Google 不會用提示與回應改進產品。**本專案不啟用付費帳單，所以適用的是免費額度的條款。**
- **年齡：** 官方寫使用 API 必須年滿 18 歲，也不可以在「針對未滿 18 歲的人、或可能被未滿 18 歲的人使用」的 API 客戶端使用服務。
- **地區：** 要把 API 客戶端提供給歐洲經濟區、瑞士、英國的使用者，只能用付費服務。我們目前是不公開的內部測試版，用的是 Access 名單內的人，不是公開提供；**日後若要公開，必須重新確認**。
- **濫用偵測的紀錄：** 官方寫付費服務會為了偵測違規而保存提示與回應一段時間；**免費額度是否同樣保存、保存多久：【未確認】**（條款頁沒有寫；紀錄政策頁寫「濫用偵測紀錄與專案紀錄分開」，沒有寫期限）。

## 8. `store: false` 的意義與限制

- Interactions API **預設保存**每一次互動（`store=true`）；我們每次都送 `store: false` 要求不保存。【官方】G3。
- 官方寫明的保留期限：免費額度 **1 天**、付費 55 天（付費專案可設 7、14、28、55 天）。這是**預設保存時**的期限；`store=false` 時的保留方式：**【未確認】**（官方沒寫）。
- 限制（官方寫明）：`store=false` 與背景執行不相容，而且無法用 `previous_interaction_id` 接續上一輪。我們每次提問都是獨立的，也不用這些功能，所以沒有影響。
- **`store: false` 不等於退出「改進產品」與「人工審閱」：** 條款把這件事寫在免費額度的條款裡，與是否保存互動是分開寫的；官方沒有寫 `store=false` 會讓免費額度的內容不被使用，所以**不能這樣假設**。【未確認】

## 9. 查閱記錄（官方頁面，查閱日期 2026-11-18）

| 編號 | 頁面 | 網址 | 確認了什麼 | 沒寫清楚（標成未確認） |
|---|---|---|---|---|
| G1 | Gemini API Additional Terms of Service（頁面標示 Effective March 23, 2026） | https://ai.google.dev/gemini-api/terms （導向 https://aistudio.google.com/docs/terms） | 免費額度的內容會被用於改進產品；人工審閱；先與帳號、金鑰、專案脫鉤；不要送敏感或個人資料；付費服務不用於改進產品；18 歲；歐洲經濟區、瑞士、英國只能用付費服務 | 免費額度的提示與回應是否因濫用偵測而保存、保存多久 |
| G2 | Data logging and sharing | https://ai.google.dev/gemini-api/docs/logs-policy （導向 https://aistudio.google.com/docs/logs-policy） | 紀錄預設不用於改進產品（針對有計費的專案）；人工審閱的說明；紀錄最長保留 55 天（可設 7、14、28、55 天）；濫用偵測紀錄與專案紀錄分開 | 濫用偵測紀錄保存多久 |
| G3 | Interactions API overview | https://ai.google.dev/gemini-api/docs/interactions/interactions-overview （導向 https://aistudio.google.com/docs/interactions-overview） | 預設 `store=true`；`store=false` 可退出保存；免費 1 天、付費 55 天；`store=false` 與背景執行不相容、無法用 `previous_interaction_id` | `store=false` 時的保留方式；`store=false` 是否影響免費額度內容的使用 |
| G4 | Create Interaction（API 參考） | https://aistudio.google.com/api-reference/interactions-api/create-interaction.md | `store` 的說明：「Whether to store the response and request for later retrieval」 | 預設值、保留期限（頁面太長，只讀了前半；以 G3 為準） |
| C1 | Workers Logs | https://developers.cloudflare.com/workers/observability/logs/workers-logs/ | 新建立的 Worker 預設啟用 observability；每次呼叫預設產生含請求、回應與中繼資料的紀錄；保留期限免費方案 3 天、付費方案 7 天 | 設成 `false` 的效果（頁面沒寫） |
| C2 | Access authentication logs | https://developers.cloudflare.com/cloudflare-one/insights/logs/dashboard-logs/access-authentication-logs/ | 欄位包含使用者信箱、使用者 ID、IP 位址、時間、Ray ID、國家 | 保留期限（其他頁面的數字互相不一致，不採用） |
| C3 | Cloudflare GDPR 說明、Cloudflare 隱私權政策 | https://www.cloudflare.com/gdpr/introduction/ 、 https://www.cloudflare.com/privacypolicy/ | Cloudflare 代客戶處理 IP 位址等中繼資料、保存網路上事件的紀錄，部分紀錄含訪客資訊 | 客戶能否關閉；請求層級紀錄的保留期限（隱私權政策沒寫） |

| C4 | Durable Objects 定價（免費方案） | https://developers.cloudflare.com/durable-objects/platform/pricing/ （查閱日期 2026-11-23） | 免費方案可用，但只限 SQLite 儲存後端（KV 後端要付費）；免費額度每日 100,000 次請求、500 萬列讀、10 萬列寫；總儲存 5 GB | 備份、保留與刪除行為（頁面沒寫） |
| C5 | Workers KV 限制 | https://developers.cloudflare.com/kv/platform/limits/ （查閱日期 2026-11-23） | 免費方案每日 1,000 次寫入、同一個 key 每秒 1 次寫入（所以我們沒有用 KV 做每日計數） | 寫入的傳播延遲（頁面沒寫） |
| G5 | Gemini API rate limits | https://aistudio.google.com/docs/rate-limits （查閱日期 2026-11-23） | 每日額度（RPD）按專案計算、太平洋時間午夜重置 | 預設模型（gemini-3.5-flash-lite）的免費額度數字（官方頁這次查不到；每天 300 次來自使用者 2026-12-28 提供的 AI Studio 截圖，使用者已確認；先前記的 500 次作廢） |

## 10. 目前的使用範圍

- **頁面不公開：** 只有 Cloudflare Access 名單內的信箱能開啟，名單是 Access policy 裡的**具名 email 規則**（不用網域規則、Everyone 或任意 email），**只存在 Access 後台**，不在 repo、文件、測試或 commit 裡；登入用 One-time PIN，Session Duration 24 小時；部署步驟見 `docs/deployment.md`；目前是自己人與老師檢查用的內部測試版。若日後要公開，會先請老師檢查，並重新確認第 7 節的年齡與地區限制。
- **只放公開文件：** 文件庫只放 `public: true` 的文件（`raw_docs/` 與不可公開的文件不進包）；文件庫已放入系辦與系上官網的公開文件（12 份），來源與公開依據記在本機 `raw_docs/sources.txt`，不進 git；新增或更換文件前，仍要先確認每一份都可以送到 Google。
- **免費額度不適合放敏感資料**，所以真實文件只能放可公開的內容。

## 11. 仍然【未確認】的事項（彙整）

1. 免費額度的提示與回應，是否因濫用偵測而被保存、保存多久。
2. `store=false` 時的保留方式；`store=false` 是否讓免費額度的內容不被用於改進產品（目前**不能假設**）。
3. `observability.enabled = false` 的確切效果（官方沒寫）。
4. Cloudflare Access 登入紀錄的保留期限。
5. Cloudflare 請求層級紀錄能否由客戶完全關閉，以及保留期限。
6. Cloudflare Rate Limiting 機制內部的保留方式。
7. Cloudflare 對 Durable Object 儲存資料（每日計數）的備份與刪除行為（第 5 節）。
8. 預設模型 gemini-3.5-flash-lite 的免費額度，官方頁面查不到數字（目前採用使用者從 AI Studio 取得的 15 次／分鐘、300 次／天；每天由 500 更正為 300，依 2026-12-28 的截圖）。
9. 以上全部都以官方頁面的現況為準，**查閱日期 2026-11-18（第 9 節 C4、C5、G5 為 2026-11-23）之後可能改變**。
