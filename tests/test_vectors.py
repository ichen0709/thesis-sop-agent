"""共用測試向量（tests/vectors/*.json）的 Python 側檢查。

同一份向量檔也由 worker/test/*.test.ts 讀取，確認 Worker 版（TypeScript）與本機版（Python）
行為一致。向量檔由 tests/vectors/generate_vectors.py 以本機版的實際輸出產生；
這裡再算一次，確認本機版沒有偏離向量檔（也確認向量檔沒有被手動改壞）。
"""

import json
from pathlib import Path

import pytest

from vector_adapters import ADAPTERS, texts

VECTORS = Path(__file__).parent / "vectors"


def load_cases(name: str) -> list[dict]:
    return json.loads((VECTORS / f"{name}.json").read_text(encoding="utf-8"))


ALL_CASES = [(name, case) for name in ADAPTERS for case in load_cases(name)]


@pytest.mark.parametrize("name, case", ALL_CASES, ids=[f"{n}:{c['name']}" for n, c in ALL_CASES])
def test_python_matches_vector(name, case):
    assert ADAPTERS[name](case["input"]) == case["expected"]


def test_every_vector_file_is_covered_by_an_adapter():
    on_disk = {p.stem for p in VECTORS.glob("*.json")}
    assert on_disk == set(ADAPTERS) | {"texts"}


def test_case_names_are_unique_within_a_file():
    for name in ADAPTERS:
        names = [c["name"] for c in load_cases(name)]
        assert len(names) == len(set(names)), name


def test_fixed_texts_match_vector():
    expected = json.loads((VECTORS / "texts.json").read_text(encoding="utf-8"))
    assert texts() == expected
