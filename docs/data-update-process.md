# 資料更新流程

建立日期：2026-12-12。本文件的數值以當天的 repo 為準；程式或設定改了，以程式與設定為準。

## 1. 目的與範圍

- 管的是文件庫 `library/*.md` 的新增與修改，含檔頭與目錄 `library/index.md`。
- 文件庫是回答的唯一依據。資料錯了或前後矛盾，回答就會跟著錯，所以檢查要放在進庫之前。
- 不管原始檔的收集制度，也不重寫部署步驟（部署見 `docs/deployment.md`）。

## 2. 現況與限制

- **矛盾檢查的正式流程目前只有人工比對**，例如在 PowerShell 用關鍵字對照多份文件：

  ```powershell
  Select-String -Path library\*.md -Pattern "住宿" -Encoding utf8
  ```

- **離線矛盾檢查工具：原型已實作，尚未納入正式流程**（見第 7 節）。
- 查詢時使用的是較輕量的模型（`gemini-3.5-flash-lite`，設在 `worker/wrangler.jsonc`），不能期待它在回答時做完整的前後參照，也沒有這個步驟。
- 回答時的出處驗證只確認引文確實出現在文件裡，**不能判斷文件之間有沒有矛盾**，也不能判斷文件本身對不對。
- 關鍵字比對只找得到用詞相同的段落；同一件事換個說法就可能漏掉。

## 3. 更新步驟（依序）

### a. 取得來源

- 來源是系辦提供的檔案或官網公告。原始檔放本機 `raw_docs/`，**不進 repo**（`.gitignore` 已忽略）。
- 記下來源、取得日期、版本日期、可否公開。不可公開的內容不進 repo。
- 由誰負責向系辦收集與確認、多久檢查一次有沒有新版：**待確認**（`docs/requirements.md` 列為待決定）。

### b. 轉成 `library/*.md`

- 轉換工具與是否要第二人校對：**待確認**（`docs/architecture.md`、`docs/requirements.md` 列為待決定）。
- 沿用現有檔頭格式：

| 欄位 | 規定 |
|---|---|
| `id`、`title`、`source`、`version_date`、`public` | 必填；`version_date` 是 `YYYY-MM-DD`，`public` 只能是 `true` 或 `false` |
| `stages` | 適用階段（口試前、口試後、論文上傳、離校）；空清單代表所有階段 |
| `type`、`description` | 有 `index.md` 時必填 |
| `summary`、`topics`、`example_questions`、`not_for` | 語意分析表欄位，見步驟 d |

- 檔頭裡用 `#` 開頭寫註解，記下需要提醒後人的事。
- 同步更新 `library/index.md`：列出每份公開文件，標題與描述要和檔頭一致（建置時檢查）。

### c. 內容與原始來源有出入時

原則：不默默改。要有依據（例如系辦回覆），並留下兩處紀錄：

1. 該文件的檔頭註解。
2. `docs/real-library-checks.md` 的「文件庫與原始 PDF 的差異」一節。

實例（`library/ba-phd-final-defense.md`）：原始 PDF 第 3 頁寫住宿補助上限 2,000 元，另一處寫 3000；系辦 2026-12-10 回覆上限是 3000 元，文件庫改為 3000。是否為「一晚」仍待確認。之後從原始 PDF 重新轉檔時，要保留這項更正。

### d. 更新語意分析表與 topics

只要有一份公開文件寫了分析表欄位，所有公開文件都必須有 `summary`、`topics`、`example_questions`。上限定義在 `worker/scripts/routing.ts`，建置時檢查：

| 欄位 | 上限 |
|---|---|
| `summary` | 80 字 |
| `topics` | 3 到 24 個，每個 16 字 |
| `example_questions` | 3 到 5 題，每題 40 字；不得與 `eval/questions.json` 的題目相同或相近 |
| `not_for`（選填） | 最多 5 項，每項 30 字 |
| 整張表 | 6000 字（2026-12-12 為 2839 字） |

- 欄位內容不可含 `<`、`>` 或控制字元。
- topics 只寫正文裡確實有的主題。
- 分析表初稿由 AI 擬、人工審核。改了內容要更新 `docs/cloudflare-plan.md` 17.20 的審核狀態（目前是「待重審」）。
- 選文件功能目前關閉（`DOC_SELECTION` 未設定），分析表不影響正式版的回答，但建置仍會檢查它。

### e. 確認各階段字數沒有超過上限

- 上限是 `config.toml` 的 `max_prompt_chars = 30000`。
- 每個階段把適用的文件字數加總；`stages` 為空的文件**每個階段都計入**。
- 在 `worker/` 執行 `npm run build:library` 會印出各階段字數。超過上限建置失敗；餘裕少於 1000 字只警告。
- 2026-12-12 的數值（13 份文件）：

| 階段 | 字數 | 餘裕 |
|---|---|---|
| 口試前 | 27681 | 2319 |
| 口試後 | 20937 | 9063 |
| 論文上傳 | 25238 | 4762 |
| 離校 | 18866 | 11134 |

口試前的餘裕最少，新增文件前要先確認放得下。

### f. 前後矛盾檢查（人工）

1. 列出這次改到的事項：金額、天數、期限、份數、分數、學分、應繳表件、承辦單位與分機。
2. 逐項用關鍵字搜尋整個 `library/`。
3. 對照**同階段、同班別**的文件；`stages` 為空的文件也要一起看。
4. 同一份文件內的前後段落也要對照（步驟 c 的實例就是同一份 PDF 內兩處不同）。
5. 班別不同而規定不同，不算矛盾，但要確認文件裡寫明適用班別。
6. 有疑義就問系辦，不自行選一邊。把問題、回覆日期與處理結果記到 `docs/real-library-checks.md`。
7. 系辦尚未回覆的項目，寫明「待確認」。

### g. 執行測試與設定檢查

在 `worker/` 資料夾：

| 指令 | 做什麼 |
|---|---|
| `npm run build:library` | 檢查檔頭、目錄、分析表與字數，產生打包檔 |
| `npm run check` | 建置、型別檢查（`typecheck`）、全部 Worker 測試（`vitest run`） |
| `npm run check:config` | 部署前設定檢查 |

在專案根目錄（本機版共用同一個文件庫）：

```text
uv run pytest
```

**新增文件，或 `version_date` 晚於 2026-12-01 時，既有測試會失敗**，細節見第 6 節。

### h. 部署前後的測試與記錄

- 部署前檢查與部署：`docs/deployment.md` 第 3 節。部署由負責人自己執行。
- 部署後驗證：第 5 節；目前文件庫不是空的，實際要驗的項目可參考第 12 節最近一次紀錄（12.9）。
- 回滾：第 8 節與 12.9 的回滾指令。
- 結果記在第 12 節。沒有驗到的寫「未驗證」，沒有回報的寫「未回報」。
- 針對改到的內容至少問一題，確認回答與出處；人工題目清單在 `docs/real-library-checks.md`。提問會用掉免費額度與每日次數。
- 網頁的「文件庫最後更新日期」取所有文件最大的 `version_date`，部署後核對。

### i. 在 docs 記錄這次更新

寫明：改了哪些文件、為什麼、依據與日期、哪些仍待確認、是否已部署。commit 前先看 `git status`，確認沒有 `raw_docs/`、`logs/`、`.dev.vars`。

## 4. 上線前檢查清單

每次更新複製一份來勾。

- [ ] 來源、取得日期、版本日期、可否公開都已記下；原始檔只在 `raw_docs/`
- [ ] `library/` 檔頭完整，`library/index.md` 已同步
- [ ] 與原始來源的出入已寫在檔頭和 `docs/real-library-checks.md`
- [ ] `topics` 等分析表欄位已更新；有改的話，17.20 審核狀態已更新
- [ ] 各階段字數沒有超過 `max_prompt_chars`（`npm run build:library`）
- [ ] 已做人工矛盾比對；有疑義的已問系辦，未回覆的寫「待確認」
- [ ] `npm run check`、`npm run check:config`、`uv run pytest` 通過；改過的測試預期值有註明原因並經確認
- [ ] `git status` 沒有 `raw_docs/`、`logs/`、`.dev.vars`
- [ ] 負責人依 `docs/deployment.md` 部署，並記下回滾目標版本
- [ ] 部署後針對改到的內容提問確認，並核對「文件庫最後更新日期」
- [ ] 本次更新已記錄：改了什麼、依據、待確認事項、是否已部署

## 5. 交接與維護責任（草案）

| 角色 | 負責事項 | 目前由誰 |
|---|---|---|
| 系辦 | 提供官方來源；確認有疑義的內容 | 對口人：待確認 |
| 維護者（需熟悉本 repo 與 wrangler） | 轉檔、建置、測試、部署、記錄 | 未指定，待確認 |

交接時要確認的項目類別（只列類別；本文件不寫任何金鑰、帳號或信箱）：

- GitHub repo 權限
- Cloudflare 帳號與存取名單
- Gemini API 金鑰由誰持有
- 部署流程（`docs/deployment.md`）

## 6. 已知的更新阻礙（尚未處理）

**以下尚未處理，不在期末前修改。**

測試寫死了文件庫的現況：

| 檔案 | 測試名稱 | 寫死的內容 |
|---|---|---|
| `tests/test_library.py` | `test_real_library_folder_holds_exactly_the_registered_documents` | 文件清單 `REAL_LIBRARY_IDS`；`version_date <= "2026-12-01"` |
| `tests/test_library.py` | `test_real_library_has_okf_index_and_every_document_has_type_and_description` | 文件清單 `REAL_LIBRARY_IDS` |
| `worker/test/build-library.test.ts` | 「真的專案：建置成功，三個產出都不含任何 description（description 只用在 index）」 | `index.md` 條目 13 個 |
| `worker/test/routing.test.ts` | 「建置成功，每一份公開文件都有分析表，id 與文件庫一致」 | 文件 13 份 |

- 新增或移除文件，上面的測試會失敗；`version_date` 晚於 2026-12-01 也會讓第一個測試失敗。
- 修改預期值時要在測試裡註明原因並經負責人確認，不要為了讓測試通過而放寬其他檢查。
- **口試前階段的字數餘裕少：** 27681／30000，剩 2319 字（2026-12-12）。新增這個階段會載入的文件（含 `stages` 為空的）很容易超過上限，超過會建置失敗。

## 7. 離線矛盾檢查工具（原型已實作，尚未納入正式流程）

在本機手動執行，用在資料進庫前；**不在查詢路徑上**，不打包進 Worker，也不會被測試或任何 npm 指令自動執行。第 3 節步驟 f 的人工比對仍然要做。

### 檔案

- `worker/scripts/check-contradictions.ts`：入口。讀文件庫、寫報告、連網。
- `worker/scripts/contradiction-lib.ts`：分組、組請求、檢查引文、產生報告。沿用 `worker/src/gemini-client.ts` 的呼叫路徑。
- `worker/test/contradiction-lib.test.ts`、`worker/test/contradiction-isolation.test.ts`：不連網的測試。

### 用法

在 `worker/` 資料夾。預設只印計畫（每一組的文件、字元數、呼叫次數），不呼叫任何 API、不需要金鑰：

```powershell
npx.cmd tsx scripts/check-contradictions.ts
```

要同時給 `--yes`、`--model`、`--out` 才會呼叫。`--model` 沒有預設值；`--out` 必須是 repo 外、還不存在的檔案的絕對路徑：

```powershell
npx.cmd tsx --env-file=.dev.vars scripts/check-contradictions.ts --yes --model gemini-3.6-flash --out C:\某個資料夾\candidates.md
```

- 分組：四個階段各一組（`stages` 為空的文件每組都有），加一組「全部文件」，一輪 5 次呼叫。
- `--stage`：只跑指定的組，可重複或用逗號分隔，例如 `--stage 離校,全部文件`。
- `--library`：改讀另一份文件庫（repo 外的絕對路徑）。
- 其他：`--max-calls`（預設 10，上限 20）、`--gap` 兩次呼叫的間隔秒數（預設 15）。
- 金鑰由 Node 的 `--env-file` 載入，工具本身不開 `.dev.vars`、不印金鑰。只送公開文件。

### 輸出代表什麼

- 只輸出「候選清單」給人確認，**不判斷哪一邊正確**，不修改任何資料。
- 列為候選的引文，程式已驗證確實出現在所引文件中；**這不代表兩段真的矛盾**。找不到的引文另列一區，不算有效結果。
- 沒列出來不代表沒有矛盾。

### 實測摘要

- 對真實文件庫跑一輪：5 組中 4 組完成（離校後來補跑完成）；「全部文件」那組以 `api_invalid_argument` 失敗，**原因未確定**。
- 有效候選共 10 條：5 條是班別或適用對象不同、1 條值得問系辦、4 條是工具誤讀。
- 另有 1 條引文未驗證，已排除。
- 人為放入住宿補助矛盾的測試：1 次有效試驗中有列出。輸出有隨機性，不能由此推論整體效果。

### 限制

- 誤報偏多，每一條都要人回原文確認。
- 輸出有隨機性，重跑可能得到不同的清單。
- 跨階段的文件組合沒有被比對到（「全部文件」那組的失敗尚未解決）。
- 與線上服務共用同一把金鑰的額度，**不可在展示期間執行**。免費層的次數限制依 `docs/cloudflare-plan.md` 記錄（未重新查證官方），以 AI Studio 當下顯示為準。

## 8. 限制與誠實聲明

- **不宣稱文件庫已經沒有矛盾。** 正式流程只有人工比對；第 7 節的原型工具沒列出來，也不代表沒有矛盾。
- 不寫沒有量過的準確率或百分比。
- 碩士班國際組修業要點（已取得英文版）尚未納入文件庫：字數上限與英文出處驗證的問題未解決。
- 離校資料目前只有註冊組 115-1 學期版本；換學期時要更新。
- 校外考試委員住宿補助 3000 元是否為「一晚」，仍待系辦確認。
