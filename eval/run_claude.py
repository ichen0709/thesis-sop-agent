"""提示詞評測：本機 Python 路徑（claude -p，Claude）。只由使用者手動執行。

用法（在專案根目錄）：
    uv run python eval/run_claude.py --model claude-sonnet-5-5                    只印計畫（題數、呼叫次數），不呼叫 claude
    uv run python eval/run_claude.py --model claude-sonnet-5-5 --limit 5 --repeat 1 --yes   第一次：只跑 5 題
    uv run python eval/run_claude.py --model claude-haiku-5-5 --yes               調整用題庫全部，每題 3 次
    其他參數：--split tune|holdout|all（預設 tune）、--repeat 1~5（預設 3）、--only t-01,t-02、--limit N

- 會用掉 Claude Code 的額度（每次呼叫 = 一次 claude -p）。沒加 --yes 只印計畫。
- 走正式的 SubprocessRunner（五項防護照舊），只在執行時把模型換成 --model 指定的版本；不改 config.toml。
- 用和網站相同的 SYSTEM_PROMPT、build_prompt、選文件與出處驗證；結果寫到 worker/.live-samples/eval/<run_id>/raw.json
  （已被 git 忽略；含回答原文，給人工複查用）。終端機只印題號、代號與數字。
- 評分用 worker/scripts/eval-score.ts（和 Gemini 路徑同一套規則）。規則與不公平之處見 docs/prompt-eval.md。
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import re
import subprocess
import sys
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from sop_agent.ask import load_stages  # noqa: E402
from sop_agent.cards import clean_text  # noqa: E402
from sop_agent.config import Config, load_config  # noqa: E402
from sop_agent.library import ARCHIVE_DIR_NAME, load_library  # noqa: E402
from sop_agent.prompt import SYSTEM_PROMPT, build_prompt, validate_stage  # noqa: E402
from sop_agent.runner import Runner, RunnerError, SubprocessRunner  # noqa: E402
from sop_agent.schema import SchemaError, extract_payload, json_schema_text, parse_model_response  # noqa: E402
from sop_agent.selector import SelectionStatus, select_documents  # noqa: E402
from sop_agent.verify import verify  # noqa: E402

RAW_FORMAT = 1
BANK_FORMAT = 1
QUESTIONS_FILE = "eval/questions.json"
HOLDOUT_FILE = "eval/holdout.json"  # 使用者出題；調整期間不進 git。存在才載入
ALLOWED_MODELS = ("claude-sonnet-5-5", "claude-haiku-5-5")
DEFAULT_REPEAT = 3
MAX_REPEAT = 5
SAMPLES_DIR = ROOT / "worker" / ".live-samples"
_ID = re.compile(r"[a-z][a-z0-9-]{1,40}")
# claude 外層結果本身的錯誤（額度、登入、不是 JSON）算基礎設施錯誤；找不到模型內容算模型的格式問題
_ENVELOPE_ERRORS = {"外層結果不是 JSON", "外層結果必須是物件", "claude 回報錯誤"}
_KEY_PATTERN = re.compile(r"AIza[0-9A-Za-z_-]{10,}|sk-ant-[0-9A-Za-z_-]{10,}")


class BankError(Exception):
    pass


# ---- 雜湊（與 worker/scripts/eval-lib.ts 相同算法） ----

def _lf(text: str) -> str:
    return text.removeprefix("﻿").replace("\r\n", "\n").replace("\r", "\n")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def library_hash(files: list[tuple[str, str]]) -> str:
    """library/ 底下所有 .md（含 index.md，不含封存資料夾）依路徑排序，逐一串接「路徑 \\0 內容 \\0」。"""
    return sha256_hex("".join(f"{rel}\0{_lf(text)}\0" for rel, text in sorted(files)))


def text_hash(text: str) -> str:
    return sha256_hex(_lf(text))


def read_library_files(library_dir: Path) -> list[tuple[str, str]]:
    out = []
    for p in sorted(library_dir.rglob("*")):
        rel_parts = p.relative_to(library_dir).parts
        if not p.is_file() or not p.name.endswith(".md") or ARCHIVE_DIR_NAME in rel_parts[:-1]:
            continue
        out.append(("/".join(rel_parts), p.read_bytes().decode("utf-8")))
    return out


# ---- 題庫（完整檢查在 vitest：worker/test/eval-lib.test.ts） ----

def parse_bank(text: str, expected_split: str) -> list[dict[str, Any]]:
    try:
        raw = json.loads(text)
    except json.JSONDecodeError:
        raise BankError("not_json") from None
    if not isinstance(raw, dict) or raw.get("format") != BANK_FORMAT or not isinstance(raw.get("questions"), list):
        raise BankError("bad_top_level")
    out = []
    for i, q in enumerate(raw["questions"]):
        if not isinstance(q, dict) or not isinstance(q.get("id"), str) or not _ID.fullmatch(q["id"]):
            raise BankError(f"#{i + 1}:bad_id")
        if q.get("split") != expected_split:
            raise BankError(f"{q['id']}:wrong_split")
        for key in ("stage", "question"):
            if not isinstance(q.get(key), str) or not q[key].strip():
                raise BankError(f"{q['id']}:bad_{key}")
        out.append(q)
    return out


def load_banks(root: Path) -> tuple[list[dict[str, Any]], str, str | None]:
    """回傳 (題目, questions.json 雜湊, holdout.json 雜湊或 None)。"""
    qpath = root / QUESTIONS_FILE
    if not qpath.is_file():
        raise BankError("questions_missing")
    qtext = qpath.read_bytes().decode("utf-8")
    hpath = root / HOLDOUT_FILE
    htext = hpath.read_bytes().decode("utf-8") if hpath.is_file() else None
    questions = parse_bank(qtext, "tune") + (parse_bank(htext, "holdout") if htext is not None else [])
    ids = [q["id"] for q in questions]
    if len(ids) != len(set(ids)):
        raise BankError("duplicate_id")
    return questions, text_hash(qtext), (text_hash(htext) if htext is not None else None)


def pick(questions: list[dict[str, Any]], split: str, only: list[str] | None, limit: int | None) -> list[dict[str, Any]]:
    picked = [q for q in questions if split == "all" or q["split"] == split]
    if only is not None:
        known = {q["id"] for q in picked}
        if any(i not in known for i in only):
            raise BankError("only_unknown_id")
        picked = [q for q in picked if q["id"] in only]
    if limit is not None:
        picked = picked[:limit]
    return picked


# ---- 執行 ----

def run_id(started_at: str, model: str) -> str:
    stamp = re.sub(r"\.\d+Z$", "Z", started_at.replace("-", "").replace(":", ""))
    return f"{stamp}-claude-{re.sub(r'[^A-Za-z0-9.-]', '_', model)}"


def checked_write(rel: str, text: str, samples_dir: Path) -> None:
    if not re.fullmatch(r"eval/[A-Za-z0-9][A-Za-z0-9._-]{0,120}/raw\.json", rel) or ".." in rel:
        raise ValueError("不允許的寫入路徑")
    if _KEY_PATTERN.search(text):
        raise ValueError("內容含有金鑰樣式，中止寫入")
    target = samples_dir / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def one(q: dict[str, Any], run: int, config: Config, library, stage_names: tuple[str, ...], runner: Runner) -> dict[str, Any]:
    base = {"qid": q["id"], "run": run, "stage": q["stage"], "verify_reason": None, "response": None}
    question = clean_text(q["question"]).strip()  # 與正式流程（AskService.validate）相同的清理
    if not question or len(question) > config.max_question_chars:
        return {**base, "outcome": "input_question", "pipeline_status": "input_question"}
    try:
        stage = validate_stage(q["stage"], stage_names)
    except ValueError:
        return {**base, "outcome": "input_bad_stage", "pipeline_status": "input_bad_stage"}
    selection = select_documents(library, stage, config.max_prompt_chars)
    if selection.status is not SelectionStatus.OK:
        code = f"selection_{selection.status.value}"
        return {**base, "outcome": code, "pipeline_status": code}
    try:
        stdout = runner.run(build_prompt(question, stage, selection.docs), SYSTEM_PROMPT)
    except RunnerError as e:
        return {**base, "outcome": e.error.value, "pipeline_status": e.error.value}
    try:
        payload = extract_payload(stdout, config.result_fields)
    except SchemaError as e:
        if str(e) in _ENVELOPE_ERRORS:
            return {**base, "outcome": "claude_error", "pipeline_status": "claude_error"}
        return {**base, "outcome": "ok", "pipeline_status": "bad_format"}
    try:
        response = parse_model_response(payload)
    except SchemaError:
        return {**base, "outcome": "ok", "pipeline_status": "bad_format"}
    verified = verify(response, selection.by_id(), config.min_quote_chars)
    status = response.status if verified.ok else "verify_failed"
    return {**base, "outcome": "ok", "pipeline_status": status, "verify_reason": verified.reason,
            "response": response.model_dump(mode="json")}


def git_state(root: Path) -> tuple[str | None, bool | None]:
    try:
        commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, timeout=20).stdout.strip() or None
        dirty = bool(subprocess.run(["git", "status", "--porcelain"], cwd=root, capture_output=True, text=True, timeout=20).stdout.strip())
        return commit, dirty
    except (OSError, subprocess.SubprocessError):
        return None, None


def claude_version(command: tuple[str, ...]) -> str | None:
    """claude --version（不呼叫模型、不用額度）。只保留版本字串的樣式。"""
    try:
        out = subprocess.run([*command, "--version"], capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.match(r"[0-9][0-9A-Za-z.+-]{0,40}", out)
    return m.group(0) if m else None


def main(
    argv: list[str] | None = None,
    *,
    root: Path = ROOT,
    samples_dir: Path = SAMPLES_DIR,
    make_runner: Callable[[Config], Runner] | None = None,
    get_version: Callable[[tuple[str, ...]], str | None] = claude_version,
    get_git: Callable[[Path], tuple[str | None, bool | None]] = git_state,
    now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    out: Callable[[str], None] = print,
) -> int:
    ap = argparse.ArgumentParser(description="提示詞評測：Claude 路徑（會用掉 Claude Code 額度；沒加 --yes 只印計畫）")
    ap.add_argument("--model", required=True, choices=ALLOWED_MODELS)
    ap.add_argument("--split", default="tune", choices=("tune", "holdout", "all"))
    ap.add_argument("--repeat", type=int, default=DEFAULT_REPEAT)
    ap.add_argument("--only", default=None)
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--yes", action="store_true")
    args = ap.parse_args(argv)
    if not 1 <= args.repeat <= MAX_REPEAT or (args.limit is not None and args.limit < 1):
        out("[用法] reason=range")
        return 2
    only = None
    if args.only is not None:
        only = [s.strip() for s in args.only.split(",")]
        if any(not _ID.fullmatch(s) for s in only):
            out("[用法] reason=only_format")
            return 2

    config = dataclasses.replace(
        load_config(root / "config.toml"),
        model_name=args.model,  # 只在這次執行換模型；不改 config.toml
        library_dir=root / "library",
        data_dir=root / "data",
    )
    try:
        questions, q_hash, h_hash = load_banks(root)
        picked = pick(questions, args.split, only, args.limit)
    except BankError as e:
        out(f"[失敗] reason=bank:{e}")
        return 1
    library = load_library(config.library_dir, require_index=True)
    stages = load_stages(config.data_dir)
    calls = len(picked) * args.repeat
    out(f"[計畫] path=claude model={args.model} split={args.split} questions={len(picked)} repeat={args.repeat} "
        f"calls={calls} holdout_file={h_hash is not None} yes={args.yes}")
    if not args.yes:
        out("[用法] reason=need_yes（每次呼叫都會用掉 Claude Code 額度；第一次建議 --limit 5 --repeat 1）")
        return 0

    runner = make_runner(config) if make_runner else SubprocessRunner(
        command=config.claude_command,
        json_schema=json_schema_text(),
        isolation_flags=config.isolation_flags,
        model_name=config.model_name,
        timeout_seconds=config.timeout_seconds,
    )
    started_at = now().strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    commit, dirty = get_git(root)
    meta = {
        "run_id": run_id(started_at, args.model),
        "path": "claude",
        "model": args.model,
        "cli_version": get_version(config.claude_command),
        "git_commit": commit,
        "git_dirty": dirty,
        "library_sha256": library_hash(read_library_files(config.library_dir)),
        "questions_sha256": q_hash,
        "holdout_sha256": h_hash,
        "system_prompt_sha256": sha256_hex(SYSTEM_PROMPT),
        "split": args.split,
        "repeat": args.repeat,
        "started_at": started_at,
    }
    data: dict[str, Any] = {"format": RAW_FORMAT, "meta": meta, "records": []}
    rel = f"eval/{meta['run_id']}/raw.json"
    errors_in_a_row = 0
    for q in picked:
        for run in range(1, args.repeat + 1):
            rec = one(q, run, config, library, stages.names, runner)
            data["records"].append(rec)
            checked_write(rel, json.dumps(data, ensure_ascii=False, indent=2), samples_dir)  # 每筆都寫，中途停止也留得下
            out(f"[結果] qid={q['id']} run={run} outcome={rec['outcome']} pipeline={rec['pipeline_status']}")
            errors_in_a_row = errors_in_a_row + 1 if rec["outcome"] != "ok" else 0
            if rec["outcome"] in ("not_logged_in", "claude_not_found") or errors_in_a_row >= 3:
                out(f"[失敗] reason={rec['outcome']} stopped=True")
                out(f"[完成] run_id={meta['run_id']} records={len(data['records'])}")
                return 1
    out(f"[完成] run_id={meta['run_id']} records={len(data['records'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
