"""文件庫：掃描 library/、讀檔頭、建登記表（架構文件第 7 節）。

檔頭是唯一的登記處，不另外維護第二份清單。
- 檔案開頭用 `---` 包住檔頭，其後才是內文。內文不含檔頭，出處驗證只比對內文。
- `public: false` 的文件檔頭照樣檢查，但不載入，內文也不留在記憶體裡。
- 資料夾 `library_archive/`（舊版封存）不讀。
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import yaml

from sop_agent.schema import SourceDoc

ARCHIVE_DIR_NAME = "library_archive"

REQUIRED_FIELDS = ("id", "title", "source", "version_date", "public")
# type、description 是 OKF（Open Knowledge Format v0.3）的欄位：只用在 index.md 的一致性檢查，
# 不放進 LibraryDoc，所以不會進 prompt，也不影響字數預算與出處驗證。
# summary、topics、example_questions、not_for 是 Worker 版「選文件」用的語意分析表欄位：
# 本機版只認得（不報「不認得的欄位」）並忽略，不檢查內容、不放進 LibraryDoc；內容的檢查在 worker/scripts/routing.ts。
ROUTING_FIELDS = ("summary", "topics", "example_questions", "not_for")
OPTIONAL_FIELDS = ("stages", "type", "description", *ROUTING_FIELDS)
# OKF 的保留檔名。只有文件庫最上層的 index.md 被當成目錄；其他位置的 index.md 與任何 log.md 都報問題。
INDEX_FILE_NAME = "index.md"
OKF_RESERVED_NAMES = ("index.md", "log.md")
OKF_VERSION = "0.3"
INDEX_FIELDS = ("okf_version", "title", "description", "license")
# 條目：- [標題](./檔名.md) - 描述（與 Worker 版的正規式相同）
_INDEX_ENTRY = re.compile(r"- \[([^\]]+)\]\((\./[^)]+)\) - ([\s\S]+)")
_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
_DATE_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}")
_FRONT_MATTER = re.compile(
    r"\A---[ \t]*\r?\n(?P<fm>.*?)^---[ \t]*\r?$\r?\n?(?P<body>.*)\Z",
    flags=re.DOTALL | re.MULTILINE,
)


class LibraryError(Exception):
    """文件庫載入失敗。problems 是 (檔名, 問題) 的清單；訊息只有檔名與問題種類，不含檔案內容。"""

    def __init__(self, problems: list[tuple[str, str]]):
        self.problems = list(problems)
        super().__init__("\n".join(f"{name}：{problem}" for name, problem in self.problems))


@dataclass(frozen=True)
class LibraryDoc:
    id: str
    title: str
    source: str
    version_date: str  # YYYY-MM-DD
    stages: tuple[str, ...]  # 空 = 所有階段適用
    body: str  # 內文，不含檔頭
    path: str  # 相對於文件庫資料夾的路徑

    def to_source_doc(self) -> SourceDoc:
        """轉成階段 1 的 SourceDoc，給 prompt.py 與 verify.py 用。"""
        return SourceDoc(id=self.id, title=self.title, version_date=self.version_date, body=self.body)


@dataclass(frozen=True)
class Library:
    """已載入的文件（只有 public: true 的）。"""

    docs: tuple[LibraryDoc, ...] = ()
    skipped_private: int = 0

    @property
    def by_id(self) -> dict[str, LibraryDoc]:
        return {d.id: d for d in self.docs}

    @property
    def last_updated(self) -> str | None:
        """文件庫最後更新日期：已載入文件版本日期的最大值。沒有文件就是 None。"""
        return max((d.version_date for d in self.docs), default=None)

    def source_docs(self) -> dict[str, SourceDoc]:
        return {d.id: d.to_source_doc() for d in self.docs}


def _read_header(path: Path) -> tuple[dict | None, str, str | None]:
    """解碼、切出檔頭、用 BaseLoader 解析。回傳 (檔頭, 內文, 問題)；有問題時檔頭是 None。

    文件與 index.md 共用同一套規則與問題訊息。
    """
    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError:
        return None, "", "不是 UTF-8 編碼"

    m = _FRONT_MATTER.match(text)
    if not m:
        if text.lstrip().startswith("---") and not text.startswith("---"):
            return None, "", "檔頭必須從第一行開始"
        if text.startswith("---"):
            return None, "", "檔頭沒有結尾的 ---"
        return None, "", "沒有檔頭"

    try:
        # BaseLoader：所有純量都當字串，不自動轉日期或布林，由下面自己驗證
        meta = yaml.load(m.group("fm"), Loader=yaml.BaseLoader)
    except yaml.YAMLError:
        return None, "", "檔頭不是合法的 YAML"
    if meta is None:
        meta = {}
    if not isinstance(meta, dict):
        return None, "", "檔頭必須是「欄位: 值」的格式"
    return meta, m.group("body"), None


@dataclass(frozen=True)
class _IndexDocInfo:
    """index 檢查需要的文件資訊（只有檔頭合格、id 不重複的文件；不含內文）。"""

    rel: str
    title: str
    is_public: bool
    type: str | None
    description: str | None


def _parse_file_with_okf(
    path: Path, rel: str
) -> tuple[LibraryDoc | None, bool, list[str], tuple[str | None, str | None]]:
    """回傳 (文件, 是否公開, 問題清單, (type, description))。有問題時文件是 None。

    OKF 欄位只給 index 檢查用，不進 LibraryDoc。
    """
    meta, body, header_problem = _read_header(path)
    if meta is None:
        return None, True, [header_problem or ""], (None, None)

    problems: list[str] = []
    allowed = set(REQUIRED_FIELDS) | set(OPTIONAL_FIELDS)
    for key in meta:
        if key not in allowed:
            problems.append(f"不認得的欄位 {key}")

    for field in REQUIRED_FIELDS:
        if field not in meta:
            problems.append(f"缺少欄位 {field}")
        elif not isinstance(meta[field], str) or not meta[field].strip():
            problems.append(f"欄位 {field} 是空的或格式不對")

    doc_id = meta.get("id")
    if isinstance(doc_id, str) and doc_id.strip():
        if not _ID_PATTERN.fullmatch(doc_id):
            problems.append("id 只能用英數字、底線、連字號，且開頭是英數字")
        elif doc_id != path.stem:
            problems.append("id 與檔名不一致")

    version = meta.get("version_date")
    if isinstance(version, str) and version.strip():
        valid = bool(_DATE_PATTERN.fullmatch(version))
        if valid:
            try:
                date.fromisoformat(version)
            except ValueError:
                valid = False
        if not valid:
            problems.append("version_date 格式錯誤（需要 YYYY-MM-DD 的真實日期）")

    public_raw = meta.get("public")
    is_public = True
    if isinstance(public_raw, str) and public_raw.strip():
        if public_raw == "true":
            is_public = True
        elif public_raw == "false":
            is_public = False
        else:
            problems.append("public 只能是 true 或 false")

    stages: list[str] = []
    if "stages" in meta:
        raw = meta["stages"]
        if raw == "":
            stages = []
        elif isinstance(raw, list) and all(isinstance(s, str) and s.strip() for s in raw):
            stages = list(raw)
        else:
            problems.append("stages 必須是清單，例如 [口試前, 離校]")

    # OKF 欄位：可以不寫；有寫就必須是非空字串（有 index.md 時才變成必填，見 _check_index）
    okf: dict[str, str | None] = {"type": None, "description": None}
    for field in ("type", "description"):
        if field not in meta:
            continue
        value = meta[field]
        if isinstance(value, str) and value.strip():
            okf[field] = value.strip()
        else:
            problems.append(f"欄位 {field} 是空的或格式不對")

    if problems:
        return None, is_public, problems, (None, None)

    doc = LibraryDoc(
        id=meta["id"],
        title=meta["title"].strip(),
        source=meta["source"].strip(),
        version_date=meta["version_date"],
        stages=tuple(stages),
        body=body,
        path=rel,
    )
    return doc, is_public, [], (okf["type"], okf["description"])


def _check_index(path: Path, docs: list[_IndexDocInfo], unusable: set[str]) -> list[tuple[str, str]]:
    """OKF 目錄 index.md 與文件的一致性檢查（對應 Worker 版 checkIndex，問題順序相同）。

    1. index.md 檔頭；2. 文件缺 type／description（路徑順序）；3. 條目逐行；4. 沒被列出的公開文件（路徑順序）。
    訊息只有檔名與問題種類，不含標題或描述的內容。
    unusable：檔頭有問題或 id 重複的文件，已經各自報過問題，條目指向它們時不再重複報。
    """
    problems: list[tuple[str, str]] = []

    def add(problem: str) -> None:
        problems.append((INDEX_FILE_NAME, problem))

    meta, body, header_problem = _read_header(path)
    if meta is None:
        add(header_problem or "")
        return problems
    for key in meta:
        if key not in INDEX_FIELDS:
            add(f"不認得的欄位 {key}")
    for field in ("okf_version", "title", "description"):
        if field not in meta:
            add(f"缺少欄位 {field}")
        elif not _non_empty(meta[field]):
            add(f"欄位 {field} 是空的或格式不對")
    if "license" in meta and not _non_empty(meta["license"]):
        add("欄位 license 是空的或格式不對")
    version = meta.get("okf_version")
    if _non_empty(version) and version.strip() != OKF_VERSION:
        add(f"okf_version 必須是 {OKF_VERSION}")

    for d in docs:
        if d.type is None:
            problems.append((d.rel, "有 index.md 時必須有欄位 type"))
        if d.description is None:
            problems.append((d.rel, "有 index.md 時必須有欄位 description"))

    by_rel = {d.rel: d for d in docs}
    listed: set[str] = set()
    for i, line in enumerate(body.split("\n")):
        line_no = i + 1
        if not line.strip() or line.startswith("#"):
            continue
        m = _INDEX_ENTRY.fullmatch(line)
        if not m:
            add(f"內文第 {line_no} 行看不懂（只能是標題、空行或「- [標題](./檔名.md) - 描述」）")
            continue
        rel = m.group(2)[2:]
        segments = rel.split("/")
        if not rel.endswith(".md") or "\\" in rel or any(s in ("", ".", "..") for s in segments):
            add(f"內文第 {line_no} 行的連結格式不對（必須是 ./檔名.md）")
            continue
        if rel in listed:
            add(f"重複列出 {rel}")
            continue
        listed.add(rel)
        doc = by_rel.get(rel)
        if doc is None:
            if rel not in unusable:
                add(f"條目指向不存在的文件 {rel}")
            continue
        if not doc.is_public:
            add(f"不可以列出不公開的文件 {rel}")
            continue
        if m.group(1).strip() != doc.title:
            add(f"條目標題與檔頭 title 不同：{rel}")
        if doc.description is not None and m.group(3).strip() != doc.description:
            add(f"條目描述與檔頭 description 不同：{rel}")

    for d in docs:
        if d.is_public and d.rel not in listed:
            add(f"沒有列出 {d.rel}")
    return problems


def _non_empty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def load_library(directory: Path, require_index: bool = False) -> Library:
    """掃描文件庫。有任何檔案的檔頭不合格，就一次報完所有問題（LibraryError）。

    資料夾不存在或沒有任何 .md，回傳空的 Library，不報錯（require_index 為 True 時除外）。
    最上層有 index.md（OKF 目錄）時檢查它與文件一致；require_index=True 時一定要有（真實文件庫用）。
    """
    directory = Path(directory)
    if not directory.is_dir():
        if require_index:
            raise LibraryError([(INDEX_FILE_NAME, "缺少 index.md（OKF 目錄）")])
        return Library()

    loaded: list[LibraryDoc] = []
    problems: list[tuple[str, str]] = []
    seen_ids: dict[str, str] = {}
    skipped_private = 0
    index_path: Path | None = None
    index_docs: list[_IndexDocInfo] = []
    unusable: set[str] = set()

    for path in sorted(directory.rglob("*.md")):
        rel_parts = path.relative_to(directory).parts
        if ARCHIVE_DIR_NAME in rel_parts[:-1]:
            continue
        rel = "/".join(rel_parts)
        name = rel_parts[-1]
        if name == INDEX_FILE_NAME and len(rel_parts) == 1:
            index_path = path
            continue
        if name in OKF_RESERVED_NAMES:
            problems.append((rel, "OKF 保留檔名（index.md、log.md）；只接受文件庫最上層的 index.md"))
            continue

        doc, is_public, file_problems, (okf_type, okf_description) = _parse_file_with_okf(path, rel)
        for p in file_problems:
            problems.append((rel, p))
        if doc is None:
            unusable.add(rel)
            continue

        # id 不可重複，連 public: false 的文件也算
        if doc.id in seen_ids:
            problems.append((rel, f"id 重複（也出現在 {seen_ids[doc.id]}）"))
            unusable.add(rel)
            continue
        seen_ids[doc.id] = rel
        index_docs.append(_IndexDocInfo(rel, doc.title, is_public, okf_type, okf_description))

        if is_public:
            loaded.append(doc)
        else:
            skipped_private += 1  # 不載入，內文也不保留

    if index_path is not None:
        problems.extend(_check_index(index_path, index_docs, unusable))
    elif require_index:
        problems.append((INDEX_FILE_NAME, "缺少 index.md（OKF 目錄）"))

    if problems:
        raise LibraryError(problems)
    return Library(docs=tuple(loaded), skipped_private=skipped_private)


def main() -> int:
    """檢查文件庫：列出載入了哪些文件。系辦換新版文件後可以先跑一次。"""
    from sop_agent.config import load_config

    ap = argparse.ArgumentParser(description="檢查文件庫")
    ap.add_argument("directory", nargs="?", default=None)
    args = ap.parse_args()
    directory = Path(args.directory) if args.directory else load_config().library_dir

    try:
        # 不帶路徑時檢查的是真實文件庫：一定要有 index.md（OKF 目錄）
        lib = load_library(directory, require_index=args.directory is None)
    except LibraryError as e:
        print("文件庫有問題：")
        for name, problem in e.problems:
            print(f"  {name}：{problem}")
        return 1

    if not lib.docs:
        print("文件庫是空的（沒有可載入的文件）。")
    for d in lib.docs:
        scope = "、".join(d.stages) if d.stages else "所有階段"
        print(f"  {d.id}  {d.version_date}  [{scope}]  {d.title}")
    print(f"已載入 {len(lib.docs)} 份；略過不公開 {lib.skipped_private} 份。")
    print(f"文件庫最後更新日期：{lib.last_updated or '（無）'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
