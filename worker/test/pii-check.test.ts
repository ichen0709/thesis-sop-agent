// 送出前的個資檢查（src/pii-check.ts）：每一種格式的正例與反例，以及不能被誤擋的正常問題。
// 全部都是假資料：手機與信箱是測試用的假值，身分證字號由測試用公式現場算出檢查碼，卡號是公開的測試卡號。

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseQuestionTable } from "../scripts/measure-lib";
import { classifyPersonalData, containsPersonalData, luhnValid, validNationalId } from "../src/pii-check";

const ROOT = new URL("../..", import.meta.url);

// 與 pii-check.ts 相同規則的另一份寫法（測試用，只用來產生「檢查碼正確」的假身分證字號）
const LETTER_CODES: Record<string, number> = { A: 10, B: 11, C: 12, D: 13, E: 14, F: 15, G: 16, H: 17, I: 34, J: 18, K: 19, L: 20, M: 21, N: 22, O: 35, P: 23, Q: 24, R: 25, S: 26, T: 27, U: 28, V: 29, W: 32, X: 30, Y: 31, Z: 33 };
function makeId(letter: string, gender: 1 | 2, middle: string): string {
  const code = LETTER_CODES[letter]!;
  const weights = [8, 7, 6, 5, 4, 3, 2, 1];
  const digits = [gender, ...middle.split("").map(Number)];
  let sum = Math.floor(code / 10) + (code % 10) * 9;
  digits.forEach((d, i) => (sum += d * weights[i]!));
  const check = (10 - (sum % 10)) % 10;
  return `${letter}${gender}${middle}${check}`;
}
function breakCheckDigit(id: string): string {
  const last = Number(id.at(-1));
  return id.slice(0, -1) + String((last + 1) % 10);
}

const ID_A = makeId("A", 1, "2345678");
const ID_Z = makeId("Z", 2, "7654321");
const CARD_VISA = "4111111111111111";
const CARD_MC = "5555555555554444";
const CARD_AMEX = "378282246310005";
const EMAIL = "x@evil.test"; // 測試用假信箱
const CONTACT_EMAIL = "a@example.test"; // 測試用的系辦信箱（假的聯絡資料）

describe("檢查碼的輔助函式", () => {
  it("身分證字號：算出來的假字號通過，改一個檢查碼就不通過", () => {
    expect(validNationalId(ID_A)).toBe(true);
    expect(validNationalId(ID_Z)).toBe(true);
    expect(validNationalId(breakCheckDigit(ID_A))).toBe(false);
    expect(validNationalId(breakCheckDigit(ID_Z))).toBe(false);
    expect(validNationalId("A12345678")).toBe(false); // 少一碼
    expect(validNationalId("")).toBe(false);
  });

  it("每個字母的對照都有（26 個字母，各自算出的假字號都通過）", () => {
    for (const letter of Object.keys(LETTER_CODES)) expect(validNationalId(makeId(letter, 1, "1234567")), letter).toBe(true);
  });

  it("Luhn：公開的測試卡號通過，改最後一碼不通過；長度不在 13 到 19 位不通過", () => {
    for (const card of [CARD_VISA, CARD_MC, CARD_AMEX]) {
      expect(luhnValid(card), card).toBe(true);
      expect(luhnValid(card.slice(0, -1) + String((Number(card.at(-1)) + 1) % 10)), card).toBe(false);
    }
    expect(luhnValid("0000000000000")).toBe(true); // 13 位全 0 是合法的 Luhn，但真實問題裡不會出現
    expect(luhnValid("411111111111")).toBe(false); // 12 位
    expect(luhnValid("41111111111111111111")).toBe(false); // 20 位
  });
});

describe("電子郵件", () => {
  it("一般信箱會被擋（大小寫、全形、夾零寬字元都一樣）", () => {
    for (const q of [`我的信箱是 ${EMAIL}`, `請寄到${EMAIL}。`, EMAIL.toUpperCase(), "ｘ＠evil.test", "x@ev​il.test", "x@evil.test­", "mail:X@Evil.Test"]) {
      expect(containsPersonalData(q), q).toBe(true);
    }
  });

  it("系辦的公開信箱（來自聯絡資料）放行，不分大小寫；其他信箱照擋", () => {
    const allow = { emails: [CONTACT_EMAIL] };
    expect(containsPersonalData(`請問 ${CONTACT_EMAIL} 是哪個單位？`, allow)).toBe(false);
    expect(containsPersonalData(`請問 ${CONTACT_EMAIL.toUpperCase()} 是哪個單位？`, allow)).toBe(false);
    expect(containsPersonalData(`請問 ${CONTACT_EMAIL} 與 ${EMAIL}`, allow)).toBe(true);
    expect(containsPersonalData(`請問 ${CONTACT_EMAIL}`)).toBe(true); // 沒給放行清單就擋
  });

  it("不是信箱的東西不擋：沒有網域後綴、沒有 @", () => {
    for (const q of ["a@b", "@evil.test", "x@", "email 要怎麼寫？", "網址 https://example.test/a 是什麼"]) {
      expect(containsPersonalData(q), q).toBe(false);
    }
  });
});

describe("台灣手機", () => {
  it("各種寫法都會被擋", () => {
    for (const q of [
      "0912345678",
      "我的電話 0912-345-678",
      "0912 345 678",
      "0912.345.678",
      "+886 912 345 678",
      "+886-912-345-678",
      "886912345678",
      "+8860912345678",
      "０９１２３４５６７８", // 全形數字
    ]) {
      expect(containsPersonalData(q), q).toBe(true);
    }
  });

  it("不擋：太短、太長、其他數字（市話另外在下一組處理）", () => {
    for (const q of ["0912", "09123456", "091234567", "09123456789", "分機 1234", "0812345678", "1912345678"]) {
      expect(containsPersonalData(q), q).toBe(false);
    }
  });
});

// 市話、居留證、護照：只請使用者確認（confirm），不擋下。號碼都是明顯的假號碼（全 0）。
const OFFICE_PHONES = ["03-890-3012", "03-111-0001"]; // 測試用的系辦公開電話（假的聯絡資料）

describe("市話（只確認；區碼後要有分隔；系辦公開電話放行）", () => {
  it("各種寫法都會被偵測：2 碼與 3 碼區碼、括號、分隔、國碼 886、全形、夾零寬字元", () => {
    for (const q of [
      "我的電話 03-000-0000",
      "02-0000-0000",
      "02 0000 0000",
      "03.000.0000",
      "03-0000000",
      "(03)0000000",
      "(03) 000-0000",
      "037-000000",
      "037-0000000",
      "+886-3-000-0000",
      "886-3-0000000",
      "+886 (0)3 000 0000",
      "０３－０００－００００", // 全形
      "03-000-​0000", // 夾零寬字元
      "請打 03-000-0000，謝謝",
    ]) {
      expect(classifyPersonalData(q), q).toBe("confirm");
    }
  });

  it("不偵測：沒有區碼分隔的連續數字、位數不對、免付費、日期、金額、分機", () => {
    for (const q of [
      "0300000000", // 沒有分隔
      "030000000",
      "03-00000", // 太短
      "03-000-00000000", // 太長
      "0800-000-000", // 免付費
      "0809-000-000",
      "分機 3012",
      "2026-12-05",
      "2026.12.05",
      "115/12/05",
      "20261205",
      "03-05 到 03-12",
      "03-12-2026",
      "新台幣 20,000 元",
      "NT$ 3,500",
      "1,234,567",
      "第 03 條",
    ]) {
      expect(classifyPersonalData(q), q).toBe("none");
    }
  });

  it("系辦的公開電話（來自聯絡資料）放行：只比對數字，格式不同、國碼、全形都一樣", () => {
    const allow = { phones: OFFICE_PHONES };
    for (const q of ["系辦電話 03-890-3012 的辦公時間？", "03-8903012", "(03)890-3012", "+886-3-890-3012", "886 3 8903012", "０３－８９０－３０１２", "請問 03-111-0001 是哪個班別的窗口？"]) {
      expect(classifyPersonalData(q, allow), q).toBe("none");
    }
  });

  it("公開電話與別的市話同時出現：照樣偵測；沒給放行清單時公開電話也偵測（比照信箱）", () => {
    expect(classifyPersonalData("03-890-3012 與 03-000-0000", { phones: OFFICE_PHONES })).toBe("confirm");
    expect(classifyPersonalData("03-890-3012")).toBe("confirm");
    expect(classifyPersonalData("03-890-3012", { phones: [] })).toBe("confirm");
  });

  it("圖書館文件裡不在聯絡資料的電話（例如教務處櫃台）會被偵測：已知的誤判，只會出現確認卡", () => {
    expect(classifyPersonalData("教務處第四櫃台 03-890-6114 一直打不通", { phones: OFFICE_PHONES })).toBe("confirm");
  });

  it("已知的邊界：看起來像市話的其他格式（例如 03-2026-1205）也會被偵測", () => {
    expect(classifyPersonalData("03-2026-1205")).toBe("confirm");
  });
});

describe("居留證格式（只確認；沒有檢查碼）", () => {
  it("新式（第二碼 8 或 9）與舊式（第二個字母 A 到 D）都會被偵測（大小寫、全形、夾在句子裡）", () => {
    for (const q of ["A800000000", "a900000000", "我的居留證 B800000000 要附嗎？", "AC00000000", "ab00000000", "Ａ８００００００００"]) {
      expect(classifyPersonalData(q), q).toBe("confirm");
    }
  });

  it("不偵測：位數不對、夾在更長的英數字裡、第二碼不是 8 9 或 A 到 D、課號與一般英數字", () => {
    for (const q of ["A80000000", "A8000000000", "xA800000000", "A800000000x", "AE00000000", "A700000000", "BA5001", "BA500123", "115 學年度", "ABCD1234567"]) {
      expect(classifyPersonalData(q), q).toBe("none");
    }
  });

  it("身分證字號（檢查碼正確）仍然是 block，不受居留證規則影響", () => {
    expect(classifyPersonalData(ID_A)).toBe("block");
    expect(classifyPersonalData(`${ID_A} A800000000`)).toBe("block");
  });
});

describe("護照號碼（只確認；只在關鍵字後面才偵測）", () => {
  it("「護照」「護照號碼」「passport」加連接詞，緊跟 6 到 9 位英數字（至少一個數字）", () => {
    for (const q of [
      "我的護照號碼是 000000000",
      "護照號碼 000000000",
      "護照：000000000",
      "護照 000000",
      "護照 X00000000",
      "passport no: 000000000",
      "Passport number 00000000",
      "PASSPORT: L00000000",
      "passport 000000",
      "passport #000000000",
      "護照為 A0000000",
    ]) {
      expect(classifyPersonalData(q), q).toBe("confirm");
    }
  });

  it("不偵測：沒有關鍵字的數字、沒有數字、太短、太長、像日期的 8 位數字、連接詞太長、關鍵字後面是別的字", () => {
    for (const q of [
      "000000000", // 沒有關鍵字
      "我的號碼 000000000",
      "護照影本要附嗎",
      "護照過期了怎麼辦",
      "護照要怎麼辦理",
      "passport registration",
      "passport renewal",
      "護照 12345", // 5 位
      "護照 0000000000", // 10 位
      "護照:20261231", // 像日期
      "passport 20261231",
      "護照     000000000", // 連接詞 5 個字元
      "護照有效期限 2027",
      "護照 2027 年到期",
      "護照號碼 9 位數",
    ]) {
      expect(classifyPersonalData(q), q).toBe("none");
    }
  });

  it("關鍵字版護照與學號關鍵字互不影響：各自偵測", () => {
    expect(classifyPersonalData("學號 410123456")).toBe("confirm");
    expect(classifyPersonalData("護照 410123456")).toBe("confirm");
    expect(classifyPersonalData("student number 410123456")).toBe("none");
  });
});

describe("已知限制：10 位數字的文件字號會被當成手機（先記錄現況，不處理）", () => {
  it("「第 0980040687 號」這類 09 開頭的 10 位數字目前會被偵測（confirm）；1 開頭的不會", () => {
    expect(classifyPersonalData("教育部台高(二)字第 0980040687 號函是什麼？")).toBe("confirm");
    expect(classifyPersonalData("教育部臺教高(二)字第 1080150213 號函是什麼？")).toBe("none");
  });
});

describe("身分證字號（含檢查碼）", () => {
  it("檢查碼正確的字號會被擋（大小寫、全形、夾在句子裡都一樣）", () => {
    for (const q of [ID_A, ID_A.toLowerCase(), `我的身分證 ${ID_Z} 要附嗎？`, ID_A.replace(/./g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))]) {
      expect(containsPersonalData(q), q).toBe(true);
    }
  });

  it("檢查碼不對、格式不對、夾在更長的英數字裡都不擋", () => {
    for (const q of [breakCheckDigit(ID_A), `x${ID_A}`, `${ID_A}9`, `1${ID_A}`, "A323456789", "A12345678", "AA123456789", "114學年度"]) {
      expect(containsPersonalData(q), q).toBe(false);
    }
  });
});

describe("信用卡號（含 Luhn）", () => {
  it("通過 Luhn 的 13 到 19 位數字會被擋（空白、- 分隔也一樣）", () => {
    for (const q of [CARD_VISA, "4111 1111 1111 1111", "4111-1111-1111-1111", CARD_MC, CARD_AMEX, `卡號 ${CARD_VISA} 可以付費嗎`]) {
      expect(containsPersonalData(q), q).toBe(true);
    }
  });

  it("Luhn 不通過、長度不夠、數字之間夾別的字都不擋", () => {
    for (const q of ["4111111111111112", "411111111111", "4111 1111 學分 1111 1111", "1234567890123456"]) {
      expect(containsPersonalData(q), q).toBe(false);
    }
  });
});

describe("學號關鍵字版：關鍵字後面隔一小段連接詞（空白、冒號、「是」「為」，最多 4 個字元），緊跟 7 位以上英數字（至少一個數字）才擋", () => {
  it("正例：指定的寫法，以及冒號、空白、全形冒號、大小寫", () => {
    for (const q of [
      "我的學號是 410123456",
      "學號為：A123456789",
      "學號 : 410123456",
      "student ID: 410123456",
      "學號：410123456",
      "學號:410123456",
      "學號 410123456",
      "學號   B09123456",
      "學號是B09123456",
      "學號為 B09123456",
      "學號是：410123456",
      "學號為： 410123456", // 連接詞 3 個字元
      "學號是 : 410123456", // 連接詞 4 個字元（是、空白、冒號、空白）
      "STUDENT ID 410123456",
      "Student_ID 410123456",
      "student-id:41012345X",
      "studentid 410123456",
      "student ID 是 410123456",
      "我想問學號：410123456 的畢業資格",
    ]) {
      expect(containsPersonalData(q), q).toBe(true);
    }
  });

  it("反例：後面沒有 7 位以上英數字（或沒有數字）、沒有關鍵字、關鍵字後面是別的字", () => {
    for (const q of [
      "學號是什麼",
      "學號是什麼？",
      "學號要怎麼申請",
      "student ID registration",
      "student id replacement card",
      "我的學號",
      "學號",
      "學號是",
      "學號 12345", // 只有 5 位
      "學號是 123456", // 6 位
      "學號 abcdefg", // 7 位但沒有數字
      "410123456", // 沒有關鍵字
      "我想問 12345678 這個數字",
      "學分 學號 30",
      "學分數 12345678",
      "學號 學分 410123456", // 關鍵字後面緊跟的是「學分」，不是英數字
      "student number 410123456", // 不在關鍵字清單
    ]) {
      expect(containsPersonalData(q), q).toBe(false);
    }
  });

  it("連接詞超過 4 個字元就不算；剛好 7 位通過、6 位不通過", () => {
    expect(containsPersonalData("學號     410123456")).toBe(false); // 5 個空白
    expect(containsPersonalData("學號是：   410123456")).toBe(false); // 是、冒號、3 個空白 = 5 個字元
    expect(containsPersonalData("學號 1234567")).toBe(true);
    expect(containsPersonalData("學號 123456")).toBe(false);
    expect(containsPersonalData("學號是 abcdef7")).toBe(true);
  });
});

describe("正常問題不能被誤擋", () => {
  it("學分、日期、課號、法規字號、聯絡資料裡的電話與信箱", () => {
    const normal = [
      "碩士班畢業要修幾學分？",
      "114 學年度第 1 學期的口試申請，最晚什麼時候送？",
      "2026-12-05 之前要繳交嗎？",
      "20261205 是截止日嗎？",
      "課號 BA5001 算幾學分？",
      "臺教高字第 1140012345 號令的內容是什麼？",
      "論文上傳要在口試後幾天內完成？",
      "系辦電話 03-890-3012 的辦公時間？", // 系辦公開電話：由 allow.phones 放行
      "請問 03-111-0001 是哪個班別的窗口？",
      "護照影本要附嗎？",
      "護照要在畢業前辦理嗎？",
      "分機 3012 是哪位助理？",
      "How many credits do I need to graduate?",
      "What is the deadline for the thesis defense application? 14 days before the exam.",
      "第 3 條、第 12 條、第 2026 項",
      "",
      "   ",
    ];
    for (const q of normal) expect(containsPersonalData(q, { emails: [CONTACT_EMAIL], phones: OFFICE_PHONES }), q).toBe(false);
  });

  it("題庫（eval/questions.json 的 38 題）與人工驗證清單的題目全部不被擋", () => {
    const bank = JSON.parse(readFileSync(new URL("eval/questions.json", ROOT), "utf-8")) as { questions: { id: string; question: string }[] };
    expect(bank.questions.length).toBe(38);
    for (const q of bank.questions) expect(containsPersonalData(q.question, { emails: [CONTACT_EMAIL], phones: OFFICE_PHONES }), q.id).toBe(false);

    const table = parseQuestionTable(readFileSync(new URL("docs/real-library-checks.md", ROOT), "utf-8"));
    expect(table.length).toBeGreaterThan(20);
    for (const row of table) expect(containsPersonalData(row.question, { emails: [CONTACT_EMAIL], phones: OFFICE_PHONES }), `no=${row.no}`).toBe(false);
  });
});

describe("穩健性", () => {
  it("很長的數字、空白、符號不會卡住也不會丟例外；結果只有 true 或 false", () => {
    const inputs = ["1".repeat(500), "1 ".repeat(250), "- ".repeat(250), "學號".repeat(100), "x@".repeat(250), `${"0".repeat(2000)}`, "\u0000​﻿"];
    const start = Date.now();
    for (const q of inputs) expect(typeof containsPersonalData(q)).toBe("boolean");
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("只回傳 true 或 false：不回傳命中的內容或種類", () => {
    expect(containsPersonalData(`我的信箱 ${EMAIL}`)).toBe(true);
    expect(containsPersonalData("口試申請表")).toBe(false);
  });
});

describe("分級：一律擋下（block）與可確認放行（confirm）", () => {
  it("身分證字號、信用卡號 → block", () => {
    for (const q of [ID_A, `身分證 ${ID_Z}`, CARD_VISA, "4111 1111 1111 1111", `卡號 ${CARD_AMEX}`]) {
      expect(classifyPersonalData(q), q).toBe("block");
    }
  });

  it("電子郵件、台灣手機、學號關鍵字、市話、居留證格式、護照關鍵字 → confirm", () => {
    for (const q of [`信箱 ${EMAIL}`, "0912-345-678", "+886 912 345 678", "學號：410123456", "student ID 410123456", "我的學號是 410123456", "03-000-0000", "A800000000", "護照號碼 000000000"]) {
      expect(classifyPersonalData(q), q).toBe("confirm");
    }
  });

  it("沒有命中 → none；系辦公開信箱與公開電話放行 → none", () => {
    for (const q of ["碩士班畢業要修幾學分？", "學號是什麼", ""]) expect(classifyPersonalData(q), q).toBe("none");
    expect(classifyPersonalData(`請問 ${CONTACT_EMAIL}`, { emails: [CONTACT_EMAIL] })).toBe("none");
    expect(classifyPersonalData("請問 03-890-3012", { phones: OFFICE_PHONES })).toBe("none");
  });

  it("同時命中兩級 → 取較嚴格的 block（不論順序）", () => {
    expect(classifyPersonalData(`${EMAIL} ${CARD_VISA}`)).toBe("block");
    expect(classifyPersonalData(`${CARD_VISA} ${EMAIL}`)).toBe("block");
    expect(classifyPersonalData(`0912345678 ${ID_A}`)).toBe("block");
  });

  it("學號關鍵字加檢查碼正確的身分證格式（例如 A123456789）→ block（被當成身分證字號）", () => {
    expect(classifyPersonalData("學號為：A123456789")).toBe("block");
  });

  it("containsPersonalData 與分級一致：只要不是 none 就是 true（既有行為不變）", () => {
    for (const q of [ID_A, EMAIL, "0912345678", "學號 410123456", "口試申請表", ""]) {
      expect(containsPersonalData(q), q).toBe(classifyPersonalData(q) !== "none");
    }
  });
});
