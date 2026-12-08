// 文件庫的純邏輯（對應本機版 library.py）：檔頭解析、檢查、組成登記表。
//
// 這個檔案沒有任何檔案系統呼叫：輸入是「路徑加位元組」的清單，輸出是文件、問題清單與警告。
// 讀檔由 build-library.ts 負責，所以這裡可以直接用與本機版共用的測試向量檢查。
// 建置腳本是唯一讓 library/ 進入打包的入口；Worker 執行時完全不會用到這個檔案。

import { parseDocument } from "yaml";
import { isRealDate } from "../src/contact";
import { pyLen, pyLstrip, pyStrip } from "../src/pystr";
import type { Library, LibraryDoc } from "../src/selector";

export const ARCHIVE_DIR_NAME = "library_archive";
export const REQUIRED_FIELDS = ["id", "title", "source", "version_date", "public"] as const;
// type、description 是 OKF（Open Knowledge Format v0.3）的欄位：只用在 index.md 的一致性檢查，
// 不放進 LibraryDoc，所以不會進 prompt、打包產物，也不影響字數預算與出處驗證。
// 語意分析表欄位（選文件用，見 scripts/routing.ts）：這裡只「認得」它們，不檢查內容、不放進 LibraryDoc，
// 所以不會進 prompt 與打包的文件資料；內容的檢查在 routing.ts。本機版（Python）同樣認得並忽略這四個欄位。
export const ROUTING_FIELDS = ["summary", "topics", "example_questions", "not_for"] as const;
export type RoutingField = (typeof ROUTING_FIELDS)[number];
/** 檔頭裡這四個欄位的原始值（沒寫的欄位不在裡面）。 */
export type RawRouting = Partial<Record<RoutingField, unknown>>;
export const OPTIONAL_FIELDS = ["stages", "type", "description", ...ROUTING_FIELDS] as const;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** OKF 的保留檔名。只有文件庫最上層的 index.md 被當成目錄；其他位置的 index.md 與任何 log.md 都報問題。 */
export const INDEX_FILE_NAME = "index.md";
export const OKF_RESERVED_NAMES = ["index.md", "log.md"] as const;
export const OKF_VERSION = "0.3";
const INDEX_FIELDS = ["okf_version", "title", "description", "license"] as const;
// 條目：- [標題](./檔名.md) - 描述（[\s\S] 而不是 .，與 Python 的 re 行為一致）
const INDEX_ENTRY = /^- \[([^\]]+)\]\((\.\/[^)]+)\) - ([\s\S]+)$/;

export interface RawFile {
  /** 相對於文件庫資料夾的路徑，一律用 "/" 分隔。 */
  rel: string;
  bytes: Uint8Array;
}

export type FileKind = "read" | "archive" | "ignored" | "wrong_case_md" | "okf_index" | "okf_reserved";

/**
 * 決定一個檔案要不要讀。這是「哪些檔案可以被讀」的唯一規則：
 * - 路徑中任何一層資料夾名為 library_archive：不讀（舊版封存）。
 * - 最上層的 index.md：OKF 目錄（okf_index），不是文件，交給 index 檢查。
 * - 其他位置的 index.md、任何位置的 log.md：OKF 保留檔名（okf_reserved），報問題，不靜默略過。
 * - 副檔名剛好是小寫 .md：讀。
 * - 副檔名只是大小寫不同的 md（.MD、.Md）：不讀，但要警告，不能靜默略過。
 * - 其他（.gitkeep、.txt…）：忽略。
 */
export function classifyFile(rel: string): FileKind {
  const parts = rel.split("/");
  if (parts.slice(0, -1).includes(ARCHIVE_DIR_NAME)) return "archive";
  const name = parts[parts.length - 1] ?? "";
  if (name === INDEX_FILE_NAME && parts.length === 1) return "okf_index";
  if ((OKF_RESERVED_NAMES as readonly string[]).includes(name)) return "okf_reserved";
  if (name.endsWith(".md")) return "read";
  if (name.toLowerCase().endsWith(".md")) return "wrong_case_md";
  return "ignored";
}

/** 與 Python 的 sorted(Path) 相同：依路徑各層的名稱逐層比較。 */
export function comparePaths(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return pa.length - pb.length;
}

/** UTF-8 解碼；去掉開頭的 BOM；換行一律轉成 \n（與 Python 的 read_text 相同）。不是合法 UTF-8 回傳 null。 */
export function decodeLibraryText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (text.startsWith(String.fromCharCode(0xfeff))) text = text.slice(1);
  return text.replace(/\r\n?/g, "\n");
}

/** 切出檔頭與內文。檔頭必須從第一行開始，用單獨一行的 --- 包住。 */
function splitFrontMatter(text: string): { fm: string; body: string } | null {
  const lines = text.split("\n");
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0]!)) return null;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i]!)) {
      const fm = lines.slice(1, i).map((l) => l + "\n").join("");
      const body = lines.slice(i + 1).join("\n");
      return { fm, body };
    }
  }
  return null;
}

/** OKF 欄位（只給 index 檢查用，不進 LibraryDoc）。沒寫的是 null。 */
export interface OkfFields {
  type: string | null;
  description: string | null;
}

interface ParsedFile {
  doc: LibraryDoc | null;
  isPublic: boolean;
  problems: string[];
  okf: OkfFields;
  routing: RawRouting;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && pyStrip(v) !== "";
}

type HeaderResult = { meta: Map<string, unknown>; body: string } | { problem: string };

/** 解碼、切出檔頭、用 failsafe 解析 YAML。文件與 index.md 共用同一套規則與問題訊息。 */
function readHeader(bytes: Uint8Array): HeaderResult {
  const text = decodeLibraryText(bytes);
  if (text === null) return { problem: "不是 UTF-8 編碼" };

  const split = splitFrontMatter(text);
  if (split === null) {
    if (pyLstrip(text).startsWith("---") && !text.startsWith("---")) return { problem: "檔頭必須從第一行開始" };
    if (text.startsWith("---")) return { problem: "檔頭沒有結尾的 ---" };
    return { problem: "沒有檔頭" };
  }

  // failsafe：所有純量都當字串，不自動轉日期或布林，由下面自己驗證（對應 PyYAML 的 BaseLoader）
  let parsed: unknown;
  try {
    const document = parseDocument(split.fm, { schema: "failsafe", uniqueKeys: false, logLevel: "silent" });
    if (document.errors.length > 0) return { problem: "檔頭不是合法的 YAML" };
    parsed = document.toJS({ mapAsMap: true });
  } catch {
    return { problem: "檔頭不是合法的 YAML" };
  }
  if (parsed === null || parsed === undefined) parsed = new Map<string, unknown>();
  if (!(parsed instanceof Map)) return { problem: "檔頭必須是「欄位: 值」的格式" };
  // 空值（「欄位:」後面沒寫）和 BaseLoader 一樣當成空字串
  const meta = new Map<string, unknown>([...parsed.entries()].map(([k, v]) => [String(k), v === null ? "" : v]));
  return { meta, body: split.body };
}

const NO_OKF: OkfFields = { type: null, description: null };

function parseFile(bytes: Uint8Array, rel: string): ParsedFile {
  const header = readHeader(bytes);
  if ("problem" in header) return { doc: null, isPublic: true, problems: [header.problem], okf: NO_OKF, routing: {} };
  const { meta } = header;
  const split = { body: header.body };

  const problems: string[] = [];
  const allowed = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);
  for (const key of meta.keys()) {
    if (!allowed.has(key)) problems.push(`不認得的欄位 ${key}`);
  }
  for (const field of REQUIRED_FIELDS) {
    if (!meta.has(field)) problems.push(`缺少欄位 ${field}`);
    else if (!isNonEmptyString(meta.get(field))) problems.push(`欄位 ${field} 是空的或格式不對`);
  }

  const id = meta.get("id");
  if (isNonEmptyString(id)) {
    const name = rel.split("/").pop()!;
    const stem = name.slice(0, -".md".length);
    if (!ID_PATTERN.test(id)) problems.push("id 只能用英數字、底線、連字號，且開頭是英數字");
    else if (id !== stem) problems.push("id 與檔名不一致");
  }

  const version = meta.get("version_date");
  if (isNonEmptyString(version)) {
    if (!(DATE_PATTERN.test(version) && isRealDate(version))) {
      problems.push("version_date 格式錯誤（需要 YYYY-MM-DD 的真實日期）");
    }
  }

  const publicRaw = meta.get("public");
  let isPublic = true;
  if (isNonEmptyString(publicRaw)) {
    if (publicRaw === "true") isPublic = true;
    else if (publicRaw === "false") isPublic = false;
    else problems.push("public 只能是 true 或 false");
  }

  let stages: string[] = [];
  if (meta.has("stages")) {
    const raw = meta.get("stages");
    if (raw === "") stages = [];
    else if (Array.isArray(raw) && raw.every(isNonEmptyString)) stages = [...raw];
    else problems.push("stages 必須是清單，例如 [口試前, 離校]");
  }

  // OKF 欄位：可以不寫；有寫就必須是非空字串（有 index.md 時才變成必填，見 checkIndex）
  const okf: OkfFields = { type: null, description: null };
  for (const field of ["type", "description"] as const) {
    if (!meta.has(field)) continue;
    const v = meta.get(field);
    if (isNonEmptyString(v)) okf[field] = pyStrip(v);
    else problems.push(`欄位 ${field} 是空的或格式不對`);
  }

  const routing: RawRouting = {};
  for (const field of ROUTING_FIELDS) {
    if (meta.has(field)) routing[field] = meta.get(field);
  }

  if (problems.length > 0) return { doc: null, isPublic, problems, okf: NO_OKF, routing: {} };

  return {
    okf,
    routing,
    doc: {
      id: id as string,
      title: pyStrip(meta.get("title") as string),
      source: pyStrip(meta.get("source") as string),
      version_date: version as string,
      stages,
      body: split.body,
      path: rel,
    },
    isPublic,
    problems: [],
  };
}

export interface PrivateProbe {
  id: string;
  title: string;
  /** 內文開頭一小段，只用來在建置結束前確認它沒有出現在產出裡。 */
  body_head: string;
}

export interface AssembleResult {
  library: Library;
  /** (檔名, 問題)。有任何問題時 library 是空的，呼叫端應讓建置失敗。 */
  problems: [string, string][];
  /** 副檔名大小寫不對的 md 檔（沒有被載入，要警告）。 */
  wrong_case: string[];
  /** 不公開文件的識別片段（只在記憶體裡，用於產出自我檢查，不會寫出）。 */
  private_probes: PrivateProbe[];
  /** 公開文件的語意分析表原始欄位（依路徑順序）；不公開文件一律不在裡面。內容由 routing.ts 檢查。 */
  routing: { id: string; raw: RawRouting }[];
}

/**
 * 組成登記表。依路徑排序；封存資料夾與非 .md 的檔案不讀；public: false 的檔頭照樣檢查但不載入；
 * id 不可重複（連不公開的也算）。有任何問題就一次報完，不回傳部分結果。
 */
export interface AssembleOptions {
  /** true：最上層一定要有 index.md（真實文件庫用）。預設 false：有 index.md 才檢查。 */
  requireIndex?: boolean;
}

export function assembleLibrary(files: RawFile[], options: AssembleOptions = {}): AssembleResult {
  const sorted = [...files].sort((a, b) => comparePaths(a.rel, b.rel));
  const loaded: LibraryDoc[] = [];
  const problems: [string, string][] = [];
  const wrongCase: string[] = [];
  const probes: PrivateProbe[] = [];
  const routingRaw: { id: string; raw: RawRouting }[] = [];
  const seen = new Map<string, string>();
  let skippedPrivate = 0;
  let indexBytes: Uint8Array | null = null;
  const entries: IndexDocInfo[] = [];
  const unusable = new Set<string>();

  for (const file of sorted) {
    const kind = classifyFile(file.rel);
    if (kind === "wrong_case_md") wrongCase.push(file.rel);
    if (kind === "okf_index") {
      indexBytes = file.bytes;
      continue;
    }
    if (kind === "okf_reserved") {
      problems.push([file.rel, "OKF 保留檔名（index.md、log.md）；只接受文件庫最上層的 index.md"]);
      continue;
    }
    if (kind !== "read") continue;

    const { doc, isPublic, problems: fileProblems, okf, routing } = parseFile(file.bytes, file.rel);
    for (const p of fileProblems) problems.push([file.rel, p]);
    if (doc === null) {
      unusable.add(file.rel);
      continue;
    }

    if (seen.has(doc.id)) {
      problems.push([file.rel, `id 重複（也出現在 ${seen.get(doc.id)}）`]);
      unusable.add(file.rel);
      continue;
    }
    seen.set(doc.id, file.rel);
    entries.push({ rel: file.rel, title: doc.title, isPublic, ...okf });

    // 防護 1 開始：不公開文件不載入，內文也不保留（只留識別片段，供建置結束前的自我檢查）
    if (isPublic) {
      loaded.push(doc);
      routingRaw.push({ id: doc.id, raw: routing });
    } else {
      skippedPrivate++; // 不載入，內文也不保留
      probes.push({ id: doc.id, title: doc.title, body_head: Array.from(doc.body).slice(0, 24).join("") });
    }
    // 防護 1 結束
  }

  if (indexBytes !== null) problems.push(...checkIndex(indexBytes, entries, unusable));
  else if (options.requireIndex) problems.push([INDEX_FILE_NAME, "缺少 index.md（OKF 目錄）"]);

  const library: Library = problems.length > 0 ? { docs: [], skipped_private: 0 } : { docs: loaded, skipped_private: skippedPrivate };
  return { library, problems, wrong_case: wrongCase, private_probes: probes, routing: problems.length > 0 ? [] : routingRaw };
}

/** index 檢查需要的文件資訊（只有檔頭合格、id 不重複的文件；不含內文）。 */
export interface IndexDocInfo extends OkfFields {
  rel: string;
  title: string;
  isPublic: boolean;
}

/**
 * OKF 目錄 index.md 與文件的一致性檢查。問題順序固定（與本機版相同）：
 * 1. index.md 檔頭；2. 文件缺 type／description（路徑順序）；3. 條目逐行；4. 沒被列出的公開文件（路徑順序）。
 * 訊息只有檔名與問題種類，不含標題或描述的內容。
 * unusable：檔頭有問題或 id 重複的文件，它們已經各自報過問題，條目指向它們時不再重複報。
 */
export function checkIndex(bytes: Uint8Array, docs: IndexDocInfo[], unusable: ReadonlySet<string>): [string, string][] {
  const problems: [string, string][] = [];
  const add = (problem: string) => problems.push([INDEX_FILE_NAME, problem]);

  const header = readHeader(bytes);
  if ("problem" in header) {
    add(header.problem);
    return problems;
  }
  const { meta, body } = header;
  const allowed = new Set<string>(INDEX_FIELDS);
  for (const key of meta.keys()) {
    if (!allowed.has(key)) add(`不認得的欄位 ${key}`);
  }
  for (const field of ["okf_version", "title", "description"] as const) {
    if (!meta.has(field)) add(`缺少欄位 ${field}`);
    else if (!isNonEmptyString(meta.get(field))) add(`欄位 ${field} 是空的或格式不對`);
  }
  if (meta.has("license") && !isNonEmptyString(meta.get("license"))) add("欄位 license 是空的或格式不對");
  const version = meta.get("okf_version");
  if (isNonEmptyString(version) && pyStrip(version) !== OKF_VERSION) add(`okf_version 必須是 ${OKF_VERSION}`);

  for (const d of docs) {
    if (d.type === null) problems.push([d.rel, "有 index.md 時必須有欄位 type"]);
    if (d.description === null) problems.push([d.rel, "有 index.md 時必須有欄位 description"]);
  }

  const byRel = new Map(docs.map((d) => [d.rel, d]));
  const listed = new Set<string>();
  body.split("\n").forEach((line, i) => {
    const lineNo = i + 1;
    if (pyStrip(line) === "" || line.startsWith("#")) return;
    const m = INDEX_ENTRY.exec(line);
    if (m === null) {
      add(`內文第 ${lineNo} 行看不懂（只能是標題、空行或「- [標題](./檔名.md) - 描述」）`);
      return;
    }
    const rel = m[2]!.slice(2);
    const segments = rel.split("/");
    if (!rel.endsWith(".md") || rel.includes("\\") || segments.some((s) => s === "" || s === "." || s === "..")) {
      add(`內文第 ${lineNo} 行的連結格式不對（必須是 ./檔名.md）`);
      return;
    }
    if (listed.has(rel)) {
      add(`重複列出 ${rel}`);
      return;
    }
    listed.add(rel);
    const doc = byRel.get(rel);
    if (doc === undefined) {
      if (!unusable.has(rel)) add(`條目指向不存在的文件 ${rel}`);
      return;
    }
    if (!doc.isPublic) {
      add(`不可以列出不公開的文件 ${rel}`);
      return;
    }
    if (pyStrip(m[1]!) !== doc.title) add(`條目標題與檔頭 title 不同：${rel}`);
    if (doc.description !== null && pyStrip(m[3]!) !== doc.description) add(`條目描述與檔頭 description 不同：${rel}`);
  });

  for (const d of docs) {
    if (d.isPublic && !listed.has(d.rel)) add(`沒有列出 ${d.rel}`);
  }
  return problems;
}

/** 文件庫最後更新日期：已載入文件版本日期的最大值。沒有文件就是 null。 */
export function lastUpdated(library: Library): string | null {
  return library.docs.reduce<string | null>((max, d) => (max === null || d.version_date > max ? d.version_date : max), null);
}

/** 文件的 stages 裡，不在階段選單中的名稱（排序後去重）。這些名稱的文件選了階段後會選不到。 */
export function unknownLibraryStages(library: Library, stageNames: readonly string[]): string[] {
  const known = new Set(stageNames);
  return [...new Set(library.docs.flatMap((d) => d.stages).filter((s) => !known.has(s)))].sort();
}

export interface ManifestDoc {
  id: string;
  title: string;
  version_date: string;
  stages: string[];
  path: string;
  /** 內文字數（code point），和 max_prompt_chars 同一種算法；階段 5 拿來對照 countTokens。 */
  chars: number;
  bytes: number;
}

export interface Manifest {
  docs: ManifestDoc[];
  /** 只記份數，不記不公開文件的檔名。 */
  skipped_private: number;
  total_chars: number;
  total_bytes: number;
  last_updated: string | null;
  stages: { names: string[]; placeholder: boolean };
  contact: { included: boolean };
}

export function buildManifest(
  library: Library,
  stages: { names: string[]; placeholder: boolean },
  contactIncluded: boolean,
): Manifest {
  const encoder = new TextEncoder();
  const docs: ManifestDoc[] = library.docs.map((d) => ({
    id: d.id,
    title: d.title,
    version_date: d.version_date,
    stages: d.stages,
    path: d.path,
    chars: pyLen(d.body),
    bytes: encoder.encode(d.body).length,
  }));
  return {
    docs,
    skipped_private: library.skipped_private,
    total_chars: docs.reduce((n, d) => n + d.chars, 0),
    total_bytes: docs.reduce((n, d) => n + d.bytes, 0),
    last_updated: lastUpdated(library),
    stages: { names: [...stages.names], placeholder: stages.placeholder },
    contact: { included: contactIncluded },
  };
}
