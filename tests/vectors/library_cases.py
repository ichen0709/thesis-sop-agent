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


def case(name, files, known_stages=None, require_index=False):
    inp = {"files": files, "known_stages": known_stages or []}
    if require_index:  # 只有 OKF 的新案例會帶這個鍵；既有案例的輸入不變
        inp["require_index"] = True
    return {"name": name, "input": inp}


# ---- OKF（Open Knowledge Format v0.3）：type、description 與最上層的 index.md ----

def okf_doc(id="doc-a", title="標題", type_="Procedure", description="一句摘要。", public="true", body="這是內文。\n"):
    extra = []
    if type_ is not None:
        extra.append(f"type: {type_}")
    if description is not None:
        extra.append(f"description: {description}")
    return header(id=id, title=title, public=public, extra="\n".join(extra)) + body


def okf_index(*entries, fm=None, heading="# 文件\n\n"):
    fields = fm if fm is not None else ['okf_version: "0.3"', "title: 測試文件庫", "description: 測試用目錄"]
    return "---\n" + "".join(l + "\n" for l in fields) + "---\n" + heading + "".join(e + "\n" for e in entries)


def entry(rel, title="標題", description="一句摘要。"):
    return f"- [{title}](./{rel}) - {description}"


def okf_cases():
    a = f("a-doc.md", okf_doc("a-doc", title="甲文件", description="甲的摘要。"))
    b = f("b-doc.md", okf_doc("b-doc", title="乙文件", type_="Regulation", description="乙的摘要。"))
    secret = f("secret.md", okf_doc("secret", title="不公開", public="false", body="秘密內文\n"))
    ea = entry("a-doc.md", "甲文件", "甲的摘要。")
    eb = entry("b-doc.md", "乙文件", "乙的摘要。")
    return [
        case("okf_index_ok", [a, b, secret, f("index.md", okf_index(ea, eb))]),
        case("okf_index_sections_license_bom_crlf", [a, b, f("index.md", (BOM + okf_index(
            ea, "", "## 規定", "", eb,
            fm=['okf_version: "0.3"', "title: 測試文件庫", "description: 測試用目錄", "license: CC-BY-4.0"],
        )).replace("\n", "\r\n"))]),
        case("okf_index_entry_whitespace_trimmed", [a, f("index.md", okf_index("- [ 甲文件 ](./a-doc.md) -  甲的摘要。  "))]),
        case("okf_index_only_no_documents", [f("index.md", okf_index())]),
        case("okf_fields_allowed_without_index", [a, b]),
        case("okf_type_empty_rejected", [f("doc-a.md", okf_doc(type_='""'))]),
        case("okf_description_is_a_list_rejected", [f("doc-a.md", okf_doc(description="[a, b]"))]),
        case("okf_index_requires_type", [f("doc-a.md", okf_doc(type_=None)), f("index.md", okf_index(entry("doc-a.md")))]),
        case("okf_index_requires_description", [f("doc-a.md", okf_doc(description=None)), f("index.md", okf_index(entry("doc-a.md")))]),
        case("okf_index_private_doc_still_needs_type", [a, f("secret.md", okf_doc("secret", public="false", type_=None)), f("index.md", okf_index(ea))]),
        case("okf_index_missing_entry", [a, b, f("index.md", okf_index(ea))]),
        case("okf_index_entry_to_missing_file", [a, f("index.md", okf_index(ea, entry("no-such.md")))]),
        case("okf_index_entry_to_archive_file", [a, f("library_archive/old.md", okf_doc("old")), f("index.md", okf_index(ea, entry("library_archive/old.md")))]),
        case("okf_index_lists_private_doc", [a, secret, f("index.md", okf_index(ea, entry("secret.md", "不公開")))]),
        case("okf_index_duplicate_entry", [a, f("index.md", okf_index(ea, ea))]),
        case("okf_index_title_mismatch", [a, f("index.md", okf_index(entry("a-doc.md", "甲文件（舊名）", "甲的摘要。")))]),
        case("okf_index_description_mismatch", [a, f("index.md", okf_index(entry("a-doc.md", "甲文件", "別的摘要。")))]),
        case("okf_index_entry_to_broken_doc_not_reported_twice", [a, f("broken.md", "沒有檔頭\n"), f("index.md", okf_index(ea, entry("broken.md")))]),
        case("okf_index_entry_to_duplicate_id_doc", [a, f("sub/a-doc.md", okf_doc("a-doc", title="甲文件", description="甲的摘要。")), f("index.md", okf_index(ea, entry("sub/a-doc.md", "甲文件", "甲的摘要。")))]),
        case("okf_index_subfolder_entry_ok", [f("sub/c-doc.md", okf_doc("c-doc", title="丙文件")), f("index.md", okf_index(entry("sub/c-doc.md", "丙文件")))]),
        case("okf_index_no_front_matter", [a, f("index.md", "# 文件\n\n" + ea + "\n")]),
        case("okf_index_invalid_yaml", [a, f("index.md", "---\ntitle: [unclosed\n---\n" + ea + "\n")]),
        case("okf_index_okf_version_wrong", [a, f("index.md", okf_index(ea, fm=['okf_version: "0.2"', "title: 測試文件庫", "description: 測試用目錄"]))]),
        case("okf_index_unknown_key_and_missing_fields", [a, f("index.md", okf_index(ea, fm=["okf_version: 0.3", "version: 1", "title:"]))]),
        case("okf_index_license_empty", [a, f("index.md", okf_index(ea, fm=['okf_version: "0.3"', "title: 測試文件庫", "description: 測試用目錄", "license:"]))]),
        case("okf_index_unparseable_lines", [a, f("index.md", okf_index(ea, "* [甲文件](./a-doc.md) - 甲的摘要。", "隨手寫的一行字", "- [甲文件](./a-doc.md)"))]),
        case("okf_index_link_without_dot_slash", [a, f("index.md", okf_index(ea, "- [乙文件](b-doc.md) - 乙的摘要。"))]),
        case("okf_index_link_bad_paths", [a, f("index.md", okf_index(
            ea, "- [x](./../a-doc.md) - x", "- [x](./sub//a.md) - x", "- [x](./a-doc.txt) - x", "- [x](./sub\\a.md) - x",
        ))]),
        case("okf_index_problems_in_fixed_order", [
            f("a-doc.md", okf_doc("a-doc", title="甲文件", type_=None, description="甲的摘要。")),
            b,
            f("index.md", okf_index("看不懂的行", ea, fm=['okf_version: "0.3"', "title: 測試文件庫", "description: 測試用目錄", "owner: 某人"])),
        ]),
        case("okf_log_md_rejected", [a, f("log.md", "## 2026-12-03\n- 變更\n")]),
        case("okf_subfolder_index_md_rejected", [a, f("sub/index.md", "# 子目錄\n")]),
        case("okf_reserved_names_in_archive_ignored", [a, f("library_archive/log.md", "x\n"), f("library_archive/index.md", "x\n")]),
        case("okf_require_index_without_index_fails", [a], require_index=True),
        case("okf_require_index_empty_library_fails", [], require_index=True),
        case("okf_require_index_with_index_ok", [a, b, f("index.md", okf_index(ea, eb))], require_index=True),
        case("okf_index_doc_without_okf_fields_and_no_index_still_ok", [f("doc-a.md", doc())]),
    ]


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
    return cases + okf_cases()
