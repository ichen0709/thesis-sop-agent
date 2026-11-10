"""library.json 的輸入案例：一批「檔案」交給文件庫載入器（本機版 library.py / Worker 版 scripts/library.ts）。

檔案用 {"rel": 相對路徑, "text": 內容} 表示；要放不合法的 UTF-8 時改用 {"rel": ..., "hex": 十六進位位元組}。
注意：檔名一律用小寫（Windows 上 Python 的路徑排序不分大小寫，混用大小寫會讓排序在不同平台不同）。
特殊字元（BOM）用 chr() 組出來，避免在原始碼裡放看不見的字元。
"""

from __future__ import annotations

from pathlib import Path

BOM = chr(0xFEFF)
ROOT = Path(__file__).resolve().parents[2]


def header(id="doc-a", title="標題", source="測試", version_date="2025-01-01", public="true", stages=None, extra=""):
    lines = ["---", f"id: {id}", f"title: {title}", f"source: {source}", f"version_date: {version_date}", f"public: {public}"]
    if stages is not None:
        lines.append(f"stages: {stages}")
    if extra:
        lines.append(extra)
    lines.append("---")
    return "\n".join(lines) + "\n"


def doc(id="doc-a", body="這是內文。\n", **kw):
    return header(id=id, **kw) + body


def f(rel, text):
    return {"rel": rel, "text": text}


def case(name, files, known_stages=None):
    return {"name": name, "input": {"files": files, "known_stages": known_stages or []}}


def _fixture_files(directory: Path):
    files = []
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            files.append(f(p.relative_to(directory).as_posix(), p.read_text(encoding="utf-8")))
    return files


def build_cases():
    cases = [
        case("fixture_library_ok", _fixture_files(ROOT / "tests" / "fixtures" / "library_ok"), ["口試前", "口試後", "論文上傳", "離校"]),
        case("empty", []),
        case("only_gitkeep", [f(".gitkeep", "")]),
        case("non_md_files_ignored", [f("notes.txt", "x"), f("doc.markdown", "---\n壞的\n"), f("a-doc.md", doc("a-doc"))]),
        case("only_private_documents", [f("secret.md", doc("secret", public="false"))]),
        case("archive_ignored_even_if_broken", [
            f("doc-a.md", doc()),
            f("library_archive/broken.md", "壞掉，沒有檔頭"),
            f("sub/library_archive/deep.md", "也是壞掉"),
        ]),
        case("archive_copy_with_same_id_not_a_duplicate", [f("doc-a.md", doc()), f("library_archive/doc-a.md", doc(version_date="2020-01-01"))]),
        case("subfolders_loaded", [f("sub/deep/doc-a.md", doc())]),
        case("utf8_bom", [f("doc-a.md", BOM + doc())]),
        case("crlf_line_endings", [f("doc-a.md", doc(body="第一行\n第二行\n").replace("\n", "\r\n"))]),
        case("lone_cr_line_endings", [f("doc-a.md", doc(body="第一行\n第二行\n").replace("\n", "\r"))]),
        case("bom_and_crlf", [f("doc-a.md", (BOM + doc(body="內文\n")).replace("\n", "\r\n"))]),
        case("minimal_valid", [f("doc-a.md", doc())]),
        case("all_fields_stages_flow_list", [f("doc-a.md", doc(stages="[口試前, 離校]"))], ["口試前", "離校"]),
        case("stages_empty_flow_list", [f("doc-a.md", doc(stages="[]"))]),
        case("stages_empty_value", [f("doc-a.md", header(extra="stages:") + "內文\n")]),
        case("stages_missing_means_all", [f("doc-a.md", doc())]),
        case("stages_block_list", [f("doc-a.md", header(extra="stages:\n  - 口試前\n  - 離校") + "內文\n")]),
        case("stages_scalar_is_rejected", [f("doc-a.md", doc(stages="口試前"))]),
        case("stages_nested_is_rejected", [f("doc-a.md", doc(stages="[[a], b]"))]),
        case("stages_blank_item_is_rejected", [f("doc-a.md", doc(stages='[口試前, ""]'))]),
        case("stages_not_in_menu_reported", [f("doc-a.md", doc(stages="[口試前, 不存在的階段]"))], ["口試前"]),
        case("unknown_field_rejected", [f("doc-a.md", header(extra="titel: 打錯字") + "內文\n")]),
    ]
    for field in ("id", "title", "source", "version_date", "public"):
        lines = [l for l in header().splitlines() if not l.startswith(f"{field}:")]
        cases.append(case(f"missing_{field}", [f("doc-a.md", "\n".join(lines) + "\n內文\n")]))
    cases += [
        case("empty_title", [f("doc-a.md", doc(title=""))]),
        case("title_is_a_list", [f("doc-a.md", doc(title="[a, b]"))]),
        case("public_is_a_list", [f("doc-a.md", doc(public="[true]"))]),
        case("id_does_not_match_filename", [f("other-name.md", doc("doc-a"))]),
        case("id_with_dot_rejected", [f("a.b.md", doc("a.b"))]),
        case("id_with_leading_hyphen_rejected", [f("-a.md", doc("-a"))]),
        case("id_with_underscore_and_digits_ok", [f("a_b-1.md", doc("a_b-1")), f("1abc.md", doc("1abc"))]),
        case("duplicate_id_in_two_folders", [f("doc-a.md", doc()), f("sub/doc-a.md", doc())]),
        case("duplicate_id_with_private_document", [f("doc-a.md", doc()), f("sub/doc-a.md", doc(public="false"))]),
        case("version_not_padded", [f("doc-a.md", doc(version_date="2025-1-1"))]),
        case("version_without_dashes", [f("doc-a.md", doc(version_date="20250101"))]),
        case("version_month_13", [f("doc-a.md", doc(version_date="2025-13-01"))]),
        case("version_feb_30", [f("doc-a.md", doc(version_date="2025-02-30"))]),
        case("version_fullwidth_digits", [f("doc-a.md", doc(version_date="２０２５-01-01"))]),
        case("version_leap_day_ok", [f("doc-a.md", doc(version_date="2028-02-29"))]),
        case("version_not_a_leap_year", [f("doc-a.md", doc(version_date="2025-02-29"))]),
        case("public_yes_rejected", [f("doc-a.md", doc(public="yes"))]),
        case("public_quoted_false_is_private", [f("doc-a.md", doc(public='"false"'))]),
        case("public_false_not_loaded", [f("doc-a.md", doc()), f("secret.md", doc("secret", public="false", body="秘密內文\n"))]),
        case("private_header_still_validated", [f("secret.md", header(id="secret", public="false", title="").replace("title: \n", "") + "x\n")]),
        case("no_front_matter", [f("doc-a.md", "只有內文，沒有檔頭\n")]),
        case("front_matter_unclosed", [f("doc-a.md", "---\nid: doc-a\ntitle: x\n內文\n")]),
        case("front_matter_not_on_first_line", [f("doc-a.md", "\n" + doc())]),
        case("front_matter_after_spaces", [f("doc-a.md", "  " + doc())]),
        case("opening_fence_with_text", [f("doc-a.md", "---abc\nid: doc-a\n---\n內文\n")]),
        case("opening_fence_only", [f("doc-a.md", "---")]),
        case("invalid_yaml", [f("doc-a.md", "---\nid: [unclosed\n---\n內文\n")]),
        case("colon_in_unquoted_title", [f("doc-a.md", doc(title="第一章: 總則"))]),
        case("colon_in_quoted_title", [f("doc-a.md", doc(title='"第一章：總則"'))]),
        case("header_is_a_list", [f("doc-a.md", "---\n- a\n- b\n---\n內文\n")]),
        case("header_is_a_scalar", [f("doc-a.md", "---\n只是一行字\n---\n內文\n")]),
        case("empty_header", [f("doc-a.md", "---\n---\n內文\n")]),
        case("inline_comment_in_header", [f("doc-a.md", header(public="true  # 說明文字") + "內文\n")]),
        case("duplicate_keys_last_wins", [f("doc-a.md", header(extra="title: 後面的標題") + "內文\n")]),
        case("body_kept_exactly", [f("doc-a.md", header() + "\n\n開頭有空行\n---\n中間有分隔線\n結尾沒有換行")]),
        case("empty_body", [f("doc-a.md", header())]),
        case("closing_fence_with_trailing_spaces", [f("doc-a.md", header().replace("\n---\n", "\n---  \n") + "內文\n")]),
        case("closing_fence_at_end_of_file", [f("doc-a.md", header().rstrip("\n"))]),
        case("four_dashes_is_not_a_fence", [f("doc-a.md", "---\nid: doc-a\n----\ntitle: x\n---\n內文\n")]),
        case("invalid_utf8", [{"rel": "doc-a.md", "hex": "2d2d2d0a69643a20c3280a2d2d2d0a"}]),
        case("all_problems_reported_at_once", [
            f("a-doc.md", header(id="a-doc", version_date="壞日期")),
            f("b-doc.md", "沒有檔頭"),
            f("c-doc.md", header(id="x-doc", public="maybe")),
        ]),
        case("last_updated_ignores_private", [
            f("a-doc.md", doc("a-doc", version_date="2025-03-01")),
            f("b-doc.md", doc("b-doc", version_date="2025-09-15")),
            f("c-doc.md", doc("c-doc", version_date="2026-01-01", public="false")),
        ]),
        case("sorted_by_path_parts", [
            f("z-doc.md", doc("z-doc")),
            f("m-x.md", doc("m-x")),
            f("m/c-doc.md", doc("c-doc")),
            f("a-doc.md", doc("a-doc")),
        ]),
        case("chars_count_code_points", [f("doc-a.md", doc(body="\U0001F600\U00020000表格\n"))]),
        case("title_and_source_with_unicode", [f("doc-a.md", doc(title="論文口試辦理流程（Oral Exam）", source="系辦（2025-09-01 提供）"))]),
    ]
    return cases
