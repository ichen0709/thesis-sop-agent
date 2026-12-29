# 部署手冊（Worker 版，階段 7）

> 適用範圍：本 branch（`cloudflare-backend`）的 Worker 版，部署到 Cloudflare Workers 的 `workers.dev`，前面用 Cloudflare Access 擋住。
> 官方文件查閱日期：**2026-11-23**。官方頁面會改版，部署前請重新確認第 10 節的「未確認」項目。
> **這次部署的目的是「基礎設施驗證」，不是正式上線：** `library/` 目前是空的，部署後所有提問都會顯示「現在無法回答」（紀錄 `library_empty`）。
> 範例文件庫（`npm run dev:sample` 用的）**絕對不可以**進正式包；部署前檢查與測試會守住這一點（見第 9 節）。

## 標記方式

每一步前面標明誰做：

- **【後台】** 你在 Cloudflare 或 Google 的網頁後台操作。
- **【程式】** Claude Code 在程式、測試或文件裡做（不執行 wrangler 或 deploy）。
- **【終端機】** 你在自己的 Windows PowerShell 執行；金鑰與鹽值由你自己輸入，不經過 Claude Code，也不貼進對話。

**【未確認】** 表示官方頁面沒寫、或我們還沒實測。不拿記憶或推測補上。

**email 名單：** 只存在 Cloudflare 後台的 Access policy（具名 email 規則）。**不寫進 repo、文件、測試或 commit 訊息。** 這份文件也不列任何實際 email。

PowerShell 擋 `npm.ps1`、`npx.ps1` 時，改用 `npm.cmd`、`npx.cmd`。下面所有終端機指令都先進到 worker 資料夾：

```powershell
Set-Location C:\Users\PC02\thesis-sop-agent\worker
```

## 1. 前提與已知事實

- Cloudflare 帳號已有；Zero Trust 免費方案已啟用；team 網域是 `icy-violet-4e2b.cloudflareaccess.com`；Workers 目前是空的。
- 不使用自訂網域，只用 `workers.dev`。Worker 名稱是 `sop-agent`，網址是 `https://sop-agent.<帳號子網域>.workers.dev`（官方：`<Worker 名稱>.<子網域>.workers.dev`，https://developers.cloudflare.com/workers/configuration/routing/workers-dev/ ，查閱日期 2026-11-23）。
- Google 後台已確認：專案專用、無帳單帳戶、金鑰限制為 Gemini API、每日配額已調為 300。金鑰目前只靠 `x-goog-api-key` 標頭運作；日後換金鑰若被要求綁服務帳戶，要先在本機驗證再部署。
- 兩位老師都已同意部署。Access 只用「具名 email 名單」，**不使用**網域規則、Everyone 或任意 email 的一次性驗證碼。
- 初始名單 4 人（你、組員、講師、陳老師）。組員的 email 還沒拿到，之後在後台補上。
- Worker 的保護機制（程式與測試保證）：
  - `ALLOWED_HOSTS`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` 任一個沒填或格式不對，所有請求（含靜態檔）一律 403（fail closed）。
  - 每個請求都驗證 Access 簽發的憑證（只收 RS256，簽發者、受眾 `aud`、到期時間都必須相符）；沒有憑證或驗證失敗一律 403。所以即使 Access 應用程式還沒建好，也沒有人能通過。
  - Worker **不檢查 email 名單**，名單完全靠 Access policy。名單外的人能不能進來，只能在後台設定與部署後驗證（第 5 節）。
- **本機已發現 workerd 與 Node 的差異**（`redirect: "error"` 在 workerd 不被支援，已修正，見 `docs/cloudflare-plan.md` 17.15）。所以部署前要先用 `npm run dev:sample` 在 workerd 上真的問一題。**正式環境因為文件庫是空的，測不到真實的 Gemini 路徑。**

## 2. Cloudflare 後台步驟（部署前）

兩條路線，**優先走路線 A**。

### 路線 A：先建 Access 應用程式，再部署

| 步驟 | 誰 | 做什麼 | 預期看到什麼 |
|---|---|---|---|
| A1 | 後台 | Workers & Pages 頁面確認「Your subdomain」已設定（帳號的 workers.dev 子網域）。沒有就先設一個，**記下它**。第一次 `wrangler deploy` 會不會提示註冊子網域：【未確認】 | 看到 `<子網域>.workers.dev` |
| A2 | 後台 | Zero Trust → Integrations → Identity providers，新增 **One-time PIN**。官方寫新建立的 Zero Trust 組織**不會自動加入** OTP，要自己新增（https://developers.cloudflare.com/cloudflare-one/identity/one-time-pin/ ，2026-11-23） | 清單裡有 One-time PIN |
| A3 | 後台 | Zero Trust → Access controls → Policies，建立**可重複使用**的政策：動作 Allow；Include 只用 **Emails**（具名 email）逐一列出名單；**不要**加網域規則、Everyone、或「任意 email」。Session Duration 設 **24 小時**（官方：政策層與應用程式層都可設，預設 24 小時，https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/ ，2026-11-23） | 政策存在，Include 只有 Emails 規則 |
| A4 | 後台 | Zero Trust → Access controls → Applications → Create new application → Self-hosted and private → Add public hostname，主機名稱填 `sop-agent.<帳號子網域>.workers.dev`；Policies 套用 A3 的政策；Authentication 只勾 One-time PIN；Session Duration 24 小時 | 建立成功 |
| A5 | 後台 | 取得 **Application Audience (AUD) Tag**：編輯該應用程式 → Additional settings（官方：https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ ，2026-11-23） | 看到一串英數字 |
| A6 | 後台 | 把**帳號子網域**與 **AUD** 交給 Claude Code（這兩個值不是金鑰，可以進 `wrangler.jsonc`；**不要**傳任何 email 或金鑰） | — |

**路線 A 的未確認事項：**
- 官方的 self-hosted 建立頁寫「網域必須屬於帳號內的有效 zone」，**沒有寫是否接受 workers.dev 主機名稱**；另一頁（https://developers.cloudflare.com/workers/configuration/cloudflare-access/ ）說可以用 workers.dev 主機名稱建 self-hosted 應用程式。兩頁沒有互相交代，**【未確認】**。在 A4 如果被拒絕，改走路線 B，並把被拒的畫面訊息告訴 Claude Code。
- AUD 的確切格式：**【未確認】**（官方頁面沒寫）。檢查腳本只做寬鬆檢查（32 個以上英數字）。
- Zero Trust 免費方案是否適用 self-hosted 應用程式：官方這幾頁沒寫，**【未確認】**。

### 路線 B：A4 被拒時（先全空部署，再一鍵保護）

1. 【程式】`wrangler.jsonc` 目前就是「ACCESS 三個值全空」的狀態，部署後 Worker 對所有請求回 403，不會有人通過。
2. 【終端機】照第 3 節做第一次部署（跳過「填入設定」）。
3. 【後台】Workers & Pages → `sop-agent` → Access 分頁 → **Protect this Worker behind Access** → 選 **All traffic** → 在 Authentication policy 選 A3 建好的可重複使用政策 → Session Duration 24 小時 → Apply Access（官方：https://developers.cloudflare.com/workers/configuration/cloudflare-access/ ，2026-11-23）。
4. 取得 AUD。**這一步【未確認】**：官方沒寫一鍵保護流程是否會建立 self-hosted 應用程式、AUD 在 Worker 的 Access 分頁或 Zero Trust 的應用程式清單的哪裡看。先到 Zero Trust → Access controls → Applications 找找看有沒有這個應用程式，再照 A5 找 AUD；找不到就停下，把畫面回報給 Claude Code。
5. 官方說明一鍵保護只列出「Cloudflare account」與「Email domain」兩種政策類型，**不一定能選到具名 email 的可重複使用政策**（官方寫「pick an existing policy or configure one」）。如果選不到，**不要**改用網域規則或 Cloudflare account；停下回報。
6. 之後同路線 A 的 A6，接著第 3 節的「填入設定」與第二次部署。

## 3. 填入設定、本機檢查、部署

| 步驟 | 誰 | 做什麼 | 預期看到什麼 |
|---|---|---|---|
| 3-1 | 程式 | 在 `worker/wrangler.jsonc` 的 `vars` 填入三個值（另開一個 commit）：`ALLOWED_HOSTS` 是 `sop-agent.<帳號子網域>.workers.dev`（完全比對，不含 `https://` 與埠號）；`ACCESS_TEAM_DOMAIN` 是 `https://icy-violet-4e2b.cloudflareaccess.com`；`ACCESS_AUD` 是 A5 取得的值。**不得**出現 `ACCESS_LOCAL_BYPASS`；`GEMINI_API_KEY` 與 `DAILY_COUNTER_SALT` **不得**放在 `vars` | `git diff` 只有這三行 |
| 3-2 | 終端機 | `npm run check:config` | 印出「部署前檢查通過：…都已填好，格式正確」。失敗會列出原因（只有鍵名，沒有值），**不要部署** |
| 3-3 | 終端機 | `npm run typecheck`、`npx vitest run`（測試內部會做 `wrangler deploy --dry-run`，不登入、不上傳）、`npm audit --omit=dev` | 全部通過；audit 為 0 個漏洞 |
| 3-3a | 終端機 | 回到專案根目錄執行 `uv run pytest`（本機版與 `web/` 網頁檔的測試；`web/` 的內容 `npm run check` 不檢查），完成後回到 `worker/` | 全部通過 |
| 3-4 | 終端機 | `npx wrangler login`：開瀏覽器做 OAuth，把 token 存在本機的設定檔（預設是純文字；官方也有 `--use-keyring` 加密選項，https://developers.cloudflare.com/workers/wrangler/commands/general/ ，2026-11-23） | 瀏覽器顯示授權成功 |
| 3-5 | 終端機 | `npx wrangler whoami` | 顯示帳號與 token 存放位置；**確認是有 Zero Trust 的那個帳號** |
| 3-6 | 終端機 | `npm run deploy:dry-run`：先跑 `check:config`，再用 `library/`（空的）重新建置，再執行 `wrangler deploy -c wrangler.jsonc --dry-run`（只編譯，不上傳） | 看到打包成功、列出 `env.DAILY_COUNTER (DailyCounter) Durable Object`、兩個 ratelimit binding |
| 3-7 | 終端機 | `npm run deploy`：同上，但真的上傳。會建立 Worker `sop-agent`、workers.dev 路由、Durable Object 的 migration、限流 binding。**不帶任何金鑰** | 印出網址 `https://sop-agent.<子網域>.workers.dev` 與版本 ID |

**第一次部署若出現錯誤：**
- **Rate Limiting binding 在免費方案是否可用：【未確認】**（官方頁面沒寫方案限制，https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/ ）。
- **Durable Object 的 SQLite migration 在免費方案是否可執行：【未確認】**。官方定價頁寫免費方案只能用 SQLite 儲存後端（https://developers.cloudflare.com/durable-objects/platform/pricing/ ），但沒有寫 migration 的實際行為。
- 任何一項被拒，**停下並回報錯誤訊息，不要自行修改設定或程式**，會重新規劃。部署失敗不會留下半套的 Worker，但請用 `npx wrangler versions list` 與後台確認。

`npm run deploy` 的行為：`check:config` 失敗就不會建置也不會部署。`wrangler deploy` 會覆蓋後台改過的 `vars`（官方說明需 `--keep-vars` 才保留），所以這些值**只改 `wrangler.jsonc`，不要在後台改**。

## 4. 設定兩個 secret（由你自己在終端機輸入）

兩個 secret 都**只能**用 `wrangler secret put`，不得放在 `vars`、不得貼進對話、不得寫進任何檔案。**【終端機】**

```powershell
# 1. Gemini API 金鑰：互動輸入，指令會提示你貼上，貼上的內容不會顯示在畫面上
npx wrangler secret put GEMINI_API_KEY

# 2. 每日計數的鹽值：用「新的」隨機值，不要和本機 .dev.vars 的相同。
#    下面這串指令產生 32 位元組的隨機值，直接交給 wrangler，不會顯示在畫面上，也不會存成檔案
$bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); [Convert]::ToBase64String($bytes) | npx wrangler secret put DAILY_COUNTER_SALT

# 3. 確認兩個名稱都在（只列名稱與類型，不顯示值）
npx wrangler secret list
```

- 官方說明 `wrangler secret put` 會建立新版本並立即部署；secret 不會被之後的 `wrangler deploy` 刪除（https://developers.cloudflare.com/workers/wrangler/commands/workers/ ，2026-11-23）。
- 官方說明 `secret put` 可接受管線輸入，但是否會把結尾的換行一起存進去：**【未確認】**。對鹽值沒有影響（每次用同一個值）；金鑰要互動輸入，避免換行混進去。
- Worker 還不存在時 `secret put` 的行為：**【未確認】**，所以放在第一次部署之後。
- 沒設鹽值或少於 16 字元：每次提問都回「現在無法回答」（`config_missing`）；沒設金鑰：模型為空，同樣回「現在無法回答」。這是安全的失敗。
- 日後輪換鹽值：重新執行第 2 條。舊的每日計數會被視為不同使用者，等於所有人的每日額度重置，沒有資料外洩問題。

## 5. 部署後驗證清單

`<網址>` 代表 `https://sop-agent.<帳號子網域>.workers.dev`。每一項都寫了預期看到什麼；**任何一項不符就停下，回報實際看到什麼**。

### 不需要打 Gemini 的

| # | 誰 | 怎麼做 | 預期看到什麼 |
|---|---|---|---|
| V1 | 終端機或程式 | 未登入打首頁：`curl.exe -s -o NUL -w '%{http_code} %{redirect_url}' <網址>/` | 狀態碼 `302`，轉址網址含 `icy-violet-4e2b.cloudflareaccess.com`；**不是** `200`。實際行為（302 或 403）：【未確認】，兩者都算被擋，`200` 不行 |
| V2 | 終端機或程式 | 未登入打 API：`curl.exe -s -o NUL -w '%{http_code}' <網址>/api/meta` | `302` 或 `403`，**不是** `200` |
| V3 | 終端機或程式 | 未登入送提問（不會呼叫 Gemini，因為在 Access 就被擋）：`curl.exe -s -o NUL -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' <網址>/api/ask` | `302` 或 `403`，**不是** `200`，也沒有 JSON 卡片 |
| V4 | 後台 | Workers & Pages → `sop-agent` → Settings → Domains & Routes | workers.dev 為啟用；**預覽網址（Preview URLs）為停用**。`preview_urls` 沒有寫時的預設值【未確認】，所以我們明確寫了 `false`，這一項要肉眼確認 |
| V5 | 後台＋你的信箱 | 用一個**不在名單內**的 email 在登入頁請求驗證碼 | 頁面顯示一般訊息（不透露名單）；信箱**收不到信**（官方：被政策擋下的人不會收到 email）。這是確認名單正確的唯一方法，**不能省** |
| V6 | 後台＋你的信箱 | 用**名單內**的 email 登入 | 收到驗證碼（官方：10 分鐘內有效、單次使用）；輸入後看到問答頁面 |
| V7 | 瀏覽器 | 登入後開 `<網址>/api/meta` | JSON：`stages` 是 4 個階段（口試前、口試後、論文上傳、離校）、`stages_placeholder` 是 `false`、`library_updated` 是 `"2026-11-27"`、`max_question_chars` 是 500、`contact` 有系所聯絡方式與服務時間（`office_hours`）。**2026-12-01 第二次部署後，使用者回報實際看到的就是這些值**（聯絡資料 3012／3013 依班別分組、服務時間已填）；2026-11-25 部署的版本當時文件庫是空的，看到的是 `true` 與 `null`。兩個欄位的值來自 `data/stages.json` 與 `library/` 的檔頭（`worker/src/handler.ts`） |
| V8 | 後台 | Workers & Pages → `sop-agent` → Settings → Variables and Secrets | 看到 `ALLOWED_HOSTS`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、`GEMINI_MODEL` 等 vars；有兩個 secret（`GEMINI_API_KEY`、`DAILY_COUNTER_SALT`）；**沒有** `ACCESS_LOCAL_BYPASS` |
| V9 | 後台 | Settings → Observability | 顯示關閉。關閉在後台是否確實生效：**【未確認】**（官方只寫新建立的 Worker 預設啟用，沒寫設成 `false` 的效果） |
| V10 | 後台 | Zero Trust → Access controls → Applications，開啟該應用程式 | Session Duration 是 24 小時；政策的 Include 只有 Emails 規則 |
| V11 | 終端機 | `npx wrangler secret list` | 列出 `GEMINI_API_KEY` 與 `DAILY_COUNTER_SALT` 兩個名稱（不顯示值） |

錯的 `Host` 與錯的 `Origin` 在正式網址上**測不了**：未登入的請求在 Access 就被擋掉到不了 Worker，而 `Host` 由網址決定。這兩項靠本機的自動測試（`guard.ts`、`handler` 測試）與 `npm run dev:sample` 的實測（錯的 Host 與 Origin 都回 403）。

### 需要登入後（會經過 Worker，但文件庫是空的，**不會呼叫 Gemini**）

| # | 誰 | 怎麼做 | 預期看到什麼 |
|---|---|---|---|
| V12 | 瀏覽器 | 登入後選階段、輸入任何問題、送出 | 顯示「現在無法回答，請稍後再試，或直接洽系辦。」，下方有系所聯絡方式。**這是 `library_empty` 的預期結果，不是錯誤**。每次提問都會算進每日計數（每人 30 次、全站 120 次，部署 J（2026-12-29）起） |
| V13 | 瀏覽器 | 一分鐘內連續送出超過 6 次（2026-12-28 起每人上限由 3 調高為 6；之前的紀錄是 3） | 出現「提問太頻繁，請等約一分鐘再試」。Rate Limiting binding 是近似值（各資料中心各自計算），不保證在第 7 次剛好出現，也可能稍晚出現；**binding 在免費方案是否可用：【未確認】**，若 V12 就看到「現在無法回答」且 `tail` 顯示 `config_missing`，原因可能就是它 |
| V14 | 終端機 | 在做 V6 到 V13 的同時，另開一個 PowerShell 視窗執行 `npx wrangler tail`。官方：即時顯示 console 與例外紀錄。observability 關閉時 `tail` 能不能用：**【未確認】** | 看到 `{"time":"…","error":"library_empty","step":"select_docs"}`（V12），V13 時另有 `{"…"error":"rate_limited","step":"rate_limit"}`。**不得**看到 `config_missing`（`ACCESS_*` 或鹽值或 binding 有缺）、`access_unavailable`（Worker 抓不到 Access 公鑰）、`internal_error`；也不得看到 `exceededCpu`（超過 CPU 時間）或 Error 1102。紀錄裡只會有時間、固定代號、步驟，沒有 email、問題或回答 |
| V15 | 終端機 | 隔天（超過 24 小時後）再開頁面 | 被要求重新登入（驗證 Session Duration） |

**V14 看到 `access_unavailable` 的意思：** 這是**第一次在 workerd 實測**Worker 向 `https://icy-violet-4e2b.cloudflareaccess.com/cdn-cgi/access/certs` 取公鑰的路徑（本機因為免 Access 沒走到這一段）。看到就停下回報。

**真實的 Gemini 路徑在這次部署測不到。** 文件庫是空的，V12 在選文件那一步就結束了，根本不會呼叫 Gemini。金鑰是否可用、Gemini 回應在 workerd 的解析，要等 `library/` 有真實文件之後才能在正式環境驗證。在那之前只有 `npm run dev:sample` 的本機實測（會用掉免費額度）。

**CPU 時間：** 官方寫免費方案每個請求 10 ms CPU，超過回 Error 1102；等待 `fetch()` 的時間不算 CPU（https://developers.cloudflare.com/workers/platform/limits/ ，2026-11-23）。**我們夠不夠：【未確認】。** 空文件庫的路徑只會測到 Access 憑證驗證與處理函式，測不到最吃 CPU 的「模型回應解析加出處驗證」。真實文件庫上線後必須再觀察一次（`tail` 看 `exceededCpu`）。

## 6. 日後補人與移除

只在 **Access policy 的具名 email 規則**操作；**不改成網域規則，不需要重新部署**。

| 要做什麼 | 誰 | 怎麼做 |
|---|---|---|
| 加人（例如組員、陳老師的 email 確認後） | 後台 | Zero Trust → Access controls → Policies → 編輯 A3 的政策 → 在 Include 的 Emails 加入該 email。所有套用它的應用程式同步生效 |
| 移除 | 後台 | 同一處刪除該 email；再到 Zero Trust → Team & Resources → Users，選該使用者 → Action → Revoke，立即撤銷其現有登入（官方說明，https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/ ，2026-11-23） |
| 撤銷所有人的登入 | 後台 | Applications → 編輯該應用程式 → Revoke existing tokens |
| 加人後驗證 | 後台＋信箱 | 重做 V5（名單外收不到信）與 V6（名單內收得到） |

- 名單只列必要的人。官方帳號限制頁沒有寫 Zero Trust 免費方案的人數上限與超過後怎麼處理（https://developers.cloudflare.com/cloudflare-one/account-limits/ ，2026-11-23），「超過 50 人收費」**【未確認】**。做法：名單只放具名 email、人數維持在個位數；每次加人前看 Zero Trust 後台的使用者與帳單頁；後台是否綁了付款方式請自己確認。
- 登入紀錄（Access authentication logs）會記錄登入者的 email、IP、時間等，保留期限【未確認】，見 `docs/data-handling.md` 第 6 節。

## 7. 最後一步：登出

部署與設定都完成後，**【終端機】** 執行：

```powershell
npx wrangler logout
```

官方說明這會讓目前的 OAuth token 失效並刪除本機儲存的憑證（https://developers.cloudflare.com/workers/wrangler/commands/general/ ，2026-11-23）。之後再次部署要重新 `wrangler login`。

## 8. 回復與關閉

| 要做什麼 | 誰 | 怎麼做 | 備註 |
|---|---|---|---|
| 讓所有人進不來（最快） | 後台 | 刪除該 Access 應用程式，或把政策改成不允許任何人；再 Revoke existing tokens | Worker 自己驗證憑證，沒有憑證一律 403 |
| 回到上一版程式 | 終端機 | `npx wrangler versions list` 看版本，再 `npx wrangler rollback`（不給版本 ID 就回到前一版）。官方：回復後成為所有路由與網域的啟用部署 | 只回復程式，不回復 secret |
| 立刻下線 | 終端機 | 先 `npx wrangler delete --dry-run` 看會刪什麼，再 `npx wrangler delete`。官方：刪除 Worker 與相關資源 | **Durable Object 的資料是否一併刪除：【未確認】**（官方沒寫） |
| 刪除金鑰 | 終端機 | `npx wrangler secret delete GEMINI_API_KEY` | 之後模型為空，所有提問回「現在無法回答」，是安全的失敗 |
| 金鑰洩漏或可疑 | 後台＋終端機 | 先到 Google AI Studio 輪換或撤銷金鑰（後台），再 `npx wrangler secret put GEMINI_API_KEY` 設新的（終端機） | Google 每日配額 300、無帳單帳戶是最後一道上限 |
| 輪換鹽值 | 終端機 | 見第 4 節 | 每日額度重置，沒有外洩問題 |
| 關閉 workers.dev 網址 | 程式＋終端機 | 把 `workers_dev` 改成 `false` 並重新部署（官方說只在後台關、設定檔沒改，下一次部署會再開回來）。**注意：** 檢查腳本要求 `workers_dev` 是 `true`（沒有自訂網域），改成 `false` 會讓 `npm run deploy` 失敗，需要同時調整檢查腳本與測試，所以不是緊急手段 | 緊急用上面「讓所有人進不來」 |

## 9. 已知差異（不假裝已滿足）

**講師清單要求「停用 workers.dev」，我們目前做不到。** 我們沒有自訂網域，Worker 只能透過 `workers.dev` 對外，停用它等於整個服務下線。替代做法：

1. **`workers.dev` 後面放 Access**，名單只有具名 email，登入只用 One-time PIN。
2. **Worker 自己驗證 Access JWT**（只收 RS256，簽發者、受眾 `aud`、到期時間都必須相符），不信任 Access 在前面這件事；沒有憑證一律 403。
3. **只放行單一主機**：`ALLOWED_HOSTS` 完全比對 `sop-agent.<子網域>.workers.dev`，其他主機名稱（含預覽與版本網址）都回 403。
4. **預覽網址關閉**（`preview_urls: false`）。注意官方說明關掉 `workers.dev` 路由**不會**關閉預覽網址，所以兩件事是分開的。
5. 使用自訂網域才能真正停用 `workers.dev`。自訂網域需要自己擁有網域（通常有費用，金額與方案我們沒有查證）；**若老師要求，再評估**。

### 講師清單逐條對照（二 Cloudflare Access、三 Cloudflare Worker）

| 項目 | 由程式或測試保證 | 只能靠後台手動 | 部署後怎麼確認 |
|---|---|---|---|
| **二：policy 用白名單** | 無（Worker 不檢查 email 名單，只驗憑證） | 具名 email 的 Allow 政策；不用網域、Everyone、任意 OTP | V5、V6 |
| **二：涵蓋所有 hostname** | `ALLOWED_HOSTS` 只放行單一主機（`worker/src/guard.ts` 與測試）；`preview_urls: false`（`check:config` 與 `deploy-gate.test.ts`）；Worker 驗證 `aud`，其他應用程式的憑證不能通過 | 應用程式要綁 workers.dev 主機名稱（路線 A），或一鍵保護（路線 B，涵蓋 Worker 全部網域）。路線 B 是否能用具名 email 政策：【未確認】 | V1、V2、V4 |
| **二：session 不超過 24 小時** | 無（Worker 只驗 `exp`，不檢查總時長） | 應用程式與政策的 Session Duration 設 24 小時（預設也是 24 小時） | V10、V15 |
| **二：名單只列必要的人** | 無 | 初始 4 人，之後人為控制 | 第 6 節 |
| **三：`GEMINI_API_KEY` 用 secret put** | `check:config` 禁止 `vars` 出現名稱含 KEY、SALT、TOKEN、SECRET 的鍵；`no-secrets.test.ts` 掃描 repo；`deploy-config.test.ts` 禁止部署指令帶值 | 實際執行 `secret put`（第 4 節） | V8、V11 |
| **三：設定 ALLOWED_HOSTS、ACCESS_TEAM_DOMAIN、ACCESS_AUD** | 空的時候 fail closed；填好時 `check:config` 檢查格式與一致性 | 值要和後台一致（我們無法自動比對） | V6、V14 |
| **三：不使用 ACCESS_LOCAL_BYPASS** | `bypass.test.ts` 與 `check:config`；就算有人在後台加上，三個條件（變數值正確、清單全是 localhost、請求主機是 localhost）也無法在正式網址啟動 | 無 | V8 |
| **三：observability 關閉** | `check:config` 與 `deploy-gate.test.ts` 確認設定檔是 `false` | 後台是否確實生效：【未確認】 | V9 |
| **三：只部署 wrangler.jsonc，不部署 demo 或 sample** | `deploy` 固定帶 `-c wrangler.jsonc`；`check:config` 拒絕 sample／demo 字樣；`sample-config.test.ts`；`bundle-production.test.ts`（正式打包輸出找不到範例的任何痕跡） | 有人手動執行 `wrangler deploy -c wrangler.sample.jsonc` 沒有東西能阻止，只有設定檔頂端的警告 | 部署輸出的 Worker 名稱是 `sop-agent` |
| **（衝突）停用 workers.dev** | 不滿足；上面的替代做法有測試守住 | — | 已知差異 |

## 10. 【未確認】項目與官方網址

查閱日期 2026-11-23（除非另有標示）。2026-11-25 完成實際部署，第 1、2、4、12 項已確認，第 10 項部分確認；其餘仍未確認，**特別是第 3 項（10 ms CPU）、第 7 項（observability 關閉是否在後台生效）、第 16 項（正式環境的真實 Gemini 路徑）**。

| # | 項目 | 官方頁面 | 狀態 |
|---|---|---|---|
| 1 | Rate Limiting binding 在免費方案是否可用 | https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/ | 頁面沒寫方案限制；**已確認（日期 2026-11-25）**，依據：2026-11-25 的實際部署（部署版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad），由使用者回報。免費方案部署成功，V12、V13 通過 |
| 2 | Durable Object 的 SQLite migration 在免費方案是否可執行 | https://developers.cloudflare.com/durable-objects/platform/pricing/ 、 https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/ | 定價頁寫免費方案只能用 SQLite；官方沒寫 migration 的實際行為；**已確認（日期 2026-11-25）**，依據：2026-11-25 的實際部署（部署版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad），由使用者回報。免費方案的 SQLite migration 部署成功 |
| 3 | 10 ms CPU 對我們是否足夠 | https://developers.cloudflare.com/workers/platform/limits/ | 官方數字已確認（10 ms；等待 `fetch()` 不算）；**我們夠不夠：未確認**。2026-12-01 第二次部署（文件庫 9 份）後，正式環境提問 7 次（含不指定階段的最大提示）沒有出現 `exceededCpu`；但日誌看不到實際 CPU 用量，**不能保證餘裕，不能寫成已確認足夠**。2026-12-01 至 2026-12-03 的部署 A、B（見第 12.3、12.4 節）後仍**未確認**，原因相同：無法量到實際 CPU |
| 4 | 路線 A：self-hosted 應用程式是否接受 workers.dev 主機名稱 | https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/ 、 https://developers.cloudflare.com/workers/configuration/cloudflare-access/ | 兩頁沒有互相交代；**已確認（日期 2026-11-25）**，依據：2026-11-25 的實際部署（部署版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad），由使用者回報。路線 A 成功，Access 接受 workers.dev 主機名稱。補充：建立時 Worker 區塊選不到這個 Worker，把該列刪掉後仍能建立 |
| 5 | 路線 B：一鍵保護是否建立 self-hosted 應用程式、AUD 在哪裡看、能否選具名 email 的政策 | https://developers.cloudflare.com/workers/configuration/cloudflare-access/ | **未實測**：這次走路線 A，沒有用到路線 B；日後若走路線 B 仍是未確認 |
| 6 | AUD 的確切格式 | https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ | 頁面沒寫格式：**未確認**；只做「32 個以上英數字」的寬鬆檢查 |
| 7 | observability 設成 `false` 在後台是否確實生效 | https://developers.cloudflare.com/workers/observability/logs/workers-logs/ | 官方沒寫設成 `false` 的效果：**未確認**（查閱日期 2026-11-18） |
| 8 | `preview_urls` 沒寫時的預設值 | https://developers.cloudflare.com/workers/wrangler/configuration/ | 預設值**未確認**，所以明確寫 `false` |
| 9 | 第一次 `wrangler deploy` 是否提示註冊 workers.dev 子網域 | https://developers.cloudflare.com/workers/configuration/routing/workers-dev/ | **未確認**，所以 A1 要先在後台確認 |
| 10 | Zero Trust 免費方案是否適用 self-hosted 應用程式；人數上限與超過後的處理 | https://developers.cloudflare.com/cloudflare-one/account-limits/ | self-hosted 應用程式：**已確認（日期 2026-11-25）**，依據：2026-11-25 的實際部署（部署版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad），由使用者回報。此帳號建立成功、名單 4 人。人數上限與超過後的處理：**仍未確認** |
| 11 | `secret put` 管線輸入是否帶入結尾換行；Worker 不存在時的行為 | https://developers.cloudflare.com/workers/wrangler/commands/workers/ | **未確認** |
| 12 | `wrangler tail` 在 observability 關閉時能否使用 | 同上 | **已確認（日期 2026-11-25）**，依據：2026-11-25 的實際部署（部署版本 ID 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad），由使用者回報。`tail` 可用，看得到 `library_empty`（V14）。後台設定本身是否生效仍是第 7 項 |
| 13 | `wrangler delete` 是否刪除 Durable Object 的資料；Cloudflare 側對 Durable Object 儲存的備份與刪除行為 | 同上；https://developers.cloudflare.com/durable-objects/platform/pricing/ | **未確認** |
| 14 | 未登入請求被 Access 擋下時，實際回 302 還是 403 | — | **未確認**（V1 到 V3 兩者都接受） |
| 15 | Access 登入紀錄的保留期限 | https://developers.cloudflare.com/cloudflare-one/insights/logs/dashboard-logs/access-authentication-logs/ （2026-11-18） | **未確認** |
| 16 | 正式環境的真實 Gemini 路徑（workerd 解析回應、金鑰可用） | — | **已確認（日期 2026-12-01）**，依據：2026-12-01 第二次部署（版本 ID a12674aa-c2ec-4b26-a9a1-3c34417fb949，文件庫 9 份）後，使用者在正式環境實際提問 7 次，Gemini 回應能被解析、金鑰可用、`DailyCounter` 每次正常；其中 1 次 `verify_failed`、1 次 `api_overloaded`（見第 12 節「已觀察到的偶發情況」）。由使用者回報 |

## 11. 遇到下列情況：停下並回報，不要自行修

- `npm run check:config` 失敗。
- `wrangler deploy` 因 Rate Limiting binding 或 Durable Object migration 被拒。
- 路線 A 的 A4 被拒絕（改走路線 B 前先回報畫面訊息）。
- 路線 B 找不到 AUD，或一鍵保護選不到具名 email 的政策。
- 驗證清單任何一項與預期不符（特別是 V1 到 V3 看到 `200`、V5 名單外收到信、V14 看到 `config_missing`、`access_unavailable`、`exceededCpu`）。
- 任何需要用到網域規則、Everyone 或任意 email 的做法。

## 12. 部署結果紀錄

以下是使用者實際操作後回報的結果，照實記錄，不是 Claude Code 的推論。

### 12.1 第一次部署（2026-11-25，文件庫為空）

- **網址：** https://sop-agent.ndhu-sop.workers.dev
- **部署版本 ID：** 5b39fc8f-be2c-46d5-9fc6-69a858c6a8ad
- **路線：** A。Access 接受 workers.dev 主機名稱；建立時 Worker 區塊選不到 Worker，刪掉該列後可建立。
- **免費方案：** Rate Limiting 綁定與 Durable Object 的 SQLite migration 部署成功。
- **驗證（使用者回報通過）：** V1 未登入被擋；名單外的信箱收不到驗證碼；名單內可登入；`/api/meta` 回 JSON；提問回「現在無法回答」卡片；連續提問出現限流提示；`wrangler tail` 可用並看到 `library_empty`。其餘 V 項未在這次回報中逐項列出，不在此推定。
- **名單：** 4 人，只存在 Access policy，不在 repo。
- **當時狀態：** 已部署，文件庫為空；這是基礎設施驗證，不是正式上線。已由 12.2 的第二次部署取代。

### 12.2 第二次部署（2026-12-01，文件庫 9 份）

- **部署日期：** 2026-12-01
- **部署版本 ID：** a12674aa-c2ec-4b26-a9a1-3c34417fb949
- **文件庫：** 9 份，`library_updated` 為 2026-11-27。
- **`/api/meta`（使用者回報）：** `stages_placeholder` 為 `false`、`library_updated` 為 `2026-11-27`、聯絡資料已是新版（3012／3013 依班別分組、服務時間已填）。
- **正式環境提問 7 次：** 含不指定階段的整個流程題 3 次、短答案題、範圍外、查不到、論文上傳題各一。
  - 沒有出現 `exceededCpu`、`config_missing`、`access_unavailable`、`over_budget`。
  - 1 次 `verify_failed`（不指定階段的流程題）：使用者看到「現在無法回答」類卡片；同一題之後重問成功。
  - 1 次 `api_overloaded`（Gemini 503）。
  - `DailyCounter` 每次都正常。
- **本機真 Gemini 驗證：** 使用者回報 `docs/real-library-checks.md` 的 20 題全數通過（逐題結果見該檔）。
- **對第 10 節的影響：** 第 16 項改為已確認；第 3 項（10 ms CPU）**仍未確認**，只能說 7 次沒出現 `exceededCpu`，日誌看不到實際 CPU 用量，不能保證餘裕；其餘項目維持原狀。

**已觀察到的偶發情況：** `verify_failed` 與 `api_overloaded` 各 1/7（只有 7 次，不能推算比例）。前者是模型回應沒通過逐字出處驗證，被系統擋下；後者是 Gemini 暫時過載。兩者使用者重新送出即可，目前沒有要處理的程式問題；若日後頻率明顯變高，再回報檢查。

**之後的文件庫變動：** 上面是第二次部署當時的紀錄（9 份）。`library/` 之後已加到 12 份，尚未部署；「沒選階段」在 12 份時超過 `max_prompt_chars`，已用「有階段可選時一定要先選階段」處理（已實作、尚未部署，見 `docs/cloudflare-plan.md` 文件庫段落）。**部署後，使用者必須先選階段才能提問；之前在正式環境用的「不指定階段」問法不能再用。** 部署後 V7 的 `/api/meta` 也會多一個 `text.stage_required`，`text.no_stage_option` 變成「請選擇階段」。（這段已由 12.3 的部署 A 上線。）

### 12.3 部署 A（2026-12-01 至 2026-12-03 之間，文件庫 12 份）

- **部署版本 ID：** ec936adc-f853-4452-b217-7f91fc872c2a
- **內容：** 階段必選（`stage_required`）、`max_prompt_chars` 統一為 30,000、文件庫 12 份。
- **`/api/meta`（使用者回報）：**
  - `stages_placeholder` 為 `false`。
  - `text.no_stage_option` 為「請選擇階段」，`text.stage_required` 為「請先選擇階段」。
  - `library_updated` 仍為 `2026-11-27`。這是取各文件最新的 `version_date`；三份新加的修業要點版本日期都比較舊，所以不變，**不是沒有更新**。

### 12.4 部署 B（2026-12-01 至 2026-12-03 之間）

- **部署版本 ID：** a8bdffa4-f706-4a46-a653-ee540fcaa393
- **內容：** `MAX_ANSWER_CHARS` 由 400 改為 800；三份修業要點刪除「沿革」段（口試前 26,135 字）。
- **正式環境驗證 5 題（使用者回報）：**
  - 題目：在職專班學分規定、離校流程、博士班資格考及格分數、在職專班指導教授申請時間、運籌所畢業學分。
  - 前 4 題有答案。
  - 第 5 題查不到，且沒有編造數字（運籌所修業要點尚未上線，這是預期結果）。
- **`wrangler tail`：** 沒有出現 `content_too_long`、`exceededCpu`、`config_missing`、`access_unavailable`、`over_budget`。

### 12.5 部署 A、B 的補充

- **已知現象：**
  - 量測工具跑 27 題時，有 2 題回 `api_overloaded`（Gemini 忙線），重試可成功。
  - 第 29 題有問法敏感的問題，見 `docs/real-library-checks.md`。
  - vitest 中呼叫 `git check-ignore` 的測試（`eval-isolation`、`live-isolation`）曾在機器負載高時逾時（2026-12-03；單檔重跑通過，原因未證實）。記為「偶發、未證實」，不改測試。
- **10 ms CPU：** 仍標「未確認」（第 10 節第 3 項），原因同前：日誌看不到實際 CPU 用量。
- **wrangler 登入、登出：**
  - 登入：已照第 3 節步驟完成（使用者回報）。
  - 登出（第 7 節 `npx wrangler logout`）：已完成（2026-12-03）。

### 12.6 部署 D（placement 指定區域，2026-12-05）

背景與決定見 `docs/cloudflare-plan.md` 17.17。以下由使用者回報；沒有回報的項目照實寫「未回報」或「未確認」，不寫成已確認。

- **部署日期：** 2026-12-05
- **部署版本 ID：** b6b40a0f-01ef-45f9-b548-62ff8a6b53d9
- **commit：** 6bc5e4d
- **設定：** `"placement": { "region": "gcp:us-east4" }`
- **部署是否被接受：** 部署成功，沒有被拒（使用者回報）。免費方案是否完整支援指定區域（例如是否真的改在美東執行）：**未確認**。
- **執行位置的確認：**
  - 回應標頭 `cf-placement`：未檢查，**未確認**。
  - 後台的 placement 狀態：未回報，**未確認**。
  - Worker 實際執行的資料中心：**未確認**。
- **部署前對照（使用者回報）：** 同一網站在台灣使用者的連線下，口試前與論文上傳每次都是 `api_invalid_argument`（2026-12-05 13:05 之前的測試）。
- **正式環境驗證（部署後，四個階段各問一題，用 `wrangler tail` 觀察固定代號，使用者回報）：**

| 階段 | 結果 | 紀錄代號 |
|---|---|---|
| 離校 | 成功 | 見下方說明 |
| 口試後 | 成功 | 見下方說明 |
| 論文上傳 | 成功 | 見下方說明 |
| 口試前 | 查不到卡（畫面顯示「文件中沒有這項資訊」） | `verify_failed`（Google 有回應，答案沒有通過引文檢查） |

  - 離校、口試後、論文上傳三題中，有兩題第一次遇到 `api_overloaded`（503），1 到 2 分鐘後重試成功；無法分辨是哪兩題。
  - 這次驗證期間：`api_invalid_argument` 0 次、`api_overloaded`（503）2 次、`verify_failed` 1 次。
  - 口試前的 `verify_failed` 是回答品質問題，記在 `docs/real-library-checks.md` 的「已知現象」。
- **仍未確認：**
  - 400 的確切原因（看不到 Google 的錯誤原文）。
  - 香港是否為 Gemini API 不支援的地區。
  - placement 是否就是讓 400 消失的原因：只有部署前後的對照，沒有排除時間因素。
  - Worker 實際執行的資料中心。
  - 延遲變化：未實測。
  - 日後回復時（刪除設定重新部署或 rollback），placement 是否解除。
- **`wrangler tail` 是否出現 `exceededCpu`、`config_missing`、`access_unavailable`：** 未回報。
- **回復：** 目前沒有回復。日後若要回復：刪除 placement 後重新部署，或 `npx wrangler rollback <部署 C 的版本 ID>`；回復後 placement 是否解除（**未確認**）要再確認。
- **診斷用的暫存：** repo 外的 `sop-diag` 資料夾已刪除，wrangler 暫存已清理（使用者回報）。
- **wrangler 登出（第 7 節）：** 未回報。

### 12.7 部署 E（個資檢查與 system prompt 縮小版第 11 條，2026-12-06）

背景與決定見 `docs/cloudflare-plan.md` 17.18、`docs/data-handling.md` 1.1。以下由使用者回報；沒有回報的項目照實寫「未回報」或「未確認」，不寫成已確認。

- **部署日期：** 2026-12-06
- **部署版本 ID：** 289401e9-7fe0-4494-af7b-0f9934d4916e
- **commit：** 5afb7d7（含 29d6d50）
- **設定：** placement 維持不變（`gcp:us-east4`）。
- **部署是否被接受：** 部署成功（使用者回報）。
- **部署後驗證（已確認的觀察，用明顯是假的資料，使用者回報；單次觀察）：**
  - 信箱、電話、學號、身分證字號四種各問一題：四題都被擋下，畫面顯示固定提示，沒有重複輸入的內容。
  - 離校一般問題：第一次遇到忙線（`api_overloaded`，503）；3 分鐘後再試一次得到「現在無法回答」，**錯誤代號沒有抓到，原因未確認**；之後在 23:42、23:46、23:48 各問一次離校，三次都有答案。
- **未回報／未確認：**
  - 被擋的請求在 `wrangler tail` 是否顯示 `personal_data_blocked`、是否沒有 `call_model` 紀錄：未回報。
  - 被擋的請求是否沒有扣每日次數：未回報。
  - 上述「現在無法回答」的錯誤代號：沒有抓到。
  - Cloudflare 與 Google 那一側是否保存問題內容：未確認。
- **限制（不變）：** 只檢查特定格式；姓名、地址、市話、居留證、刻意閃避擋不住；本機版沒有這項檢查；prompt 條文不是保證。這次驗證只有四次單次觀察，**不得寫成「已防住個資」**。

### 12.8 部署 F（偵測後確認，2026-12-07）

背景與決定見 `docs/cloudflare-plan.md` 17.19、`docs/data-handling.md` 1.1。以下由使用者回報；沒有回報的項目照實寫「未回報」或「未確認」，不寫成已確認。

- **部署日期：** 2026-12-07
- **部署版本 ID：** fb43dcea-0649-4a0f-8d32-749e0f480787
- **commit：** 4fec63a
- **設定：** placement 維持不變（`gcp:us-east4`）。
- **部署是否被接受：** 部署成功（使用者回報）。
- **部署後驗證（已確認的觀察，用假資料，使用者回報；單次觀察）：**
  - 信箱問題：出現確認卡；`wrangler tail` 顯示 `personal_data_confirm_needed`。
  - 按「仍要送出」：放行；tail 顯示 `personal_data_confirmed`。
  - 身分證字號：被擋下；tail 顯示 `personal_data_blocked`。
  - 離校一般問題：三次提問（22:30、22:32、22:38）都得到 `api_overloaded`（503），**一般問題的回答結果未確認**；這三次沒有出現任何個資相關代號。
- **未回報／未確認：**
  - 被擋或僅偵測的請求是否沒有扣每日次數：本次沒有實測。
  - 確認放行後，原問題是否只出現在送給模型的 prompt、不出現在其他地方：以測試為依據，線上未實測。
  - 舊的快取前端是否只顯示文字而沒有按鈕：未確認。
  - Cloudflare 與 Google 那一側是否保存問題內容：未確認。
  - 離校一般問題在部署 F 之後是否能正常回答：部署當晚因 `api_overloaded` 無法確認；已在 2026-12-08 補測，見下一項。
- **離校一般問題補測（2026-12-08，Asia/Taipei，線上版，使用者回報；單次觀察）：** 三個階段各問一題一般問題。
  - 離校：14:08 第一次就成功。
  - 口試後：第一次就成功。
  - 論文上傳：第一次得到 `api_overloaded`（503），第二次成功。
  - 這是單次觀察，三題中有一次 503，**樣本太少，不代表 503 的頻率有改變**。
- **限制（不變）：** 只檢查特定格式；姓名、地址、市話、居留證、刻意閃避擋不住；本機版沒有這項檢查；prompt 條文不是保證；**確認放行後，信箱、手機、學號會原樣送到 Google**。這次驗證只有單次觀察，**不得寫成「已防住個資」**。

### 12.9 部署 G（住宿補助更正、分析表補齊、班別判斷；`DOC_SELECTION` 維持關閉）

> **以下為使用者回報的單次觀察，照實記錄；沒有回報的寫「未回報」，不寫成已確認。**

- **部署日期：** 2026-12-12
- **部署版本 ID：** c75b2cb2-9d51-46be-9f97-f53bc30603de（回滾目標是部署 F：fb43dcea-0649-4a0f-8d32-749e0f480787）
- **commit：** 6cfeb8d
- **設定：** `worker/wrangler.jsonc` 自部署 F（4fec63a）以來沒有改動：placement 維持 `gcp:us-east4`、全站限流 8、每位使用者 3、`DOC_SELECTION` 沒寫（等於關閉）。
- **部署是否被接受：** 是，部署成功。
- **部署前檢查（Claude Code 做，2026-12-12）：** 工作區乾淨、HEAD 與 origin/cloudflare-backend 都是 6cfeb8d；`npm run check` 56 檔、1905 測試全過；`npm run check:config` 通過；wrangler.jsonc 自 4fec63a 無差異。
- **部署前檢查（使用者端）：**
  - `npm audit --omit=dev`：0 個漏洞。
  - `wrangler whoami`：一開始顯示未登入；做 `wrangler login` 後授權成功（登入後未再跑 `whoami`）。
  - `deploy:dry-run`：通過。Total Upload 1048.00 KiB（gzip 186.72 KiB）；13 份文件、口試前 27681／30000；分析表 2839／6000；輸出沒有 `DOC_SELECTION`；限流 3 與 8。
  - `wrangler deploy --message` 是否支援：未回報。
- **內容（自部署 F 以來）：**
  - 生效：博士班學位考試文件住宿補助更正為 3000（4619113，系辦 2026-12-10 回覆）；碩士班學位考試文件納入在職專班（9964e0a）。
  - 休眠（開關關閉時不執行）：選文件模組、語意分析表與 topics（上限 24）、班別判斷 class-gate、`gemini-client`／`model`／`env`／`applog`／`handler`／`index` 的對應改動。
  - 選文件在正式環境**沒有測過**；17.20 的審核狀態是「待重審」，補表後尚未重新評測。
- **部署後驗證（使用者回報，單次觀察，只寫通過／不通過與數字）：**

| # | 項目 | 通過標準 | 結果 |
|---|---|---|---|
| T1 | 未登入打首頁、`/api/meta`、`/api/ask` | 都不是 200 | 通過：三個 curl 都回 302 |
| T2 | 登入後 `/api/meta` | 4 個階段、`library_updated` 為 `2026-11-27`、`stages_placeholder` 為 `false` | 通過：4 個階段、`2026-11-27`、`false` |
| T3 | 離校、口試後、論文上傳各一個一般問題 | 3 題都是回答卡、出處至少 1 個（503 重試次數另記） | 三題最後都有回答卡。離校：第一次 503、第二次回答卡。口試後：第一次 503，第二次是「查不到」卡（tail 出現 `verify_failed`），重問一次是回答卡。論文上傳：第一次回答卡。503 共 2 次、`verify_failed` 共 1 次。出處數：未回報 |
| T4 | 博士班校外口試委員住宿補助上限問 2 次 | 2 次都出現 3000（或 3,000）、都沒有 2000（2,000）、出處含 `ba-phd-final-defense` | 通過：兩次都是回答卡，只出現 3000、沒有 2000，出處含 `ba-phd-final-defense` |
| T5 | 碩士班學位考試問一題並寫明在職專班 | 回答卡、出處含 `master-final-defense-ba-gslm` | 通過：回答卡，出處含 `master-final-defense-ba-gslm` |
| T6 | T3 到 T5 的 `wrangler tail` | `select_call`、`select_invalid`、`select_fallback` 出現 0 次 | 通過：0 次 |
| T7 | 假信箱問一題 | 出現確認卡、tail 有 `personal_data_confirm_needed` | 通過：出現確認卡（tail 是否有該代號：未回報） |
| T8 | 一分鐘內連送 4 題 | 第 4 題左右出現「提問太頻繁」（近似值） | **未驗證**（見下） |
| T9 | 後台 Variables | 沒有 `DOC_SELECTION`；限流 8 與 3 | Variables 沒有 `DOC_SELECTION`；限流 3 與 8 是依 `deploy:dry-run` 的輸出，後台沒有直接看 |
| T10（選用） | Google AI Studio 用量前後各記一次 | 問 N 題，請求數增加 N | 未做 |

- **T8 未驗證的原因：** 正式環境的 UI 在等待回答時鎖住輸入框，無法一分鐘內送出 4 題；用個資確認這種立即回應的請求連送 5 次也沒有觸發限流（可能因個資確認在限流之前回應）。程式比對：`ratelimit.ts`、`cards.ts`、`daily-count.ts`、`guard.ts`、`wrangler.jsonc` 自 4fec63a 無差異；`handler.ts` 的限流（`checkRateLimit` 第 84 行、`checkDaily` 第 130 行）未改，`ask.ts` 的選文件分支在限流之後。有自動測試覆蓋，但真實 Cloudflare 限流綁定無自動測試；11/25 第一次部署後曾實測通過（見 12.1）。
- **仍未確認：**
  - 住宿補助是否為「一晚」：未確認（系辦尚未回覆）。
  - `wrangler deploy --message` 是否支援：未回報。
  - 真實限流綁定在部署 G 之後的行為：未確認（T8 未驗證）。
  - 「開關關閉時不多呼叫模型」：成功的請求在 tail 沒有紀錄，T6 只能證明沒有選文件的失敗紀錄；請求內容與原本相同由自動測試證明。
  - `wrangler logout` 未做；之後若還要部署，登入狀態保留。
- **結論：** 部署 G 已上線，選文件開關關閉、行為同 F；選文件與班別判斷在正式環境沒有測過；17.20 仍是「待重審」。
- **回滾：** `npx.cmd wrangler versions list`，再 `npx.cmd wrangler rollback fb43dcea-0649-4a0f-8d32-749e0f480787 --message "回滾到部署 F"`；G 沒有新的 Durable Object migration。回滾後住宿補助會變回舊內容（2,000 與 3000 並存），這是預期的。
- **限制（不變）：** 只檢查特定格式的個資；姓名、地址、市話、居留證、刻意閃避擋不住；prompt 條文不是保證。這次驗證只有單次觀察，**不得寫成「已防住個資」或「已驗證選文件」**。

### 12.10 部署 H（外觀改版）

> **部署與部署後結果為使用者回報的單次觀察，照實記錄；沒有回報的寫「未回報」，不寫成已確認。**

- **部署日期：** 2026-12-17
- **部署版本 ID：** dcfdcd9d-1746-4be9-8007-34f1790778d4（回滾目標是部署 G：c75b2cb2-9d51-46be-9f97-f53bc30603de）
- **commit：**
  - `edd88966b15583e903f26cb90a52243df703ca12`（feat(web): 外觀改版（東華企管配色、版面與對比度測試））
  - `3fc55effc776a40b25e49c7cc7f33e3c29349da2`（test: 更新題庫題數預期值；docs: 部署前檢查加入 uv run pytest；不影響部署內容）
- **內容（自部署 G 以來）：**
  - 只有外觀改版（`web/style.css`）。
  - `worker/src`、`worker/wrangler.jsonc`、`library/`、`data/` 自部署 G（6cfeb8d）以來沒有改動（2026-12-17 用 `git diff 6cfeb8d edd8896` 比對）。
- **部署前檢查（使用者回報）：**
  - `npm run check`：58 檔、1952 測試全過。
  - `uv run pytest`：913 通過。
  - `npm audit --omit=dev`：0 個漏洞。
  - `deploy:dry-run`：限流 3 與 8。
  - Variables：沒有 `DOC_SELECTION`；模型 `gemini-3.5-flash-lite`。
- **部署後驗證（使用者回報，單次觀察）：**

| # | 項目 | 結果 |
|---|---|---|
| H1 | 未登入打首頁、`/api/meta`、`/api/ask` | 通過：都不是 200 |
| H2 | 登入後 `/api/meta` | 通過：4 個階段 |
| H3 | 一般問題 | 通過：回答卡有綠色邊線與出處 |
| H4 | 假信箱問一題 | 通過：確認卡正常 |
| H5 | 手機寬度 375px（淺色與深色） | 通過：正常 |
| H6 | 深色模式 | 通過：正常 |

- **仍未確認：**
  - 回滾時靜態網頁檔案是否一併回到部署 G：未確認（沒有做過回滾）。
  - 真實限流綁定的行為：這次沒有回報測試（12.9 的 T8 仍是未驗證）。
  - 住宿補助是否為「一晚」：未確認（沒有新的系辦回覆紀錄）。
- **結論：** 部署 H 已上線，改的是外觀；選文件開關維持關閉。
- **回滾：** `npx.cmd wrangler versions list`，再 `npx.cmd wrangler rollback c75b2cb2-9d51-46be-9f97-f53bc30603de --message "回滾到部署 G"`。回滾後重新整理頁面，確認外觀回到改版前。
- **限制（不變）：** 只檢查特定格式的個資；姓名、地址、市話、居留證、刻意閃避擋不住；prompt 條文不是保證。這次驗證只有單次觀察，**不得寫成「已防住個資」或「已驗證選文件」**。頁面上沒有「期末專題原型／非系辦官方服務」字樣，免責文字沒有改。

### 12.11 部署 I（調高每人每分鐘上限、擴大個資偵測）

> **部署與部署後結果為使用者回報的單次觀察，照實記錄；沒有回報的寫「未回報」或「待確認」，不寫成已確認。**

- **部署日期：** 2026-12-28
- **部署版本 ID：** 6c6d9d7b-1b2f-49ea-915f-c6c01071d9aa（回滾目標是部署 H：dcfdcd9d-1746-4be9-8007-34f1790778d4）
- **commit：**
  - `bced7ddf4470b4bec4b11b1e9e926b39d395c3b5`（feat(worker): 擴大個資偵測（市話、居留證格式、護照關鍵字））
  - `48bc9216`（feat(worker): 每位使用者每分鐘上限由 3 調為 6；文件更正每日額度為 300）。部署當下的 HEAD 是否就是這個 commit：使用者未回報，待確認。
- **內容（自部署 H 以來）：**
  1. `USER_LIMITER` 由 3 改為 6，`GLOBAL_LIMITER` 維持 8；`DOC_SELECTION` 仍沒寫（等於關閉）。
  2. 個資偵測新增市話、居留證格式、護照關鍵字，三類都是確認後放行（不一律擋下）；頁面提示與確認卡文字更新。見 `docs/data-handling.md` 1.1。
  3. 文件更正：`gemini-3.5-flash-lite` 每天額度由 500 改為 300（使用者 2026-12-28 的 AI Studio 截圖）；只改文件與註解。
- **部署前檢查（依本機執行結果，由 Claude 回報，使用者據以部署）：**
  - `npm run check`：58 檔、1969 測試全過。
  - `uv run pytest`：913 通過。
  - `npm audit --omit=dev`：0 個漏洞。完整的 `npm audit`（含開發套件）有 3 個 high，來源是 `ws`（經 `miniflare`、`wrangler`），只在開發套件，不在 `--omit=dev` 範圍；沒有處理。
  - `deploy:dry-run`：限流 6 與 8；輸出沒有 `DOC_SELECTION`。
- **限流實際數字：** 部署輸出顯示 `env.USER_LIMITER (6 requests/60s)`、`env.GLOBAL_LIMITER (8 requests/60s)`；來源是 `wrangler deploy` 的終端機輸出（2026-12-28）。後台設定頁沒有另外確認。
- **部署後驗證（使用者回報，單次觀察，使用假資料）：**

| # | 項目 | 結果 |
|---|---|---|
| I1 | 未登入打首頁、`/api/meta`、`/api/ask` | 通過：都不是 200 |
| I2 | 登入後 `/api/meta` | 通過：4 個階段 |
| I3 | 一般問題 | 通過：正常回答 |
| I4 | 假信箱問一題 | 通過：出現確認卡 |
| I5 | 假市話問一題 | 通過：出現確認卡 |
| I6 | 假居留證格式問一題 | 通過：出現確認卡 |
| I7 | 假護照號碼（含關鍵字）問一題 | 通過：出現確認卡 |

- **每天上限：** 每人每天 30 次（`DAILY_USER_LIMIT`）、全站每天 200 次（`DAILY_GLOBAL_LIMIT`）沒有改。每天額度改為 300 後，「Google 的一天與台灣的一天不同，全站上限最壞用到兩次，200 × 2 = 400」超過 300 的問題另行討論，尚未處理。
- **仍未確認：**
  - 真實限流綁定是否真的生效：沿用 12.9 的 T8（未驗證），這次沒有新的驗證。
  - 後台 Variables 是否沒有 `DOC_SELECTION`：這次沒有回報。
  - 系辦公開電話與一般問題不出現確認卡：這次沒有回報（一般問題正常回答，I3）。
  - 頁面提示變長後在手機寬度是否擠版：這次沒有回報。
  - 每人 6 次、全站 8 次的組合下，多人同時使用時是否常被全站上限擋下：未確認。
- **結論：** 部署 I 已上線；選文件開關維持關閉。
- **回滾：** `npx.cmd wrangler versions list`，再 `npx.cmd wrangler rollback dcfdcd9d-1746-4be9-8007-34f1790778d4 --message "回滾到部署 H"`。回滾後限流回到 3 與 8、個資偵測回到只有信箱、手機、學號關鍵字、身分證字號與信用卡號。
- **限制：** 只檢查特定格式的個資；姓名與地址偵測不到，沒有關鍵字的護照號碼、沒有區碼分隔的連續數字市話偵測不到；居留證格式沒有檢查碼、官方來源未確認；刻意閃避擋不住；prompt 條文不是保證。這次驗證只有單次觀察，**不得寫成「已防住個資」**。

### 12.12 部署 J（已部署，2026-12-29；全站每日上限由 200 降為 120）

> **部署日期、版本 ID、部署時的 HEAD 與驗證結果由使用者回報（2026-12-29）；驗證皆為單次觀察。**

- **部署日期：** 2026-12-29。
- **版本 ID：** 20e88ac4-6b0b-4fef-a08f-6faf59e5618f。
- **部署時的 HEAD：** c54c8bf。
- **回滾目標：** 部署 I：6c6d9d7b-1b2f-49ea-915f-c6c01071d9aa。
- **內容（自部署 I 以來）：**
  1. `worker/src/daily-count.ts`：`DAILY_GLOBAL_LIMIT` 由 200 改為 120；`DAILY_USER_LIMIT` 維持 30。其他設定（限流 6 與 8、`DOC_SELECTION` 沒寫）不變。
  2. 理由：Google 對 `gemini-3.5-flash-lite` 的每天上限是 300 次（使用者的 AI Studio，2026-12-28 截圖、2026-12-29 再次確認）。Google 的一天與台灣的一天不同，全站上限在 Google 的一天內最壞會用到兩輪，2 × 120 = 240，留 60 次給直接呼叫 API 的腳本。**這不是保證：** 腳本用超過 60 次，或打開 `DOC_SELECTION`（每題 2 次呼叫）仍可能超過 300。
  3. 影響：每人 30 次時，約 4 位學生用滿就會耗盡全站額度（原本約 7 位）。達上限時學生看到「今天的提問次數已用完」。
- **部署前檢查：** `npm run check`（1969 測試）、`uv run pytest`（913）、`npm audit --omit=dev`（0 個漏洞）、`npm run deploy:dry-run` 皆通過（commit c54c8bf 當時的結果）。
- **部署後驗證（使用者回報，單次觀察）：**

| 項目 | 結果 |
|---|---|
| 未登入的首頁與 `/api/meta` | 通過：不是 200 |
| 登入後一般問題 | 通過：有正常回答卡；前兩次回 503，第三次才成功（503 原因：待確認） |
| 假個資 | 通過：出現確認卡（第一次就通過） |
| 第 121 次是否被擋 | **未實測**（會用掉每日額度；以自動測試為依據） |

- **未確認：** 前兩次 503 的原因（未查 `tail`，不推測）；限流是否真的生效仍沿用 T8 未驗證的說法；第 121 次是否被擋。
- **結論：** 部署 J 已上線；選文件開關維持關閉。
- **回滾：** `npx.cmd wrangler versions list`，再 `npx.cmd wrangler rollback 6c6d9d7b-1b2f-49ea-915f-c6c01071d9aa --message "回滾到部署 I"`。回滾後全站每日上限回到 200。
- **後續工作：** 公開前評估開啟 Gemini 付費方案，屆時重新訂每天上限，並更新頁面的資料使用提示（見 `docs/requirements.md` 未來改進）。
