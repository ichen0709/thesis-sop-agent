# 提示詞評測（prompt evaluation）

用同一份題庫、同一套評分規則，比較兩條路徑的回答品質：

- **Gemini 路徑**：Worker 的管線（`worker/scripts/eval-gemini.ts`），模型固定為部署中的 `gemini-3.5-flash-lite`。
- **Claude 路徑**：本機版的 `claude -p`（`eval/run_claude.py`），先用 `claude-sonnet-5-5`，再用 `claude-haiku-5-5`。

目前只完成**第一階段（基礎建設）**：題庫、題庫檢查、評分規則、兩條執行路徑、結果存放與雜湊紀錄。**還沒有跑過任何評測**，也還沒有任何分數。提示詞、出處驗證規則與正式程式都沒有改。

## 1. 檔案

| 檔案 | 內容 | 進 git |
|---|---|---|
| `eval/questions.json` | 調整用題庫（`split: "tune"`） | 是 |
| `eval/holdout.json` | 保留驗證題（`split: "holdout"`），由使用者出題 | **否**（見下） |
| `eval/run_claude.py` | Claude 路徑的執行程式 | 是 |
| `worker/scripts/eval-lib.ts` | 題庫格式與檢查、評分、彙總、雜湊、Gemini 路徑流程（純邏輯，不碰檔案與網路） | 是 |
| `worker/scripts/eval-gemini.ts` | Gemini 路徑的進入點 | 是 |
| `worker/scripts/eval-score.ts` | 評分的進入點（兩條路徑共用） | 是 |
| `worker/.live-samples/eval/<run_id>/raw.json` | 每次執行的原始紀錄（**含回答原文**，給人工複查） | 否（已被忽略） |
| `worker/.live-samples/eval/<run_id>/scores.json` | 評分結果（只有數字、題號與代號） | 否（已被忽略） |

`eval/holdout.json` 已列在 `.gitignore`：**調整期間不進 git，定案後由使用者決定**。檔案存在才載入，不存在照常運作。Claude 不建立、不讀這個檔案的內容；測試也一律當作它不存在。

評測腳本只由使用者手動執行：不在 `package.json` 的任何指令裡，不被測試匯入，不進 Worker 打包（`worker/test/eval-isolation.test.ts` 檢查）。

## 2. 執行前必讀

- **每個腳本預設只印計畫**（題數、呼叫次數、預估時間），不呼叫模型、不寫檔；要加 `--yes` 才真的執行。
- **Gemini 額度**：評測用的金鑰如果與線上網站是同一把，**兩者共用同一份免費額度**。展示或重要使用期間不要跑，避免網站因額度用完而無法回答。
- **Claude 額度**：Claude 路徑每一次呼叫都是一次 `claude -p`，**會用掉 Claude Code 的額度**。**第一次執行只跑 5 題**（`--limit 5 --repeat 1`），確認流程與費用後再擴大。
- 額度、金鑰或登入錯誤會立刻停止；連續 3 次逾時或錯誤也會停止。已完成的部分每筆都會寫進 `raw.json`。

## 3. 怎麼跑

Gemini 路徑（在 `worker/`，金鑰由 Node 的 `--env-file` 載入；程式本身不開 `.dev.vars`）：

```powershell
npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts                               # 只印計畫
npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts --limit 5 --repeat 1 --yes    # 先跑 5 題
npx.cmd tsx --env-file=.dev.vars scripts/eval-gemini.ts --yes                         # 調整用題庫全部，每題 3 次，間隔 25 秒
```

Claude 路徑（在專案根目錄；`--model` 必填，只接受 `claude-sonnet-5-5`、`claude-haiku-5-5`）：

```powershell
uv run python eval/run_claude.py --model claude-sonnet-5-5                            # 只印計畫
uv run python eval/run_claude.py --model claude-sonnet-5-5 --limit 5 --repeat 1 --yes # 第一次：5 題
uv run python eval/run_claude.py --model claude-haiku-5-5 --yes
```

共用參數：`--split tune|holdout|all`（預設 `tune`）、`--repeat 1~5`（預設 3）、`--only t-01,t-02`、`--limit N`。Gemini 另有 `--gap 秒數`（5~600，預設 25）。

評分（在 `worker/`，不呼叫模型）：

```powershell
npx.cmd tsx scripts/eval-score.ts --run <run_id>                         # 只印計畫
npx.cmd tsx scripts/eval-score.ts --run <run_id> --yes                   # 寫 scores.json
npx.cmd tsx scripts/eval-score.ts --run <run_id_A> --run <run_id_B> --yes   # 兩次一起；雜湊相同才出比較
```

## 4. 兩條路徑不公平之處

兩條路徑無法完全對等。以下 9 項寫在 `eval-lib.ts` 的 `UNFAIRNESS`，**每一份 `scores.json` 都附上**，評分指令也會提示。

1. **模型**：Claude 路徑必須用 `--model` 指定（帳號預設模型會變）；另記錄 `claude --version`。Gemini 固定 `gemini-3.5-flash-lite`。
2. **輸出格式機制不同**：Gemini 用 `response_format`（schema 由 zod 產生）；Claude 用 `--json-schema`（schema 由 pydantic 產生）。兩份 schema 不相同，見第 6 節。
3. **Claude Code 的結構化輸出**：帶 `--json-schema` 時，Claude Code 會經由一個工具回傳結果，可能另外送出說明文字並重試，見第 7 節。Gemini 是單次請求。
4. **取樣溫度**：兩邊都沒有設定，各用預設（Gemini 不送 temperature；`claude -p` 不能設定）。
5. **思考與輸出上限**：Gemini 為 `thinking_level` low、`max_output_tokens` 4096（含思考）；Claude 用 Claude Code 的預設，沒有設定上限。
6. **長度限制**（答案 800 字、項目 200 字）只在 Worker 管線。評分端對兩條路徑都套用同一個檢查，管線狀態與評分結果分開記錄。
7. **逾時**：Gemini 60 秒、Claude 120 秒。逾時算基礎設施錯誤，不算品質失敗。
8. **錯誤類型不同**（例如 Gemini 的 503 忙線、Claude 的額度或登入錯誤）：一律另外統計，不算品質失敗。
9. **文件庫與題庫**：兩邊都讀工作區的 `library/` 與 `eval/`。每次執行記錄雜湊；雜湊不同的兩次執行不出比較。

## 5. 題庫與評分規則

### 題庫

- 每題欄位：`id`、`split`、`group`（選填，同一個意思的不同問法）、`stage`、`question`、`expected_status`、`expected_docs`、`min_docs_cited`、`key_facts`（每項是 `any_of` 寫法清單）、`forbidden`（`phrases`、`no_digits_in_model_text`）、`origin`、`author`、`confirmed`。
- `eval/questions.json` 由 `docs/real-library-checks.md` 的題目轉來：第 1~27 題，加上第 29 題的另外 5 種問法（與第 21 題同一個 `group`），共 32 題。第 28 題是畫面擋下（沒選階段，不呼叫模型），不列入。
- `key_facts` 是 Claude 從公開文件整理的**候選**，全部 `confirmed: false`。**只有 `confirmed: true` 的題目會計分**；由使用者逐題確認後改成 true。
- vitest 對照真實文件庫檢查題庫：階段在選單裡、`expected_docs` 是公開文件且該階段會被選到、每個關鍵事實至少有一種寫法出現在預期文件的內文（NFKC、去空白、不分大小寫）、預期查不到或範圍外的題目不能有預期文件或關鍵事實。

### 每一筆的評分

模型回應由評分端重新跑一次與網站相同的出處驗證、適用欄清理與長度／網址檢查（不採信管線自己的判定），然後：

| 情況 | 結果 |
|---|---|
| 逾時、忙線、額度、登入等 | 基礎設施錯誤，另外統計，不進分母 |
| 回應格式不對 | `bad_format`（失敗） |
| 出處驗證沒過 | `verify_failed`（失敗） |
| 狀態與預期不同 | `status:<預期>-><實際>`（失敗） |
| 引用到的預期文件少於 `min_docs_cited` | `expected_docs_not_cited` |
| 關鍵事實沒寫進回答文字 | `fact_missing`；只出現在引用原文裡是 `fact_only_in_quote`，兩者都列入人工複查 |
| 出現禁止詞 | `forbidden_phrase` |
| 預期查不到／範圍外，模型文字卻出現數字 | `digits_in_model_text` |
| 長度或網址檢查沒過 | `content:<代號>` |

全部都沒有才算通過。

### 彙總（`scores.json`）

通過率（整體、依 split、階段、預期狀態）、關鍵事實命中率、失敗類型次數、重複執行的一致性（狀態一致的比例、全過／全不過／有過有不過的題數）、逐題通過次數、人工複查清單（題號、第幾次、代號）、基礎設施錯誤次數、未確認題數，以及第 4 節的 9 項。**沒有回答原文。**

## 6. 兩條路徑的 JSON schema 比較

兩份 schema **不是逐位元組相同**（2026-12-03 比較）：

| 項目 | Gemini（zod，draft-7） | Claude（pydantic） |
|---|---|---|
| 結構 | 全部展開 | 用 `$defs` 與 `$ref` |
| `title` | 沒有 | 每個欄位都有 |
| 頂層 `required` | 七個欄位全部 | 只有 `status` |
| 期限的 `term` | required，型別 string 或 null | 選填，`anyOf` string／null，預設 null |
| `cite` 的整數 | 有上下界 ±9007199254740991 | 沒有 |
| `maxLength` | 沒有 | 沒有 |
| `status` 的值 | 相同 | 相同 |
| `additionalProperties: false` | 有 | 有 |

## 7. `claude -p --json-schema` 是否另加文字

**部分確認，其餘未確認。**

- 已確認（Claude Code 2.1.335 的程式內容）：帶 `--json-schema` 時有一個名為 `StructuredOutput` 的工具，工具說明要求模型在回應最後呼叫它一次，以指定格式回傳結果；也有「格式驗證失敗就重試，超過次數才失敗」的邏輯。所以除了 `--system-prompt` 之外，模型很可能還會收到這段工具說明。
- **未確認**：這個模型在執行時是否真的走這條路、是否還加了其他系統文字、實際重試幾次。

## 8. 雜湊與可重現

每次執行的 `raw.json` 記錄：`run_id`、路徑、模型、CLI 版本（Claude）、git commit 與是否有未提交修改、文件庫雜湊、題庫雜湊、保留驗證檔雜湊（不存在為 null）、系統提示詞雜湊、split、repeat、開始時間。

- 文件庫雜湊：`library/` 底下所有 `.md`（含 `index.md`，不含封存資料夾），依路徑排序後串接「路徑 \0 內容 \0」取 SHA-256。換行一律轉成 `\n`，所以 CRLF 不影響。TypeScript 與 Python 算法相同，兩邊測試用同一組輸入核對。
- 評分時，文件庫或題庫的雜湊與執行時不同就拒絕評分；兩次執行的雜湊不同就不出比較。

## 9. 選文件的評測（`measure-selection.ts`，2026-12-08）

評估 `DOC_SELECTION`（見 `docs/cloudflare-plan.md` 17.20）的工具。與上面的提示詞評測是兩件事：這裡只量「選對文件」與「打開開關後最終卡片有沒有變差」，不評回答品質（不比對 `key_facts`）。

- **檔案：** `worker/scripts/measure-selection.ts`（入口）、`worker/scripts/selection-lib.ts`（邏輯）；離線測試 `worker/test/selection-lib.test.ts`、`worker/test/selection-isolation.test.ts`。只由使用者手動執行，不放進 `package.json`，不進 Worker 打包。
- **題庫：** 只讀 `eval/questions.json`；程式裡沒有保留驗證題庫的名稱，讀檔白名單只有四個檔案（`eval/questions.json`、`data/stages.json`、`data/contact.json`、`config.toml`），有測試。只計入 `confirmed: true` 的題；沒確認的只回報題數（`unconfirmed_not_scored`）。**程式不修改題庫，`confirmed` 由使用者自己改。**
- **用法（在 `worker/` 資料夾，PowerShell）：**
  - `npx.cmd tsx --env-file=.dev.vars scripts/measure-selection.ts`：乾跑，只印計畫（題數、各模式的呼叫次數、預估時間、佔每日額度的比例、沒指定班別名單），不呼叫、不要求金鑰。`--dry-run` 同義。
  - `--holdout <絕對路徑>`：改用 repo 外的保留驗證題庫（取代調整用題庫），可和乾跑、`--select-only`、`--e2e`、`--only`、`--repeat` 併用。格式同 `eval/questions.json`，每題 `split` 必須是 `"holdout"`，只計分 `confirmed: true`。相對路徑與 repo 內的路徑會被拒絕；**不寫任何結果檔**；題庫檢查失敗時印 `[題庫問題] qid=… code=…`（不帶任何值）。逐題輸出含 `expected` 文件代號，要保持題庫未曝光時只分享彙總行。這個選項和 `eval-gemini.ts` 的保留驗證題庫互不相干。
  - `--class-gate`：套用正式流程的班別判斷。乾跑多印 `[班別判斷名單]`（只有題數與題號）；問題沒指定班別的題不呼叫選文件（`via=no_class`）。不給時行為不變。
  - `--select-only --yes`：每題只做選文件那一次呼叫（召回、精確、成功率）。
  - `--e2e --yes`：同一題在開關關閉與打開下各跑一次完整的 `ask()`（每題 3 次呼叫）。**要明確寫 `--select-only` 或 `--e2e` 才會真的呼叫**（沒寫會被拒絕，`need_mode`）。
  - `--only t-01,t-02`、`--repeat 1~3`（預設 1）、`--gap 秒數`（5 到 600，預設 15，**每次呼叫之間**都等）、`--max-calls N`（預設上限 100；計畫次數超過時必須同時給 `--yes` 與明確的 `--max-calls`，絕對上限 400）。
  - 停止碼：`api_auth`、`api_rate_limited`、`api_quota_exceeded`、`api_failed_precondition`、`api_not_found`、`api_invalid_argument` 立刻停；連續 3 次逾時（`three_timeouts`）、連續 5 次 `select_invalid`（`five_select_invalid`）、用完總次數（`max_calls_reached`）也停。
- **輸出只有數字、固定代號、題號與文件 id**（不含題目、回答、引文、文件內容、分析表內容；有哨兵字串測試）。結果另存 `worker/.live-samples/clean/measure-selection.json`（已被 git 忽略）。輸出的行：
  - `[題數]`：總題數與「有效題數」（同一個 `group` 的題算一題）並列，分別列有 `expected_docs` 與沒有的；沒確認的題數另列。
  - `[逐題]`：題號、階段、輪次、`via`（`selected` 選文件成功／`fallback` 退回全部／`skipped` 候選不到 2 份）、選中的 doc id、expected 的 doc id、`hit`（`hit` 全中／`partial` 只中一部分／`miss` 全漏／`none` 預期為空）、漏掉的 id、選中份數、涵蓋班別數、是否判定為未指定班別、選文件失敗的代號；`--e2e` 另有開／關的最終卡片類型。
  - `[召回]`：嚴格召回（包含所有 expected_docs）、有效題數版（group 先平均）、部分召回、精確。兩種視角：`in_prompt`（實際放進 prompt 的，退回的也算）與 `selection_only`（只算選文件成功的）。
  - `[候選不含預期]`：expected_docs 根本不在該階段候選裡的題（題庫資料問題，不是選文件的錯）。
  - `[選文件]`：呼叫數、成功數與成功率、`select_invalid`、`select_fallback`、`max_tokens` 次數，以及其他模型失敗代號各幾次。
  - `[份數]`、`[選滿上限]`（選滿上限的題號，上限是 `MAX_SELECTED_DOCS`，目前 4 份；其中 expected 數量達到上限的題號，欄位名 `expected_ge_cap`；以及其中有漏選的題號）、`[空預期]`（expected_docs 為空的題：選到幾份的分布與各文件被選到的次數，**不判對錯**）、`[未指定班別]`（名單與選中文件涵蓋的班別數）。
  - `[prompt]`、`[成本]`：回答 prompt 字數（選中 vs 該階段全部）與比例；`--e2e` 才有 token（API 回報的用量）與延遲（每題兩次呼叫加總，開／關各一欄，中位數與最大值）。
  - `[端到端]`：開／關最終卡片類型一致的題數、`關>開` 的轉換矩陣（例如 `answer>no_info` 是退步）、各自與預期狀態吻合的題數、`verify_failed` 次數。
- **「沒指定班別」是暫定的關鍵字判定：** 題庫沒有班別欄位，題目文字沒有出現「運籌、博士、碩士、在職、國際組、企管」就算沒指定。名單每次都會印出來，**請人工核對**；另有一份強制名單（`FORCED_UNSPECIFIED`，t-30 到 t-35，使用者 2026-12-08 在線上觀察到的問法），名單內的題一律視為沒指定班別，優先於關鍵字規則（t-30 的題目文字有「碩士」，單靠關鍵字會被當成有指定）；它可能抓錯（例如題目沒寫班別但答案其實只適用一個班別）。「涵蓋幾個班別」讀文件本文第一行「適用班別：…」，寫「兩者皆適用」的文件不算專屬班別，同樣是暫定算法。
- **未確認 / 限制：** 題數少（有 `expected_docs` 的題約 27 題，其中 6 題屬同一個 group），一題差約 3.7 個百分點，單次結果不能當結論；分析表是在讀過公開文件後擬的，用調整用題庫調表再評分會高估，保留驗證題庫要留到最後一次；`--e2e` 的 token 只有回答那次的用量，沒有只算 token 不呼叫的介面；沒有量回答品質；延遲是這台機器到 Google 的實測值，不代表 Worker 上的延遲。
- **額度：** 呼叫次數與對免費層（每分鐘 15 次、每天 300 次，2026-12-28 由 500 更正，來源是使用者的 AI Studio 截圖）的估算見 `docs/cloudflare-plan.md` 17.20。`.dev.vars` 的金鑰若與線上網站同一把，會共用額度；展示或有人在用的時候不要跑。

### 9.1 實測紀錄（2026-12-08，tune 題的單次觀察，不是上線決定）

以下由使用者回報。日期 2026-12-08（Asia/Taipei），線上 Gemini，開關由評測腳本模擬（正式環境的 `DOC_SELECTION` 沒有打開）。題目只有調整用題庫（`eval/questions.json`），**沒有用保留驗證題庫**。每題只跑 1 輪。

1. **`--select-only`，32 題 1 輪：**
   - 選文件成功 31/32（1 次逾時，退回「該階段全部放入」）；`select_invalid` 0；`max_tokens` 0。
   - 嚴格召回（實際放入 prompt）26/27（96.3%；有效題數版 95.5%）。漏選 1 題：t-14（只選 2 份，缺 `thesis-upload-guide`）。
   - 平均選中 1.69 份。回答 prompt 平均 6,066 字；全放入平均 26,554 字（選中約佔 23%）。
2. **`--e2e`，t-01 到 t-20，中途停止，沒有彙總，只有逐題結果：**
   - 可比較的 14 題中，13 題開／關兩邊一致；1 題（t-14：選文件 503，退回，兩邊實際 prompt 相同）關閉是 `no_info`、打開是 `answer`，視為模型波動。
   - 6 題至少一邊遇到 503。
3. **`--e2e` 補跑 18 題（t-06、t-09、t-10、t-16、t-17、t-19、t-21 至 t-29e）：**
   - 嚴格召回 14/14。選文件成功 16/18（2 次 503，退回）。
   - 回答 prompt 平均 6,444 字（全放入 27,112 字）。
   - 輸入 token 平均 4,156（關閉 18,684）；中位數 4,467（關閉 20,216）；**有 7 筆缺用量資料**。
   - 延遲：中位數 打開 8,511 ms、關閉 7,348 ms；最大值 打開 51,631 ms、關閉 30,678 ms。
   - 端到端一致 14/18；沒有 `answered` 變 `no_info`；`no_info` 變 `answered` 2 題（其中 t-29d 是退回，兩邊 prompt 相同，視為波動）。`verify_failed`：關閉 1、打開 0。
4. **限制：**
   - 每題只跑 1 輪；選文件的結果每次不完全相同。
   - 尚未量到未指定班別的題（t-29d 該輪選文件遇到 503）。
   - 503 的影響未確定。
   - 沒有用保留驗證題庫。
   - 第 2、3 項的 e2e 不是一次完整的 32 題彙總（第 2 項中途停止，第 3 項補跑 18 題）；兩項的題目有重疊（例如 t-06、t-09、t-10、t-16、t-17、t-19），不能直接相加。

### 9.2 holdout 驗證與班別判斷（2026-12-11 至 12-12）

> 以下全部是使用者回報的單次觀察，只寫彙總數字。本節不寫任何保留驗證題的題目、題號、標準答案或文件代號；結果只報題數，不報百分比。

**1. 保留驗證（holdout）結果**

- 題庫：18 題（15 題自擬、3 題來自表單），存在 repo 外，由 `--holdout` 讀取。
- 做法：選文件 select-only 跑 3 輪，共 54 次呼叫，成功 53 次（1 次 503，退回全放）。
- 嚴格全中：selection-only 27/47；in_prompt 28/48。
- 平均選 2.15 份；prompt 字數約占全部文件的 25%。
- 依類別（嚴格全中）：

| 類別 | 結果 |
|---|---|
| 沒指定班別，且班別不同答案不同 | 7/24 |
| 不分班別 | 9/12 |
| 明確班別 | 12/12 |

**2. 發現**

- 沒指定班別的規則類問題，路由器系統性漏選博士班文件（多題三輪一致）。
- 補表（見 9.1 之後的 topics 補齊）後，t-34 沒有改善；原因是路由器的判斷，不是分析表缺詞。
- 補表新增的泛用詞「相似度比對」造成一題多選。
- 一題因上傳說明有「審核」字樣而只選了上傳說明；審核天數寫在口試文件，所以答案會變成查不到。

**3. 這份 holdout 不是完全乾淨**

- 部分題目的主題（提前畢業、共同指導、校外委員補助）在補表時已被覆蓋。
- 一題是模糊題，只評選文件。
- 樣本小，只報題數。

**4. 混合模式 class-gate**

- 做法：問題有明確提到班別才做選文件，其餘放該階段全部文件。關鍵字清單在看分類結果之前固定。
- 離線對照既有結果：寫班別的 20 題（調整題庫 16、holdout 4）沒有漏選。調整題庫有 18/38 題寫班別，holdout 有 4/18。
- **此設計是看完 holdout 的失敗後才做的，所以 holdout 整體結果不能當作它的獨立驗證。**

**5. 小型實測（e2e，`--class-gate`，兩次）**

- 寫班別的題目走選文件；沒寫班別的題目全放，且沒有多呼叫。
- 第一次因 503 無法比較。
- 第二次 4 題中，3 題兩邊都有回答，1 題僅關閉側 503；開啟側 4 題都符合預期。
- 平均輸入 token 約 10.4k（開）對 20.1k（關）；其中只有寫班別的 2 題實際有選文件。
- 單次觀察。

**6. 結論與限制**

- 選文件開關目前不開（`DOC_SELECTION` 預設關閉），正式環境的行為同部署 F。
- 限制：樣本小、單次觀察、部分題目已見過、503 影響結果。
- 不能寫成「已驗證選文件」。17.20 的審核狀態仍待重審。
- **2026-12-12 決定：** DOC_SELECTION 維持關閉；班別判斷與語意分析表已隨部署 G 進入正式版本但休眠；若日後要開啟，需改 wrangler.jsonc（GLOBAL_LIMITER 7）、調整兩個測試預期值、再部署並在正式環境測試。
  理由：寫班別的題目才會用到選文件；實際可省字的比例有限；示範時多一次模型呼叫會增加 503 與延遲的風險；觀眾看不到差別。選文件在正式環境沒有測過，這不是「已驗證選文件」。
