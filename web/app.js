// 問答畫面。伺服器已經把所有要顯示的文字組好，這裡只負責用 safe.js 畫出來。
import { appendText, makeEl, setText } from "/safe.js";

const $ = (id) => document.getElementById(id);

const stageSelect = $("stage");
const questionBox = $("question");
const sendButton = $("send");
const lengthMessage = $("length-message");
const stageRequired = $("stage-required");
const waiting = $("waiting");
const history = $("history");
const waitingLong = $("waiting-long");

let meta = null;
let busy = false;

// 等待太久的處理（Worker 版）：只有伺服器提供 waiting_long 這個文字時才啟用；本機版沒有，這些完全不會動。
// 超過 15 秒顯示第二段提示；超過 90 秒放棄，顯示原本的「無法回答」卡，輸入框與送出鈕恢復。
const WAIT_LONG_MS = 15 * 1000;
const GIVE_UP_MS = 90 * 1000;
let waitingLongText = "";

// 防護 5 開始：畫面只用 safe.js 寫入（textContent），不解析 HTML
function renderItem(item) {
  const li = makeEl("li", "", item.missing ? "missing" : "");
  if (item.label) {
    li.appendChild(makeEl("strong", item.label + "："));
  }
  appendText(li, item.text);
  for (const n of item.refs) {
    li.appendChild(makeEl("small", " [" + n + "]", "ref"));
  }
  return li;
}

function renderAnswerCard(card) {
  const box = makeEl("div", "", "card answer");
  if (card.notice) {
    box.appendChild(makeEl("p", card.notice, "notice"));
  }
  box.appendChild(makeEl("p", card.answer, "answer-text"));
  for (const section of card.sections) {
    const sec = makeEl("section", "", "field");
    sec.appendChild(makeEl("h3", section.title));
    const list = makeEl("ul");
    for (const item of section.items) {
      list.appendChild(renderItem(item));
    }
    sec.appendChild(list);
    box.appendChild(sec);
  }
  const src = makeEl("section", "", "field sources");
  src.appendChild(makeEl("h3", card.sources_title));
  const list = makeEl("ol");
  for (const s of card.sources) {
    const li = makeEl("li");
    li.appendChild(makeEl("strong", "[" + s.n + "] " + s.label));
    li.appendChild(makeEl("blockquote", s.quote));
    list.appendChild(li);
  }
  src.appendChild(list);
  box.appendChild(src);
  return box;
}

function renderContact(contact) {
  const sec = makeEl("section", "", "contact");
  const heading = makeEl("h3", contact.title);
  heading.appendChild(makeEl("small", contact.hint, "contact-hint"));
  sec.appendChild(heading);
  const list = makeEl("ul");
  for (const line of contact.lines) {
    list.appendChild(makeEl("li", line));
  }
  sec.appendChild(list);
  sec.appendChild(makeEl("small", contact.checked, "contact-checked"));
  return sec;
}

function renderMessageCard(card) {
  const cls = card.kind === "unavailable" ? "card unavailable" : "card warn";
  if (!card.contact) {
    return makeEl("div", card.message, cls); // 沒有聯絡資料：只顯示「請洽系辦」那句
  }
  const box = makeEl("div", "", cls);
  box.appendChild(makeEl("p", card.message, "message"));
  box.appendChild(renderContact(card.contact));
  return box;
}

function renderCard(card) {
  return card.kind === "answer" ? renderAnswerCard(card) : renderMessageCard(card);
}
// 個資確認卡（Worker 版）：文字與兩個按鈕的標籤都來自伺服器的卡片。onEdit／onConfirm 由呼叫端提供。
function renderConfirmCard(card, onEdit, onConfirm) {
  const box = makeEl("div", "", "card warn confirm");
  box.appendChild(makeEl("p", card.message, "message"));
  const actions = makeEl("div", "", "actions");
  const editButton = makeEl("button", card.edit_label, "secondary");
  const confirmButton = makeEl("button", card.confirm_label, "secondary");
  let used = false;
  const settle = (action) => {
    if (used) {
      return;
    }
    used = true;
    editButton.disabled = true;
    confirmButton.disabled = true;
    action();
  };
  editButton.addEventListener("click", () => settle(onEdit));
  confirmButton.addEventListener("click", () => settle(onConfirm));
  actions.appendChild(editButton);
  actions.appendChild(confirmButton);
  box.appendChild(actions);
  return box;
}

function addHistoryEntry(question, stage) {
  const entry = makeEl("div", "", "entry");
  const q = makeEl("div", "", "question");
  q.appendChild(makeEl("strong", meta.text.question_prefix));
  appendText(q, question);
  if (stage) {
    q.appendChild(makeEl("small", "（" + stage + "）", "stage-tag"));
  }
  entry.appendChild(q);
  history.appendChild(entry);
  return entry;
}
// 防護 5 結束

// 捲到這一則問答的開頭（不是捲到最底），長答案的開頭才不會被擠出畫面。
// 紀錄區自己捲動，輸入區（階段選單、輸入框）固定在畫面下方，不會被推走。
function scrollToEntry(entry) {
  const reduce = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  entry.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
}

function charCount(text) {
  return [...text.trim()].length; // 以 Unicode 字元計算，與後端一致
}

function updateForm() {
  const n = charCount(questionBox.value);
  const tooLong = n > meta.max_question_chars;
  lengthMessage.hidden = !tooLong;
  // 有階段可選時一定要先選（沒有任何階段可選時不要求）。已經打了字卻沒選階段，才顯示「請先選擇階段」
  const needStage = Array.isArray(meta.stages) && meta.stages.length > 0 && stageSelect.value === "";
  stageRequired.hidden = !(needStage && n > 0);
  sendButton.disabled = busy || n === 0 || tooLong || needStage;
}

function setBusy(value) {
  busy = value;
  waiting.hidden = !value;
  waitingLong.hidden = true; // 第二段提示只在等待中途才出現；每次開始或結束都先收起來
  questionBox.disabled = value;
  updateForm();
}

// 連不上伺服器時，聯絡方式用頁面載入時 /api/meta 已經拿到的那份（沒有就只顯示訊息）
function unavailableCard() {
  return { kind: "unavailable", message: meta.unavailable_text, contact: meta.contact || null };
}

// 連不上、伺服器回錯誤、內容不是 JSON，都當作沒有結果（null），呼叫端統一顯示「無法回答」
async function askServer(request) {
  try {
    const res = await fetch("/api/ask", request);
    if (res.ok) {
      return await res.json();
    }
    // 伺服器也會擋「沒選階段」（例如畫面是舊的）：回傳記號，讓呼叫端顯示「請先選擇階段」，不當成一般錯誤
    if (res.status === 400) {
      const body = await res.json();
      if (body && body.error === "stage_required") {
        return { kind: "stage_required" };
      }
    }
    return null;
  } catch (err) {
    return null;
  }
}

// 計時器：第二段提示與放棄。stop() 一定要呼叫（不論成功、失敗或放棄），才不會留下計時器。
function startWatchdog() {
  const controller = new AbortController();
  const longTimer = setTimeout(() => {
    waitingLong.hidden = false;
  }, WAIT_LONG_MS);
  let giveUpTimer;
  const gaveUp = new Promise((resolve) => {
    giveUpTimer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, GIVE_UP_MS);
  });
  return {
    signal: controller.signal,
    gaveUp,
    stop() {
      clearTimeout(longTimer);
      clearTimeout(giveUpTimer);
    },
  };
}

async function submit(event) {
  event.preventDefault();
  if (busy) {
    return;
  }
  const question = questionBox.value.trim();
  if (charCount(question) === 0 || charCount(question) > meta.max_question_chars) {
    return;
  }
  const stage = stageSelect.value || null;
  if (stage === null && meta.stages.length > 0) {
    updateForm();
    stageRequired.hidden = false;
    return;
  }
  const entry = addHistoryEntry(question, stage);
  await sendQuestion(entry, question, stage, false);
}

// 送出一次請求並把結果畫在這一則紀錄裡。confirmPersonalData 為 true 時，請求多帶確認欄位
// （使用者在確認卡按了確認按鈕）。原問題只存在這個函式的參數與下面的閉包裡（頁面記憶體），
// 不寫入任何儲存空間；按鈕按過一次就失效。
async function sendQuestion(entry, question, stage, confirmPersonalData) {
  scrollToEntry(entry);
  setBusy(true);
  const watchdog = waitingLongText !== "" ? startWatchdog() : null;
  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(confirmPersonalData ? { question, stage, confirm_personal_data: true } : { question, stage }),
  };
  if (watchdog) {
    request.signal = watchdog.signal;
  }
  const pending = askServer(request);
  // 放棄之後，舊請求就算稍後才回來，也只會讓上面這個 pending 結束，不會再碰畫面（下面只處理一次）
  const result = await (watchdog ? Promise.race([pending, watchdog.gaveUp]) : pending);
  if (watchdog) {
    watchdog.stop();
  }
  if (result && result.kind === "stage_required") {
    entry.remove();
    setBusy(false); // 先恢復按鈕，再顯示提示（updateForm 會依畫面狀態重算提示）
    stageRequired.hidden = false;
    return;
  }
  const card = result ?? unavailableCard();
  if (card.kind === "confirm_personal_data") {
    // 先收起「等待中」，再畫確認卡；使用者選擇之前不會呼叫模型
    entry.appendChild(
      renderConfirmCard(
        card,
        () => {
          questionBox.value = question;
          updateForm();
          questionBox.focus({ preventScroll: true });
        },
        () => {
          if (busy) {
            return;
          }
          sendQuestion(entry, question, stage, true);
        },
      ),
    );
    scrollToEntry(entry);
    questionBox.value = ""; // 原問題已經在這則紀錄上，也在上面的閉包裡（頁面記憶體）；輸入框先清空，按確認卡的修改按鈕才放回來
    setBusy(false);
    return;
  }
  entry.appendChild(renderCard(card));
  scrollToEntry(entry); // 卡片加進去後內容變高，再對齊一次這一則的開頭
  if (!confirmPersonalData) {
    questionBox.value = ""; // 確認後重送時，輸入框裡可能是使用者新打的字，不要清掉
  }
  setBusy(false);
  questionBox.focus({ preventScroll: true });
}

async function init() {
  const res = await fetch("/api/meta");
  meta = await res.json();

  setText($("stage-label"), meta.text.stage_label);
  setText($("question-label"), meta.text.question_label);
  questionBox.placeholder = meta.text.question_label;
  setText($("hint"), meta.text.hint);
  // 個資提示：只有伺服器有提供時才顯示（本機版沒有這個欄位，就完全不顯示）
  const privacyHint = $("privacy-hint");
  if (typeof meta.text.privacy_hint === "string" && meta.text.privacy_hint !== "") {
    setText(privacyHint, meta.text.privacy_hint);
    privacyHint.hidden = false;
  }
  setText($("disclaimer"), meta.disclaimer);
  setText($("send"), meta.text.send);
  setText($("waiting-text"), meta.text.waiting);
  // 等待太久的提示（Worker 版新增）：只有伺服器有提供才啟用；本機版沒有這個欄位，就完全不顯示、也不啟動計時器
  if (typeof meta.text.waiting_long === "string" && meta.text.waiting_long !== "") {
    waitingLongText = meta.text.waiting_long;
    setText(waitingLong, waitingLongText);
  }
  setText(lengthMessage, meta.text.too_long);
  setText(stageRequired, meta.text.stage_required || meta.text.no_stage_option);

  stageSelect.appendChild(makeOption("", meta.text.no_stage_option));
  for (const name of meta.stages) {
    stageSelect.appendChild(makeOption(name, name));
  }
  const badge = $("stage-placeholder");
  if (meta.stages_placeholder) {
    setText(badge, meta.text.placeholder_label);
    badge.hidden = false;
  }

  setText(
    $("library-updated"),
    meta.text.library_updated_label + "：" + (meta.library_updated || meta.text.library_empty_label),
  );

  questionBox.addEventListener("input", updateForm);
  stageSelect.addEventListener("change", updateForm);
  $("form").addEventListener("submit", submit);
  updateForm();
}

function makeOption(value, text) {
  const option = makeEl("option", text);
  option.value = value;
  return option;
}

init();
