# CLAUDE.md

企管系研究生離校 SOP 問答 agent：本機網頁，學生選階段、輸入問題，agent 只根據文件庫回答並附出處。

## 開始任何工作前

先讀 `docs/architecture.md` 和 `docs/requirements.md`。兩份文件寫「待決定」的地方不要自己填，要問。

## 五項防護

程式裡的五項防護，各自用「開始／結束」註解標出，例如：

```python
# 防護 1 開始：暫存資料夾
...
# 防護 1 結束
```

1. 暫存資料夾
2. 權限限制
3. 問題當資料
4. 輸出檢查
5. 網頁文字清洗與請求來源檢查

一開始五項全部開啟。沒有被要求，不要關閉、繞過或放寬任何一項。

## Git

- 不要 commit `raw_docs/`、`logs/`、`.dev.vars` 和不可公開的文件。
- commit 前先看 `git status`，確認沒有上面這些檔案。

## 金鑰

本 branch（`cloudflare-backend`）的 Worker 需要 Google Gemini API 金鑰（`GEMINI_API_KEY`），這是老師的要求。main 的本機版（`claude -p`）仍然不需要任何金鑰。

- 金鑰只放兩處：本機的 `worker/.dev.vars`（已被 git 忽略）和 Cloudflare Worker 的 secret。兩處都由使用者自己填，Claude 不填。
- 不要讀取或印出任何金鑰或 token，不要建立含金鑰值的檔案，不要要求使用者把金鑰貼進對話。`.dev.vars` 只建空檔；範本 `.dev.vars.example` 只寫變數名稱，不寫值。
- 金鑰不得出現在 repo、前端、API 回應或紀錄中。測試只用假值。
- `.claude/settings.json` 已 deny 讀取與編輯 `.dev.vars*`、`.env*`，不要繞過。

## 文件庫

文件庫的文件以檔頭（`source`、`version_date`、`public`）為準，不要另外維護第二份清單。
