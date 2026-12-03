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
