// 用假的 DOM 實際執行 web/app.js，檢查畫面邏輯（不需要瀏覽器）。
// 假 DOM 的 innerHTML／outerHTML 一被設定就丟錯，所以只要 app.js 用了就會失敗。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WEB = process.env.WEB_DIR;
const INDEX = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
const IDS = [...INDEX.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);

// ---- 假 DOM ----
class TextNode {
  constructor(text) { this.nodeType = 3; this.children = []; this._text = String(text); }
  get textContent() { return this._text; }
}
class El {
  constructor(tag) {
    this.tagName = tag; this.children = []; this._text = ""; this.listeners = {};
    this.hidden = false; this.disabled = false; this.value = ""; this.className = "";
  }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(_v) { throw new Error("innerHTML 不可使用"); }
  set outerHTML(_v) { throw new Error("outerHTML 不可使用"); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ preventDefault() {} }); }
  scrollIntoView(opts) { (this.scrolls ||= []).push(opts); }
  focus(opts) { this.focusOpts = opts; this.focused = true; }
}
function walk(node, out = []) { out.push(node); for (const c of node.children || []) walk(c, out); return out; }

function makeDocument() {
  const byId = Object.fromEntries(IDS.map((id) => [id, new El("el:" + id)]));
  byId["stage-placeholder"].hidden = true;
  byId["waiting"].hidden = true;
  byId["waiting-long"].hidden = true; // 第二段等待提示：index.html 裡一開始就是 hidden
  byId["length-message"].hidden = true;
  return {
    byId,
    createElement: (tag) => new El(tag),
    createTextNode: (t) => new TextNode(t),
    getElementById: (id) => byId[id] ?? null,
  };
}

const META = {
  stages: ["口試前", "離校"],
  stages_placeholder: true,
  library_updated: "2025-10-01",
  max_question_chars: 500,
  disclaimer: "本回答依系辦文件整理，僅供參考；正式規定以系辦公告為準。",
  unavailable_text: "現在無法回答，請稍後再試，或直接洽系辦。",
  text: {
    stage_label: "目前階段", no_stage_option: "請選擇階段", stage_required: "請先選擇階段", question_label: "你的問題",
    hint: "每次提問是獨立的，請把完整情況寫在問題裡", send: "送出", waiting: "正在查文件…",
    too_long: "問題太長，請縮短", empty: "請輸入問題", question_prefix: "問：",
    library_updated_label: "文件庫最後更新日期", library_empty_label: "（目前沒有文件）",
    placeholder_label: "範例資料，非正式規定",
  },
};

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() { for (let i = 0; i < 5; i++) await tick(); }
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const jsonResponse = (body, ok = true) => ({ ok, json: async () => body });

let counter = 0;
// 複製 app.js 與 safe.js 到暫存資料夾，只把絕對路徑 "/safe.js" 改成 "./safe.mjs" 讓 Node 找得到
function loadApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sop-js-"));
  fs.copyFileSync(path.join(WEB, "safe.js"), path.join(dir, "safe.mjs"));
  const src = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
  assert.ok(src.includes('from "/safe.js"'));
  fs.writeFileSync(path.join(dir, "app.mjs"), src.replace('from "/safe.js"', 'from "./safe.mjs"'));
  return pathToFileURL(path.join(dir, "app.mjs")).href + "?n=" + counter++;
}

async function boot({ askHandler, meta = META } = {}) {
  const doc = makeDocument();
  const calls = [];
  globalThis.document = doc;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url === "/api/meta") return jsonResponse(meta);
    if (url === "/api/ask") return askHandler(JSON.parse(opts.body));
    throw new Error("不該呼叫的網址 " + url);
  };
  await import(loadApp());
  await settle();
  return { doc, calls, el: doc.byId };
}
// 有階段可選時一定要先選階段才能送出：預設先選「口試前」（stage: null 代表刻意不選）
const typeText = (app, text, { stage = "口試前" } = {}) => {
  if (stage !== null && app.el["stage"].value === "") { app.el["stage"].value = stage; app.el["stage"].dispatch("change"); }
  app.el["question"].value = text; app.el["question"].dispatch("input");
};
const submit = (app) => app.el["form"].dispatch("submit");
const allText = (node) => walk(node).map((n) => n.textContent).join("\n");
const askCalls = (app) => app.calls.filter((c) => c.url === "/api/ask");

const ANSWER = {
  kind: "answer", notice: null, answer: "請備妥文件。",
  sections: [
    { title: "下一步", items: [{ label: null, text: "備妥口試申請表", refs: [1], missing: false }] },
    { title: "相關表單", items: [{ label: null, text: "文件未載明", refs: [], missing: true }] },
    { title: "期限與窗口", items: [
      { label: "期限", text: "口試前 14 日（適用：114 學年度第 1 學期；依《口試辦理流程》2025-09-01 版）", refs: [1], missing: false },
      { label: "窗口", text: "文件未載明", refs: [], missing: true } ] },
  ],
  sources_title: "出處",
  sources: [{ n: 1, label: "口試辦理流程（2025-09-01）", quote: "口試申請應於口試日前 14\n日內" }],
};

// ---- 測試 ----
test("載入後：固定文字、階段選單、占位標示、文件庫日期都由伺服器提供", async () => {
  const app = await boot({});
  assert.equal(app.el["disclaimer"].textContent, META.disclaimer);
  assert.equal(app.el["hint"].textContent, "每次提問是獨立的，請把完整情況寫在問題裡");
  assert.equal(app.el["stage-label"].textContent, "目前階段");
  assert.deepEqual(app.el["stage"].children.map((o) => o.textContent), ["請選擇階段", "口試前", "離校"]);
  assert.deepEqual(app.el["stage"].children.map((o) => o.value), ["", "口試前", "離校"]);
  assert.equal(app.el["stage-placeholder"].hidden, false);
  assert.equal(app.el["stage-placeholder"].textContent, "範例資料，非正式規定");
  assert.equal(app.el["library-updated"].textContent, "文件庫最後更新日期：2025-10-01");
  assert.equal(app.el["send"].textContent, "送出");
});

test("不是占位階段時不顯示標示；文件庫是空的顯示說明", async () => {
  const app = await boot({ meta: { ...META, stages_placeholder: false, library_updated: null } });
  assert.equal(app.el["stage-placeholder"].hidden, true);
  assert.equal(app.el["library-updated"].textContent, "文件庫最後更新日期：（目前沒有文件）");
});

test("空白不能送出；500 字可以；501 字不行並顯示提示", async () => {
  const app = await boot({});
  assert.equal(app.el["send"].disabled, true);
  typeText(app, "   \n\t ");
  assert.equal(app.el["send"].disabled, true);
  typeText(app, "問".repeat(500));
  assert.equal(app.el["send"].disabled, false);
  assert.equal(app.el["length-message"].hidden, true);
  typeText(app, "問".repeat(501));
  assert.equal(app.el["send"].disabled, true);
  assert.equal(app.el["length-message"].hidden, false);
  assert.equal(app.el["length-message"].textContent, "問題太長，請縮短");
  typeText(app, "問");
  assert.equal(app.el["send"].disabled, false);
  assert.equal(app.el["length-message"].hidden, true);
});

test("字數以 Unicode 字元計算（表情符號算一個）、頭尾空白不算", async () => {
  const app = await boot({});
  typeText(app, "😀".repeat(500));
  assert.equal(app.el["send"].disabled, false);
  typeText(app, "😀".repeat(501));
  assert.equal(app.el["send"].disabled, true);
  typeText(app, "  " + "問".repeat(500) + "  ");
  assert.equal(app.el["send"].disabled, false);
});

test("太長或空白時，直接觸發送出也不會呼叫伺服器", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "問".repeat(501)); submit(app); await settle();
  typeText(app, "   "); submit(app); await settle();
  assert.equal(askCalls(app).length, 0);
});

test("送出後：按鈕停用、顯示「正在查文件…」；回來後恢復並清空輸入框", async () => {
  const pending = deferred();
  const app = await boot({ askHandler: () => pending.promise });
  typeText(app, "口試要準備什麼？");
  assert.equal(app.el["waiting"].hidden, true);
  submit(app); await settle();
  assert.equal(app.el["waiting"].hidden, false);
  assert.equal(app.el["waiting-text"].textContent, "正在查文件…");
  assert.equal(app.el["send"].disabled, true);
  assert.equal(app.el["question"].disabled, true);
  pending.resolve(jsonResponse(ANSWER)); await settle();
  assert.equal(app.el["waiting"].hidden, true);
  assert.equal(app.el["question"].disabled, false);
  assert.equal(app.el["question"].value, "");
  assert.equal(app.el["send"].disabled, true); // 輸入框已清空
  typeText(app, "下一題");
  assert.equal(app.el["send"].disabled, false);
});

test("處理中再次送出會被忽略（只呼叫一次）", async () => {
  const pending = deferred();
  const app = await boot({ askHandler: () => pending.promise });
  typeText(app, "第一題");
  submit(app); await settle();
  app.el["question"].value = "偷偷再送一次"; submit(app); await settle();
  assert.equal(askCalls(app).length, 1);
  pending.resolve(jsonResponse(ANSWER)); await settle();
});

test("送出的內容：問題、階段（有階段可選時一定要選；改前沒選是 null）", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "  問題一  "); submit(app); await settle();
  let body = JSON.parse(askCalls(app).at(-1).opts.body);
  assert.deepEqual(body, { question: "問題一", stage: "口試前" }); // 改前：stage: null
  assert.equal(askCalls(app).at(-1).opts.method, "POST");
  assert.equal(askCalls(app).at(-1).opts.headers["Content-Type"], "application/json");
  app.el["stage"].value = "離校"; // 改前：選「口試前」；改成另一個階段，才看得出送出的是目前選的那個
  typeText(app, "問題二"); submit(app); await settle();
  body = JSON.parse(askCalls(app).at(-1).opts.body);
  assert.deepEqual(body, { question: "問題二", stage: "離校" });
});

test("沒選階段：送出鈕停用；打了字才顯示「請先選擇階段」；選了階段就恢復", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  assert.equal(app.el["stage-required"].textContent, "請先選擇階段");
  assert.equal(app.el["stage-required"].hidden, true);        // 還沒打字：不吵人
  typeText(app, "問題", { stage: null });
  assert.equal(app.el["send"].disabled, true);
  assert.equal(app.el["stage-required"].hidden, false);
  submit(app); await settle();
  assert.equal(askCalls(app).length, 0);                      // 沒有送出請求，也沒有問答出現
  assert.equal(app.el["history"].children.length, 0);
  app.el["stage"].value = "口試前"; app.el["stage"].dispatch("change");
  assert.equal(app.el["send"].disabled, false);
  assert.equal(app.el["stage-required"].hidden, true);
});

test("伺服器回 400 stage_required（例如畫面是舊的）：顯示「請先選擇階段」，不當成一般錯誤、不留空的問答、問題保留", async () => {
  const app = await boot({ askHandler: async () => ({ ok: false, status: 400, json: async () => ({ error: "stage_required" }) }) });
  typeText(app, "問題"); submit(app); await settle();
  assert.equal(askCalls(app).length, 1);
  assert.equal(app.el["stage-required"].hidden, false);
  assert.equal(app.el["history"].children.length, 0);
  assert.equal(app.el["question"].value, "問題");
  assert.ok(!allText(app.el["history"]).includes("現在無法回答"));
});

test("沒有任何階段可選（meta.stages 是空的）：不要求階段，送出的 stage 是 null", async () => {
  const app = await boot({ meta: { ...META, stages: [] }, askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "問題", { stage: null });
  assert.equal(app.el["send"].disabled, false);
  assert.equal(app.el["stage-required"].hidden, true);
  submit(app); await settle();
  assert.deepEqual(JSON.parse(askCalls(app).at(-1).opts.body), { question: "問題", stage: null });
});

test("答案卡：欄位、「文件未載明」、出處編號與原文片段都畫出來；舊問答保留在畫面上", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "第一題"); submit(app); await settle();
  typeText(app, "第二題"); submit(app); await settle();
  assert.equal(app.el["history"].children.length, 2);
  const text = allText(app.el["history"]);
  for (const s of ["問：第一題", "問：第二題", "請備妥文件。", "下一步", "相關表單", "期限與窗口", "出處",
    "備妥口試申請表", "文件未載明", "期限：", "窗口：", "[1]", "適用：114 學年度第 1 學期",
    "口試辦理流程（2025-09-01）", "口試申請應於口試日前 14\n日內"]) {
    assert.ok(text.includes(s), "缺少：" + s);
  }
  const missing = walk(app.el["history"]).filter((n) => n.className === "missing");
  assert.ok(missing.length >= 2);
});

test("提醒只在答案卡有 notice 時顯示", async () => {
  const withNotice = { ...ANSWER, notice: "你還沒選目前階段，以下回答是依整個流程的文件整理的" };
  const app = await boot({ askHandler: async () => jsonResponse(withNotice) });
  typeText(app, "一題"); submit(app); await settle();
  assert.ok(allText(app.el["history"]).includes("你還沒選目前階段"));
  const app2 = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app2, "一題"); submit(app2); await settle();
  assert.ok(!allText(app2.el["history"]).includes("你還沒選目前階段"));
});

test("查不到卡、範圍外卡、無法回答訊息各自顯示伺服器給的文字", async () => {
  for (const [kind, message, cls] of [
    ["no_info", "文件中沒有這項資訊，請洽系辦。", "card warn"],
    ["out_of_scope", "這類問題不在服務範圍內，請洽系辦。", "card warn"],
    ["unavailable", "現在無法回答，請稍後再試，或直接洽系辦。", "card unavailable"],
  ]) {
    const app = await boot({ askHandler: async () => jsonResponse({ kind, message }) });
    typeText(app, "一題"); submit(app); await settle();
    const card = walk(app.el["history"]).find((n) => n.className === cls);
    assert.ok(card, kind);
    assert.equal(card.textContent, message);
    assert.ok(!allText(app.el["history"]).includes("下一步")); // 不顯示四個欄位
  }
});

test("連線失敗或伺服器回錯誤：顯示「無法回答」訊息，沒有技術細節", async () => {
  const failing = await boot({ askHandler: async () => { throw new Error("TypeError: Failed to fetch C:\\secret"); } });
  typeText(failing, "一題"); submit(failing); await settle();
  assert.ok(allText(failing.el["history"]).includes(META.unavailable_text));
  assert.ok(!allText(failing.el["history"]).includes("Failed to fetch"));
  assert.equal(failing.el["waiting"].hidden, true); // 失敗後也要恢復
  assert.equal(failing.el["question"].disabled, false);

  for (const status of [400, 403, 500]) {
    const app = await boot({ askHandler: async () => jsonResponse({ error: "forbidden" }, false) });
    typeText(app, "一題"); submit(app); await settle();
    assert.ok(allText(app.el["history"]).includes(META.unavailable_text), String(status));
    assert.ok(!allText(app.el["history"]).includes("forbidden"));
  }
});

test("HTML 字串只會變成文字：不產生 script／img 元素，也不碰 innerHTML", async () => {
  const evil = '<script>alert("evil")</script><img src=x onerror=alert(1)>';
  const card = {
    kind: "answer", notice: evil, answer: evil,
    sections: [
      { title: evil, items: [{ label: evil, text: evil, refs: [1], missing: false }] },
    ],
    sources_title: evil,
    sources: [{ n: 1, label: evil, quote: evil }],
  };
  const app = await boot({ askHandler: async () => jsonResponse(card) });
  app.el["stage"].value = evil; // 即使被竄改的階段值也只會被當文字顯示
  typeText(app, evil); submit(app); await settle();
  const nodes = walk(app.el["history"]);
  assert.ok(nodes.length > 10);
  for (const n of nodes) {
    assert.ok(!["script", "img", "iframe", "a", "style", "object"].includes(n.tagName), "不該有 " + n.tagName);
  }
  // 惡意字串確實出現在畫面上（當成文字）：問題、階段、提醒、回答、標題、項目、出處標題、出處標籤、片段
  const occurrences = allText(app.el["history"]).split(evil).length - 1;
  assert.ok(occurrences >= 8, "只出現 " + occurrences + " 次");
});

test("app.js 只透過 safe.js 建立元素：全部都在白名單內", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "一題"); submit(app); await settle();
  const allowed = new Set(["div", "span", "p", "ul", "li", "h2", "h3", "button", "strong", "blockquote",
    "section", "label", "small", "option", "ol"]);
  for (const n of walk(app.el["history"])) {
    if (n.nodeType === 3 || String(n.tagName).startsWith("el:")) continue;
    assert.ok(allowed.has(n.tagName), n.tagName);
  }
});

test("新的問答出現後，捲到「那一則」的開頭（block: start），不是捲到最底", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "第一題"); submit(app); await settle();
  typeText(app, "第二題"); submit(app); await settle();
  const [first, second] = app.el["history"].children;
  // 每一則在加入問題時、卡片加進去後各對齊一次自己的開頭
  assert.equal(first.scrolls.length, 2);
  assert.equal(second.scrolls.length, 2);
  for (const opts of [...first.scrolls, ...second.scrolls]) {
    assert.equal(opts.block, "start");
  }
  // 不會去捲整個紀錄區（history）或其他元素
  assert.equal(app.el["history"].scrolls, undefined);
  assert.equal(app.el["log"].scrolls, undefined);
});

test("卡片是在加進問答之後才再對齊一次（長答案的開頭不會被擠出畫面）", async () => {
  const pending = deferred();
  const app = await boot({ askHandler: () => pending.promise });
  typeText(app, "一題"); submit(app); await settle();
  const entry = app.el["history"].children[0];
  assert.equal(entry.scrolls.length, 1); // 問題加進去時先對齊
  pending.resolve(jsonResponse(ANSWER)); await settle();
  assert.equal(entry.scrolls.length, 2); // 卡片加進去後再對齊
  assert.ok(entry.children.length >= 2); // 問題 + 卡片
});

test("回到輸入框時不讓瀏覽器自己亂捲（preventScroll）", async () => {
  const app = await boot({ askHandler: async () => jsonResponse(ANSWER) });
  typeText(app, "一題"); submit(app); await settle();
  assert.equal(app.el["question"].focusOpts?.preventScroll, true);
});

test("輸入框的 placeholder 來自伺服器，輸入區的元素都還在", async () => {
  const app = await boot({});
  assert.equal(app.el["question"].placeholder, "你的問題");
  for (const id of ["stage", "question", "send", "hint"]) assert.ok(app.el[id], id);
});

// ---- 聯絡方式 ----
const CONTACT = {
  title: "系所聯絡方式", hint: "（請依你的班別或所屬單位選擇）",
  lines: ["電話 03-111-0001：甲班、乙班（Class B）", "電子郵件 a@example.test：甲單位", "地點：測試樓 101 室"],
  checked: "聯絡資訊取自系所官網，查閱日期 2026-01-02",
};

test("三種訊息卡：有聯絡資料就列出每一行與查閱日期，全是純文字", async () => {
  for (const [kind, message, cls] of [
    ["no_info", "文件中沒有這項資訊，請洽系辦。", "card warn"],
    ["out_of_scope", "這類問題不在服務範圍內，請洽系辦。", "card warn"],
    ["unavailable", "現在無法回答，請稍後再試，或直接洽系辦。", "card unavailable"],
  ]) {
    const app = await boot({ askHandler: async () => jsonResponse({ kind, message, contact: CONTACT }) });
    typeText(app, "一題"); submit(app); await settle();
    const card = walk(app.el["history"]).find((n) => n.className === cls);
    assert.ok(card, kind);
    const text = card.textContent;
    assert.ok(text.includes(message));
    assert.ok(text.includes("系所聯絡方式") && text.includes("（請依你的班別或所屬單位選擇）"));
    for (const line of CONTACT.lines) assert.ok(text.includes(line), line);
    assert.ok(text.includes(CONTACT.checked));
    for (const n of walk(card)) assert.notEqual(n.tagName, "a"); // 不做連結
  }
});

test("沒有聯絡資料：訊息卡跟原本一樣，只有那一句", async () => {
  const app = await boot({ askHandler: async () => jsonResponse({ kind: "no_info", message: "文件中沒有這項資訊，請洽系辦。" }) });
  typeText(app, "一題"); submit(app); await settle();
  const card = walk(app.el["history"]).find((n) => n.className === "card warn");
  assert.equal(card.textContent, "文件中沒有這項資訊，請洽系辦。");
});

test("含 HTML 的聯絡字串只會變成文字", async () => {
  const evil = '<script>alert("evil")</script><img src=x onerror=alert(1)>';
  const contact = { title: evil, hint: evil, lines: [evil], checked: evil };
  const app = await boot({ askHandler: async () => jsonResponse({ kind: "no_info", message: "請洽系辦", contact }) });
  typeText(app, "一題"); submit(app); await settle();
  for (const n of walk(app.el["history"])) {
    assert.ok(!["script", "img", "iframe", "a", "style", "object"].includes(n.tagName), n.tagName);
  }
  assert.ok(allText(app.el["history"]).split(evil).length - 1 >= 4);
});

test("連不上伺服器：「無法回答」卡用載入時 /api/meta 拿到的聯絡資料", async () => {
  const app = await boot({ meta: { ...META, contact: CONTACT },
    askHandler: async () => { throw new Error("Failed to fetch"); } });
  typeText(app, "一題"); submit(app); await settle();
  const text = allText(app.el["history"]);
  assert.ok(text.includes(META.unavailable_text));
  for (const line of CONTACT.lines) assert.ok(text.includes(line), line);
  assert.ok(!text.includes("Failed to fetch"));

  const app2 = await boot({ meta: { ...META, contact: CONTACT },
    askHandler: async () => jsonResponse({ error: "forbidden" }, false) });
  typeText(app2, "一題"); submit(app2); await settle();
  assert.ok(allText(app2.el["history"]).includes(CONTACT.lines[0]));
});

test("連不上伺服器且 meta 沒有聯絡資料：只顯示「無法回答」那句", async () => {
  const app = await boot({ meta: { ...META, contact: null }, askHandler: async () => { throw new Error("x"); } });
  typeText(app, "一題"); submit(app); await settle();
  const card = walk(app.el["history"]).find((n) => n.className === "card unavailable");
  assert.equal(card.textContent, META.unavailable_text);
});

// ---- 個資提示（Worker 版新增；本機版的 /api/meta 沒有這個欄位，就必須完全不顯示） ----
const PRIVACY = "請勿輸入姓名、學號、電話等個人資料。問題會送到 Google Gemini 處理，可能被用於改進產品或由人工審閱。";

// 和 boot 相同，只是照 index.html 的寫法，讓 privacy-hint 一開始就是 hidden
async function bootPrivacy(text) {
  const doc = makeDocument();
  doc.byId["privacy-hint"].hidden = true;
  globalThis.document = doc;
  globalThis.fetch = async (url) => {
    if (url === "/api/meta") return jsonResponse({ ...META, text });
    throw new Error("不該呼叫的網址 " + url);
  };
  await import(loadApp());
  await settle();
  return doc.byId;
}

test("個資提示：伺服器有提供就顯示，而且只當文字", async () => {
  const el = await bootPrivacy({ ...META.text, privacy_hint: PRIVACY });
  assert.equal(el["privacy-hint"].hidden, false);
  assert.equal(el["privacy-hint"].textContent, PRIVACY);
});

test("個資提示：沒有這個欄位（本機版）時完全不顯示", async () => {
  const el = await bootPrivacy({ ...META.text });
  assert.equal(el["privacy-hint"].hidden, true);
  assert.equal(el["privacy-hint"].textContent, "");
  assert.equal(el["hint"].textContent, "每次提問是獨立的，請把完整情況寫在問題裡"); // 原本的提示照舊
});

test("個資提示：空字串或不是字串時也不顯示", async () => {
  for (const bad of ["", null, 123, { a: 1 }, ["x"]]) {
    const el = await bootPrivacy({ ...META.text, privacy_hint: bad });
    assert.equal(el["privacy-hint"].hidden, true, JSON.stringify(bad));
    assert.equal(el["privacy-hint"].textContent, "", JSON.stringify(bad));
  }
});

test("個資提示：含 HTML 的字串只會變成文字", async () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  const el = await bootPrivacy({ ...META.text, privacy_hint: evil });
  assert.equal(el["privacy-hint"].textContent, evil);
  assert.equal(el["privacy-hint"].children.length, 0); // 沒有產生任何子元素
});


// ---- 等待太久（Worker 版新增；本機版的 /api/meta 沒有 waiting_long，行為必須完全不變） ----
const LONG = "回應比平常久，還在處理中，請再等一下。";
const META_WORKER = { ...META, text: { ...META.text, waiting_long: LONG } };

// 假計時器：只攔截 1 秒以上的計時器（測試自己用的 tick／settle 是 0 毫秒，照常運作），不真的等
function installFakeTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers = new Map();
  let nextId = 1;
  const state = { created: 0, cleared: 0 };
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (ms < 1000) return realSet(fn, ms, ...args);
    const id = nextId++;
    state.created++;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (timers.delete(id)) state.cleared++;
    else realClear(id);
  };
  return {
    timers,
    state,
    delays: () => [...timers.values()].map((t) => t.ms).sort((a, b) => a - b),
    // 讓「已經過了 ms 毫秒」：觸發所有延遲不超過 ms 而且還在的計時器
    fire(ms) {
      for (const [id, t] of [...timers].sort(([, x], [, y]) => x.ms - y.ms)) {
        if (t.ms <= ms) { timers.delete(id); t.fn(); }
      }
    },
    restore() { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; },
  };
}

async function withTimers(fn) {
  const fake = installFakeTimers();
  try { return await fn(fake); } finally { fake.restore(); }
}

const entries = (app) => app.el["history"].children;
const cardsIn = (entry) => walk(entry).filter((n) => typeof n.className === "string" && n.className.startsWith("card"));

test("等待太久：15 秒前沒有第二段提示；15 秒時出現；回應回來後消失，計時器都清掉", async () => {
  await withTimers(async (t) => {
    const pending = deferred();
    const app = await boot({ meta: META_WORKER, askHandler: () => pending.promise });
    assert.equal(app.el["waiting-long"].textContent, LONG); // 文字由伺服器提供
    assert.equal(app.el["waiting-long"].hidden, true);
    typeText(app, "口試要準備什麼？"); submit(app); await settle();
    assert.equal(app.el["waiting"].hidden, false);
    assert.deepEqual(t.delays(), [15000, 90000]);
    t.fire(14999); await settle();
    assert.equal(app.el["waiting-long"].hidden, true);
    t.fire(15000); await settle();
    assert.equal(app.el["waiting-long"].hidden, false);
    assert.equal(app.el["waiting-text"].textContent, "正在查文件…"); // 原本的那句還在
    assert.equal(app.el["waiting"].hidden, false);
    assert.deepEqual(t.delays(), [90000]); // 放棄用的計時器還在
    pending.resolve(jsonResponse(ANSWER)); await settle();
    assert.equal(app.el["waiting"].hidden, true);
    assert.equal(app.el["waiting-long"].hidden, true);
    assert.equal(t.timers.size, 0);
    assert.equal(cardsIn(entries(app)[0]).length, 1);
  });
});

test("等待太久：15 秒內就回來，第二段提示從頭到尾沒出現，計時器都清掉", async () => {
  await withTimers(async (t) => {
    const pending = deferred();
    const app = await boot({ meta: META_WORKER, askHandler: () => pending.promise });
    typeText(app, "問題"); submit(app); await settle();
    pending.resolve(jsonResponse(ANSWER)); await settle();
    assert.equal(app.el["waiting-long"].hidden, true);
    assert.equal(t.timers.size, 0);
    assert.equal(t.state.created, 2);
    assert.equal(t.state.cleared, 2);
  });
});

test("等待太久：下一次提問一開始，第二段提示是收起來的", async () => {
  await withTimers(async (t) => {
    const first = deferred(); const second = deferred();
    const queue = [first, second];
    const app = await boot({ meta: META_WORKER, askHandler: () => queue.shift().promise });
    typeText(app, "第一題"); submit(app); await settle();
    t.fire(15000); await settle();
    assert.equal(app.el["waiting-long"].hidden, false);
    first.resolve(jsonResponse(ANSWER)); await settle();
    typeText(app, "第二題"); submit(app); await settle();
    assert.equal(app.el["waiting"].hidden, false);
    assert.equal(app.el["waiting-long"].hidden, true);
    second.resolve(jsonResponse(ANSWER)); await settle();
  });
});

test("90 秒放棄：顯示原本的「無法回答」卡（沒有新文案、有聯絡方式），中止請求，輸入框與送出鈕恢復，計時器都清掉", async () => {
  await withTimers(async (t) => {
    const pending = deferred();
    const meta = { ...META_WORKER, contact: { title: "系所聯絡方式", hint: "（請依你的班別選擇）", lines: ["電話：03-111-0001"], checked: "查閱日期 2026-01-02" } };
    const app = await boot({ meta, askHandler: () => pending.promise });
    typeText(app, "口試要準備什麼？"); submit(app); await settle();
    const signal = askCalls(app)[0].opts.signal;
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    t.fire(89999); await settle();
    assert.equal(app.el["waiting"].hidden, false); // 還沒到 90 秒
    assert.equal(signal.aborted, false);
    t.fire(90000); await settle();
    assert.equal(signal.aborted, true);
    assert.equal(app.el["waiting"].hidden, true);
    assert.equal(app.el["waiting-long"].hidden, true);
    assert.equal(app.el["question"].disabled, false);
    assert.equal(app.el["question"].value, "");
    const cards = cardsIn(entries(app)[0]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].className, "card unavailable");
    assert.ok(allText(cards[0]).includes(META.unavailable_text));
    assert.ok(allText(cards[0]).includes("電話：03-111-0001"));
    assert.equal(t.timers.size, 0);
    assert.equal(askCalls(app).length, 1); // 放棄不會再送一次
    typeText(app, "下一題");
    assert.equal(app.el["send"].disabled, false);
  });
});

test("90 秒放棄之後可以再提問，兩則問答各有各的卡片", async () => {
  await withTimers(async (t) => {
    const first = deferred();
    let n = 0;
    const app = await boot({ meta: META_WORKER, askHandler: () => (n++ === 0 ? first.promise : Promise.resolve(jsonResponse(ANSWER))) });
    typeText(app, "第一題"); submit(app); await settle();
    t.fire(90000); await settle();
    typeText(app, "第二題"); submit(app); await settle();
    assert.equal(askCalls(app).length, 2);
    assert.equal(entries(app).length, 2);
    assert.equal(cardsIn(entries(app)[0])[0].className, "card unavailable");
    assert.equal(cardsIn(entries(app)[1])[0].className, "card answer");
    assert.equal(app.el["waiting"].hidden, true);
    assert.equal(t.timers.size, 0);
  });
});

test("放棄之後舊請求才回來：完全忽略，不蓋掉舊的卡、不影響新的提問", async () => {
  await withTimers(async (t) => {
    const old = deferred(); const fresh = deferred();
    let n = 0;
    const app = await boot({ meta: META_WORKER, askHandler: () => (n++ === 0 ? old.promise : fresh.promise) });
    typeText(app, "第一題"); submit(app); await settle();
    t.fire(90000); await settle(); // 放棄第一題
    typeText(app, "第二題"); submit(app); await settle();
    assert.equal(app.el["waiting"].hidden, false); // 第二題還在等
    assert.equal(app.el["question"].disabled, true);

    old.resolve(jsonResponse({ ...ANSWER, answer: "舊請求的答案-OLD-MARKER" })); await settle(); // 舊請求稍後才回來
    assert.equal(allText(app.el["history"]).includes("OLD-MARKER"), false);
    assert.equal(cardsIn(entries(app)[0]).length, 1);
    assert.equal(cardsIn(entries(app)[0])[0].className, "card unavailable");
    assert.equal(cardsIn(entries(app)[1]).length, 0); // 第二題還沒有卡片
    assert.equal(app.el["waiting"].hidden, false); // 第二題的等待狀態沒有被舊請求結束掉
    assert.equal(app.el["question"].disabled, true);
    assert.equal(app.el["send"].disabled, true);

    fresh.resolve(jsonResponse({ ...ANSWER, answer: "新請求的答案-NEW-MARKER" })); await settle();
    assert.ok(allText(entries(app)[1]).includes("NEW-MARKER"));
    assert.equal(allText(entries(app)[0]).includes("NEW-MARKER"), false);
    assert.equal(app.el["waiting"].hidden, true);
    assert.equal(t.timers.size, 0);
  });
});

test("放棄之後舊請求才失敗（被中止的連線丟出錯誤）：也被忽略，沒有未處理的錯誤", async () => {
  await withTimers(async (t) => {
    const old = deferred();
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const app = await boot({ meta: META_WORKER, askHandler: () => old.promise });
      typeText(app, "第一題"); submit(app); await settle();
      t.fire(90000); await settle();
      old.reject(new DOMException("The operation was aborted.", "AbortError")); await settle();
      assert.equal(cardsIn(entries(app)[0]).length, 1);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

test("等待期間不管過了多久，再按送出都只呼叫一次；放棄後也不會自己再送", async () => {
  await withTimers(async (t) => {
    const pending = deferred();
    const app = await boot({ meta: META_WORKER, askHandler: () => pending.promise });
    typeText(app, "第一題"); submit(app); await settle();
    t.fire(15000); await settle();
    app.el["question"].value = "偷偷再送"; submit(app); await settle();
    assert.equal(askCalls(app).length, 1);
    t.fire(90000); await settle();
    assert.equal(askCalls(app).length, 1);
  });
});

test("伺服器回錯誤或連不上：照樣顯示「無法回答」，計時器清掉", async () => {
  await withTimers(async (t) => {
    const app = await boot({ meta: META_WORKER, askHandler: async () => jsonResponse({}, false) });
    typeText(app, "問題"); submit(app); await settle();
    assert.equal(cardsIn(entries(app)[0])[0].className, "card unavailable");
    assert.equal(t.timers.size, 0);
    const down = await boot({ meta: META_WORKER, askHandler: async () => { throw new Error("連不上"); } });
    typeText(down, "問題"); submit(down); await settle();
    assert.equal(cardsIn(entries(down)[0])[0].className, "card unavailable");
    assert.equal(t.timers.size, 0);
  });
});

test("第二段提示的文字只當文字：含 HTML 也不產生元素", async () => {
  await withTimers(async () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>';
    const app = await boot({ meta: { ...META, text: { ...META.text, waiting_long: evil } }, askHandler: () => new Promise(() => {}) });
    assert.equal(app.el["waiting-long"].textContent, evil);
    assert.equal(app.el["waiting-long"].children.length, 0);
  });
});

// 本機版（/api/meta 沒有 waiting_long）：行為必須和原本完全一樣
test("本機版：沒有 waiting_long 時，不建立任何計時器、不傳 signal、不顯示第二段提示，過再久也不放棄", async () => {
  await withTimers(async (t) => {
    const pending = deferred();
    const app = await boot({ askHandler: () => pending.promise }); // META 沒有 waiting_long
    assert.equal(app.el["waiting-long"].hidden, true);
    assert.equal(app.el["waiting-long"].textContent, "");
    typeText(app, "口試要準備什麼？"); submit(app); await settle();
    assert.equal(t.state.created, 0); // 一個計時器都沒建
    assert.deepEqual(Object.keys(askCalls(app)[0].opts).sort(), ["body", "headers", "method"]); // 和原本一樣，沒有 signal
    t.fire(1000000); await settle();
    assert.equal(app.el["waiting"].hidden, false); // 沒有放棄
    assert.equal(app.el["waiting-long"].hidden, true);
    assert.equal(app.el["question"].disabled, true);
    pending.resolve(jsonResponse(ANSWER)); await settle();
    assert.equal(cardsIn(entries(app)[0])[0].className, "card answer");
    assert.equal(app.el["waiting"].hidden, true);
    assert.equal(t.state.created, 0);
  });
});

test("本機版：waiting_long 是空字串、null、數字、物件或陣列時，一律當作沒有（不啟用）", async () => {
  for (const bad of ["", null, 0, 123, { a: 1 }, ["x"], false, true]) {
    await withTimers(async (t) => {
      const app = await boot({ meta: { ...META, text: { ...META.text, waiting_long: bad } }, askHandler: async () => jsonResponse(ANSWER) });
      assert.equal(app.el["waiting-long"].hidden, true, JSON.stringify(bad));
      assert.equal(app.el["waiting-long"].textContent, "", JSON.stringify(bad));
      typeText(app, "問題"); submit(app); await settle();
      assert.equal(t.state.created, 0, JSON.stringify(bad));
      assert.equal("signal" in askCalls(app)[0].opts, false, JSON.stringify(bad));
    });
  }
});

test("Worker 版：送出的內容（問題、階段）和本機版完全一樣，只多了 signal", async () => {
  await withTimers(async () => {
    const app = await boot({ meta: META_WORKER, askHandler: async () => jsonResponse(ANSWER) });
    typeText(app, "  問題一  "); submit(app); await settle();
    const call = askCalls(app)[0];
    assert.deepEqual(JSON.parse(call.opts.body), { question: "問題一", stage: "口試前" }); // 改前：stage: null
    assert.equal(call.opts.method, "POST");
    assert.deepEqual(call.opts.headers, { "Content-Type": "application/json" });
    assert.deepEqual(Object.keys(call.opts).sort(), ["body", "headers", "method", "signal"]);
  });
});
