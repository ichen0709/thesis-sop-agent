"""提示詞評測的 Claude 路徑（eval/run_claude.py）。只用假的 runner，不呼叫 claude、不用額度。

專案檔案複製到暫存資料夾再跑；不讀 eval/holdout.json（保留驗證題由使用者出題）。
"""

from __future__ import annotations

import importlib.util
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path

import pytest

from sop_agent.applog import ErrorType
from sop_agent.runner import RunnerError

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("eval_run_claude", ROOT / "eval" / "run_claude.py")
assert _spec is not None and _spec.loader is not None
rc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rc)

NOW = datetime(2026, 12, 3, tzinfo=timezone.utc)
RUN_ID = "20261203T000000Z-claude-claude-sonnet-5-5"


class FakeRunner:
    def __init__(self, outputs):
        self.outputs = list(outputs)
        self.calls = 0

    def run(self, prompt: str, system_prompt: str) -> str:
        self.calls += 1
        out = self.outputs[min(self.calls - 1, len(self.outputs) - 1)]
        if isinstance(out, Exception):
            raise out
        return out


def envelope(payload) -> str:
    return json.dumps({"type": "result", "is_error": False, "structured_output": payload})


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "proj"
    shutil.copytree(ROOT / "library", root / "library")
    shutil.copytree(ROOT / "data", root / "data")
    (root / "eval").mkdir()
    shutil.copy(ROOT / "eval" / "questions.json", root / "eval" / "questions.json")
    shutil.copy(ROOT / "config.toml", root / "config.toml")
    return root


def run(project: Path, argv: list[str], runner=None, holder=None):
    lines: list[str] = []
    made: list = []

    def make_runner(config):
        made.append(config)
        return runner

    code = rc.main(
        argv,
        root=project,
        samples_dir=project / "samples",
        make_runner=make_runner,
        get_version=lambda _cmd: "2.1.335",
        get_git=lambda _root: ("0" * 40, False),
        now=lambda: NOW,
        out=lines.append,
    )
    return code, lines, made


def raw_file(project: Path) -> dict:
    return json.loads((project / "samples" / "eval" / RUN_ID / "raw.json").read_text(encoding="utf-8"))


def test_without_yes_prints_plan_only(project: Path):
    runner = FakeRunner([envelope({"status": "not_in_documents"})])
    code, lines, made = run(project, ["--model", "claude-sonnet-5-5"], runner)
    assert code == 0
    assert made == [] and runner.calls == 0
    assert not (project / "samples").exists()
    n = len(json.loads((project / "eval" / "questions.json").read_text(encoding="utf-8"))["questions"])
    assert lines[0] == (f"[計畫] path=claude model=claude-sonnet-5-5 split=tune questions={n} repeat=3 calls={n * 3} "
                        "holdout_file=False yes=False")
    assert lines[1].startswith("[用法] reason=need_yes")


def test_model_must_be_one_of_the_two(project: Path):
    with pytest.raises(SystemExit):
        run(project, ["--model", "claude-other", "--yes"], FakeRunner([]))
    with pytest.raises(SystemExit):
        run(project, ["--yes"], FakeRunner([]))  # --model 必填：不用帳號預設模型


def test_with_yes_runs_and_records(project: Path):
    runner = FakeRunner([envelope({"status": "not_in_documents"})])
    code, lines, made = run(project, ["--model", "claude-sonnet-5-5", "--limit", "2", "--repeat", "2", "--yes"], runner)
    assert code == 0
    assert runner.calls == 4
    assert made[0].model_name == "claude-sonnet-5-5"  # 只在這次執行換模型
    data = raw_file(project)
    assert [(r["qid"], r["run"]) for r in data["records"]] == [("t-01", 1), ("t-01", 2), ("t-02", 1), ("t-02", 2)]
    assert {r["pipeline_status"] for r in data["records"]} == {"not_in_documents"}
    meta = data["meta"]
    assert meta["path"] == "claude" and meta["model"] == "claude-sonnet-5-5" and meta["cli_version"] == "2.1.335"
    assert meta["holdout_sha256"] is None and meta["repeat"] == 2
    assert len(meta["library_sha256"]) == 64 and len(meta["system_prompt_sha256"]) == 64
    assert lines[-1] == f"[完成] run_id={RUN_ID} records=4"
    # config.toml 沒有被改
    assert (project / "config.toml").read_bytes() == (ROOT / "config.toml").read_bytes()


def test_answer_that_fails_verify_is_recorded_not_raised(project: Path):
    bad = {"status": "answered", "answer": "x", "citations": [{"doc_id": "nope", "version_date": "2026-01-01", "quote": "不存在的引用內容很長"}]}
    code, _lines, _ = run(project, ["--model", "claude-haiku-5-5", "--only", "t-01", "--repeat", "1", "--yes"], FakeRunner([envelope(bad)]))
    assert code == 0
    rec = json.loads((project / "samples" / "eval" / "20261203T000000Z-claude-claude-haiku-5-5" / "raw.json").read_text(encoding="utf-8"))["records"][0]
    assert rec["outcome"] == "ok" and rec["pipeline_status"] == "verify_failed" and rec["verify_reason"] == "unknown_doc"


def test_infra_errors_are_separate_and_three_in_a_row_stop(project: Path):
    runner = FakeRunner([json.dumps({"is_error": True}), RunnerError(ErrorType.TIMEOUT), RunnerError(ErrorType.NONZERO_EXIT)])
    code, lines, _ = run(project, ["--model", "claude-sonnet-5-5", "--repeat", "1", "--yes"], runner)
    assert code == 1
    assert runner.calls == 3
    assert [r["outcome"] for r in raw_file(project)["records"]] == ["claude_error", "timeout", "nonzero_exit"]
    assert any(line.startswith("[失敗]") for line in lines)


def test_not_logged_in_stops_immediately(project: Path):
    runner = FakeRunner([RunnerError(ErrorType.NOT_LOGGED_IN)])
    code, _lines, _ = run(project, ["--model", "claude-sonnet-5-5", "--yes"], runner)
    assert code == 1 and runner.calls == 1


def test_holdout_is_loaded_when_present(project: Path):
    q = json.loads((project / "eval" / "questions.json").read_text(encoding="utf-8"))["questions"][0]
    holdout = {"format": 1, "questions": [{**q, "id": "h-01", "split": "holdout"}]}
    (project / "eval" / "holdout.json").write_text(json.dumps(holdout, ensure_ascii=False), encoding="utf-8")
    code, lines, _ = run(project, ["--model", "claude-sonnet-5-5", "--split", "holdout"], FakeRunner([]))
    assert code == 0
    assert "questions=1 repeat=3 calls=3 holdout_file=True" in lines[0]


def test_bad_bank_reports_code_only(project: Path):
    (project / "eval" / "questions.json").write_text('{"format": 1, "questions": [{"id": "t-01", "split": "holdout"}]}', encoding="utf-8")
    code, lines, _ = run(project, ["--model", "claude-sonnet-5-5"], FakeRunner([]))
    assert code == 1 and lines == ["[失敗] reason=bank:t-01:wrong_split"]


def test_library_hash_matches_typescript():
    # 與 worker/test/eval-lib.test.ts 的同一組輸入、同一個值
    expected = "0f1c6d643caecc9eb48ca1afff734842446dcbb33df73a7b51939b64a5ef3a81"
    assert rc.library_hash([("b.md", "乙\n"), ("a.md", "甲\r\n第二行")]) == expected
    assert rc.library_hash([("a.md", "甲\n第二行"), ("b.md", "乙\r\n")]) == expected


def test_write_is_limited(tmp_path: Path):
    with pytest.raises(ValueError):
        rc.checked_write("../x/raw.json", "{}", tmp_path)
    with pytest.raises(ValueError):
        rc.checked_write("eval/r1/scores.json", "{}", tmp_path)  # Claude 路徑只寫 raw.json
    with pytest.raises(ValueError):
        rc.checked_write("eval/r1/raw.json", "sk-ant-" + "x" * 20, tmp_path)
    rc.checked_write("eval/r1/raw.json", "{}", tmp_path)
    assert (tmp_path / "eval" / "r1" / "raw.json").read_text(encoding="utf-8") == "{}"
