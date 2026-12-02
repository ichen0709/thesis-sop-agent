"""共用測試向量的「本機版（Python）答案」。

tests/vectors/*.json 的每個案例有 input 與 expected。
- generate_vectors.py 用這裡的函式算出 expected（本機版是已驗證的行為，當作標準答案）。
- tests/test_vectors.py 用同樣的函式再算一次，確認 Python 沒有偏離向量檔。
- worker/test/*.test.ts 讀同一份向量檔，確認 TypeScript 版與 Python 版行為一致。

每個函式的輸入是向量檔裡的 input（dict），輸出必須是能存成 JSON 的值。
"""

from __future__ import annotations

import dataclasses
import json
import tempfile
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from sop_agent import cards
from sop_agent.applog import ErrorType
from sop_agent.ask import Stages, StagesError, load_stages, unknown_library_stages
from sop_agent.config import load_config
from sop_agent.contact import load_contact
from sop_agent.library import Library, LibraryDoc, LibraryError, load_library
from sop_agent.prompt import SYSTEM_PROMPT, build_prompt, neutralize, validate_stage
from sop_agent.schema import ModelResponse, SchemaError, SourceDoc, parse_model_response
from sop_agent.runner import RunnerError
from sop_agent.selector import select_documents
from sop_agent.server import _add_security_headers, create_app
from sop_agent.verify import (
    check_term,
    find_original_span,
    normalize,
    sanitize_terms,
    verify,
)


def _docs(items: list[dict[str, Any]]) -> dict[str, SourceDoc]:
    return {d["id"]: SourceDoc(d["id"], d["title"], d["version_date"], d["body"]) for d in items}


def run_normalize(i: dict[str, Any]) -> str:
    return normalize(i["input"])


def run_find_span(i: dict[str, Any]) -> str | None:
    return find_original_span(i["body"], i["quote"], i["min_chars"])


def run_verify(i: dict[str, Any]) -> dict[str, Any]:
    response = ModelResponse.model_validate(i["response"])
    result = verify(response, _docs(i["docs"]), i["min_chars"])
    return {"ok": result.ok, "reason": result.reason, "shown_quotes": list(result.shown_quotes)}


def run_check_term(i: dict[str, Any]) -> str:
    return check_term(i["term"], i["bodies"])


def run_sanitize(i: dict[str, Any]) -> dict[str, Any]:
    response = ModelResponse.model_validate(i["response"])
    out, reasons = sanitize_terms(response, _docs(i["docs"]))
    return {"deadline_terms": [d.term for d in out.deadlines], "reasons": reasons}


def run_neutralize(i: dict[str, Any]) -> str:
    return neutralize(i["input"])


def run_validate_stage(i: dict[str, Any]) -> dict[str, Any]:
    try:
        return {"value": validate_stage(i["stage"], i["allowed"])}
    except ValueError:
        return {"error": True}


def run_build_prompt(i: dict[str, Any]) -> str:
    docs = [SourceDoc(d["id"], d["title"], d["version_date"], d["body"]) for d in i["docs"]]
    return build_prompt(i["question"], i["stage"], docs)


def run_schema(i: dict[str, Any]) -> dict[str, Any]:
    try:
        return {"valid": True, "dump": parse_model_response(i["payload"]).model_dump()}
    except SchemaError:
        return {"valid": False}


def run_clean_text(i: dict[str, Any]) -> str:
    return cards.clean_text(i["input"])


def _load_contact_text(text: str | None):
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        data_dir.mkdir()
        if text is not None:
            (data_dir / "contact.json").write_text(text, encoding="utf-8")
        return load_contact(data_dir)


def run_contact(i: dict[str, Any]) -> dict[str, Any]:
    loaded = _load_contact_text(i["text"])
    return {"block": cards.contact_block(loaded.contact), "notes": list(loaded.notes)}


def run_message_card(i: dict[str, Any]) -> dict[str, Any]:
    block = cards.contact_block(_load_contact_text(i["contact_text"]).contact)
    return cards.message_card(i["kind"], block)


def run_answer_card(i: dict[str, Any]) -> dict[str, Any]:
    response = ModelResponse.model_validate(i["response"])
    docs = _docs(i["docs"])
    result = verify(response, docs, i["min_chars"])
    if not result.ok:
        return {"verify_failed": result.reason}
    response, _ = sanitize_terms(response, docs)
    return cards.build_answer_card(response, result.shown_quotes, docs, i["stage_selected"])


def run_selector(i: dict[str, Any]) -> dict[str, Any]:
    docs = tuple(
        LibraryDoc(
            id=d["id"],
            title=d["title"],
            source="測試",
            version_date=d["version_date"],
            stages=tuple(d["stages"]),
            body=d["body"],
            path=d["id"] + ".md",
        )
        for d in i["docs"]
    )
    selection = select_documents(Library(docs=docs), i["stage"], i["max_chars"])
    return {"status": selection.status.value, "ids": [d.id for d in selection.docs]}


def run_stages(i: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp)
        if i["text"] is not None:
            (data_dir / "stages.json").write_text(i["text"], encoding="utf-8")
        try:
            stages = load_stages(data_dir)
        except StagesError as e:
            return {"error": str(e)}
        return {"names": list(stages.names), "placeholder": stages.placeholder}


def run_library(i: dict[str, Any]) -> dict[str, Any]:
    """把一批檔案寫進暫存資料夾，用本機版的 load_library 載入。檔案可用 text（UTF-8）或 hex（任意位元組）。"""
    with tempfile.TemporaryDirectory() as tmp:
        lib_dir = Path(tmp) / "library"
        lib_dir.mkdir()
        for f in i["files"]:
            target = lib_dir / f["rel"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(bytes.fromhex(f["hex"]) if "hex" in f else f["text"].encode("utf-8"))
        try:
            lib = load_library(lib_dir, require_index=i.get("require_index", False))
        except LibraryError as e:
            return {"problems": [list(p) for p in e.problems]}
        known = Stages(names=tuple(i.get("known_stages", [])))
        return {
            "docs": [
                {
                    "id": d.id,
                    "title": d.title,
                    "source": d.source,
                    "version_date": d.version_date,
                    "stages": list(d.stages),
                    "body": d.body,
                    "path": d.path,
                    "chars": len(d.body),
                }
                for d in lib.docs
            ],
            "skipped_private": lib.skipped_private,
            "last_updated": lib.last_updated,
            "unknown_stages": unknown_library_stages(lib, known),
        }


class _RecordingRunner:
    """依向量裡的 model 欄位回傳結果，並記下收到的 prompt（對應 Worker 版注入的模型）。"""

    def __init__(self, model: dict[str, Any]):
        self.model = model
        self.prompts: list[str] = []

    def run(self, prompt: str, system_prompt: str) -> str:
        self.prompts.append(prompt)
        if self.model["kind"] == "error":
            raise RunnerError(ErrorType(self.model["code"]))
        return json.dumps({"type": "result", "is_error": False, "structured_output": self.model["text"]}, ensure_ascii=False)


def run_ask(i: dict[str, Any]) -> dict[str, Any]:
    """用本機版真正的 FastAPI 應用處理一個請求，回傳狀態碼、JSON 與送給模型的 prompt。"""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        lib_dir = root / "library"
        lib_dir.mkdir()
        for f in i["files"]:
            target = lib_dir / f["rel"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(f["text"].encode("utf-8"))
        config = dataclasses.replace(
            load_config(), library_dir=lib_dir, data_dir=root / "data", log_path=root / "logs" / "app.log"
        )
        runner = _RecordingRunner(i["model"])
        app = create_app(
            config,
            runner=runner,
            library=load_library(lib_dir),
            stages=Stages(names=tuple(i["known_stages"])),
            contact=_load_contact_text(i["contact_text"]),
            web_dir=root / "no-web",
        )
        client = TestClient(app, base_url="http://127.0.0.1:8000")
        content = bytes.fromhex(i["body_hex"]) if "body_hex" in i else i["body_text"].encode("utf-8")
        response = client.post("/api/ask", content=content, headers={"content-type": "application/json"})
        return {
            "status": response.status_code,
            "json": response.json(),
            "prompt": runner.prompts[0] if runner.prompts else None,
        }


def run_security_headers(_: dict[str, Any]) -> dict[str, str]:
    """本機版實際送出的安全標頭（用它自己的函式算出來）。"""

    class _Response:
        headers: dict[str, str] = {}

    response = _Response()
    response.headers = {}
    _add_security_headers(response)
    return dict(response.headers)


def texts() -> dict[str, Any]:
    """所有給學生看的固定文字（常數），兩個版本必須一致。"""
    return {
        "SYSTEM_PROMPT": SYSTEM_PROMPT,
        "DISCLAIMER": cards.DISCLAIMER,
        "NO_INFO_TEXT": cards.NO_INFO_TEXT,
        "OUT_OF_SCOPE_TEXT": cards.OUT_OF_SCOPE_TEXT,
        "UNAVAILABLE_TEXT": cards.UNAVAILABLE_TEXT,
        "NO_STAGE_NOTICE": cards.NO_STAGE_NOTICE,
        "MISSING_TEXT": cards.MISSING_TEXT,
        "PLACEHOLDER_LABEL": cards.PLACEHOLDER_LABEL,
        "SECTION_NEXT_STEPS": cards.SECTION_NEXT_STEPS,
        "SECTION_FORMS": cards.SECTION_FORMS,
        "SECTION_DEADLINE_CONTACT": cards.SECTION_DEADLINE_CONTACT,
        "SECTION_SOURCES": cards.SECTION_SOURCES,
        "CONTACT_TITLE": cards.CONTACT_TITLE,
        "CONTACT_HINT": cards.CONTACT_HINT,
        "CONTACT_CHECKED_PREFIX": cards.CONTACT_CHECKED_PREFIX,
        "UI_TEXT": dict(cards.UI_TEXT),
    }


# 向量檔名稱 → 計算 expected 的函式。texts.json 是特例，由 texts() 產生。
ADAPTERS = {
    "normalize": run_normalize,
    "find_span": run_find_span,
    "verify": run_verify,
    "check_term": run_check_term,
    "sanitize": run_sanitize,
    "neutralize": run_neutralize,
    "validate_stage": run_validate_stage,
    "build_prompt": run_build_prompt,
    "schema": run_schema,
    "clean_text": run_clean_text,
    "contact": run_contact,
    "message_card": run_message_card,
    "answer_card": run_answer_card,
    "selector": run_selector,
    "stages": run_stages,
    "library": run_library,
    "ask": run_ask,
    "security_headers": run_security_headers,
}


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=False) + "\n"
