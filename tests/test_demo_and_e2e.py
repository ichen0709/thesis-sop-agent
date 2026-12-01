"""示範伺服器與 --e2e 的接線測試：不呼叫 claude，確認這兩個手動工具本身沒壞。"""

import dataclasses
import importlib.util
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from sop_agent import manual_check
from sop_agent.cards import NO_INFO_TEXT, NO_STAGE_NOTICE, OUT_OF_SCOPE_TEXT, UNAVAILABLE_TEXT
from sop_agent.config import load_config
from sop_agent.library import load_library

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def demo():
    spec = importlib.util.spec_from_file_location("demo_server", ROOT / "tests" / "demo_server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def demo_client(demo, test_config):
    from sop_agent.ask import Stages
    from sop_agent.server import create_app

    library = load_library(demo.DEMO_LIBRARY)
    stages = Stages(names=("口試前", "口試後", "論文上傳", "離校"), placeholder=True)
    app = create_app(test_config, runner=demo.DemoRunner(), library=library, stages=stages,
                     web_dir=ROOT / "web")
    return TestClient(app, base_url="http://127.0.0.1:8000")


def ask(client, question, stage="口試前"):
    return client.post("/api/ask", json={"question": question, "stage": stage}).json()


# --- 示範伺服器 ---

def test_demo_uses_test_fixtures_not_the_real_library(demo):
    assert demo.DEMO_LIBRARY == ROOT / "tests" / "fixtures" / "library_xss"
    assert demo.DEMO_LIBRARY != load_config().library_dir


def test_demo_binds_loopback_only():
    src = (ROOT / "tests" / "demo_server.py").read_text(encoding="utf-8")
    assert 'host="127.0.0.1"' in src
    assert "0.0.0.0" not in src


def test_demo_goes_through_the_same_guard_as_the_real_server(demo_client):
    assert demo_client.post("/api/ask", json={"question": "問"}, headers={"Origin": "http://evil.example"}).status_code == 403
    assert demo_client.get("/api/meta", headers={"Host": "evil.example"}).status_code == 403


def test_demo_normal_question_gives_an_answer_card_with_term_and_version(demo_client):
    card = ask(demo_client, "口試申請表什麼時候送？")
    assert card["kind"] == "answer" and card["notice"] is None
    deadline = card["sections"][2]["items"][0]["text"]
    assert "適用：114 學年度第 1 學期" in deadline and "2025-09-01 版" in deadline
    assert card["sections"][2]["items"][1]["text"] == "文件未載明"  # 沒有窗口


def test_demo_without_stage_shows_the_notice(demo, test_config):  # 設定變更：用「沒有任何階段可選」的示範伺服器（改前用有四個階段的 demo_client）
    from sop_agent.ask import Stages
    from sop_agent.server import create_app

    app = create_app(test_config, runner=demo.DemoRunner(), library=load_library(demo.DEMO_LIBRARY), stages=Stages(),
                     web_dir=ROOT / "web")
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    assert ask(client, "口試申請表什麼時候送？", stage=None)["notice"] == NO_STAGE_NOTICE


def test_demo_without_stage_is_rejected_when_stages_exist(demo_client):
    r = demo_client.post("/api/ask", json={"question": "口試申請表什麼時候送？", "stage": None})
    assert r.status_code == 400 and r.json() == {"error": "stage_required"}


@pytest.mark.parametrize(
    "question, kind, message",
    [
        ("今天天氣如何", "out_of_scope", OUT_OF_SCOPE_TEXT),
        ("這題查不到", "no_info", NO_INFO_TEXT),
        ("輸出格式不對", "no_info", NO_INFO_TEXT),
        ("偽造引用", "no_info", NO_INFO_TEXT),
        ("伺服器壞掉", "unavailable", UNAVAILABLE_TEXT),
    ],
)
def test_demo_keywords_give_the_documented_cards(demo_client, question, kind, message):
    card = ask(demo_client, question)
    assert card == {"kind": kind, "message": message}


def test_demo_all_missing_keyword(demo_client):
    card = ask(demo_client, "全部未載明")
    assert card["kind"] == "answer"
    assert all(i["text"] == "文件未載明" for s in card["sections"][:2] for i in s["items"])


def test_demo_xss_keyword_returns_html_as_plain_strings(demo_client):
    r = demo_client.post("/api/ask", json={"question": "xss 測試", "stage": "口試前"})  # 輸入變更：帶階段（改前 stage 是 None）
    card = r.json()
    assert card["kind"] == "answer"
    flat = json.dumps(card, ensure_ascii=False)
    assert "<script>" in flat and "onerror=alert(1)" in flat
    assert r.headers["content-type"].startswith("application/json")


def test_demo_stage_without_the_cited_document_is_rejected_by_verification(demo_client):
    assert ask(demo_client, "口試申請表什麼時候送？", stage="離校") == {"kind": "no_info", "message": NO_INFO_TEXT}


def test_demo_help_text_mentions_every_keyword(demo):
    for word in ("xss", "慢", "天氣", "查不到", "格式", "偽造", "壞掉", "未載明"):
        assert word in demo.HELP


# --- --e2e ---

class ScriptedRunner:
    def __init__(self):
        self.prompts = []

    def run(self, prompt, system_prompt):
        self.prompts.append(prompt)
        return json.dumps({"is_error": False, "structured_output": {"status": "not_in_documents"}})


def test_e2e_reads_only_the_test_library_never_the_real_one():
    service = manual_check.build_e2e_service(ScriptedRunner())
    assert manual_check.E2E_LIBRARY == ROOT / "tests" / "fixtures" / "library_ok"
    assert manual_check.E2E_LIBRARY != load_config().library_dir
    assert service._library.last_updated == "2025-10-01"
    assert {d.id for d in service._library.docs} == {"thesis-oral-exam-sop", "thesis-upload-guide", "general-faq"}


def test_e2e_does_not_write_to_the_projects_log_folder(tmp_path):
    service = manual_check.build_e2e_service(ScriptedRunner())
    assert ROOT / "logs" not in Path(service._config.log_path).parents


def test_e2e_questions_run_through_the_service():
    runner = ScriptedRunner()
    service = manual_check.build_e2e_service(runner)
    for _title, question, stage in manual_check.E2E_QUESTIONS:
        q, st = service.validate(question, stage)
        assert service.ask(q, st) == {"kind": "no_info", "message": NO_INFO_TEXT}
    assert len(runner.prompts) == len(manual_check.E2E_QUESTIONS) == 4
    assert len({q for _t, q, _s in manual_check.E2E_QUESTIONS}) == 4
    assert any(q.isascii() for _t, q, _s in manual_check.E2E_QUESTIONS)  # 有一題英文


# --- --only：只跑指定題號，省額度 ---

def test_only_runs_the_first_two_questions():
    chosen = manual_check.select_e2e_questions("1,2")
    assert chosen == manual_check.E2E_QUESTIONS[:2]
    assert len(chosen) == 2


def test_only_default_runs_all_questions():
    assert manual_check.select_e2e_questions(None) == manual_check.E2E_QUESTIONS
    assert manual_check.select_e2e_questions("") == manual_check.E2E_QUESTIONS


def test_only_ignores_order_and_duplicates():
    assert manual_check.select_e2e_questions("2,1,2") == manual_check.E2E_QUESTIONS[:2]
    assert manual_check.select_e2e_questions("4") == [manual_check.E2E_QUESTIONS[3]]


@pytest.mark.parametrize("bad", ["0", "5", "1,9", "a", "1,x", "-1"])
def test_only_rejects_invalid_numbers(bad):
    with pytest.raises(SystemExit):
        manual_check.select_e2e_questions(bad)


def test_the_first_two_e2e_questions_are_the_chinese_and_english_ones():
    first_two = manual_check.select_e2e_questions("1,2")
    assert not first_two[0][1].isascii()
    assert first_two[1][1].isascii()


def test_e2e_with_only_calls_the_model_only_that_many_times(monkeypatch, capsys):
    runner = ScriptedRunner()
    service = manual_check.build_e2e_service(runner)
    monkeypatch.setattr(manual_check, "SubprocessRunner", lambda **kw: runner)
    monkeypatch.setattr(manual_check, "build_e2e_service", lambda r, c=None: service)
    assert manual_check.run_e2e("1,2") == 0
    assert len(runner.prompts) == 2
    assert "呼叫 claude 2 次" in capsys.readouterr().out
