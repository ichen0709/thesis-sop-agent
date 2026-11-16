// .claude/settings.json 的 deny 規則：只能新增限制，不得放寬。
// 這裡把原有的規則逐條列出，確認一條都沒少；再確認原始樣本資料夾的新規則齊全。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const settings = JSON.parse(readFileSync(fileURLToPath(new URL("../../.claude/settings.json", import.meta.url)), "utf-8")) as {
  permissions: { deny: string[]; allow?: string[]; ask?: string[] };
  [k: string]: unknown;
};
const deny = new Set(settings.permissions.deny);

/** 階段 4 之前就存在的規則（金鑰與 .env 相關）。一條都不能少。 */
const ORIGINAL = [
  "Read(**/.dev.vars)", "Read(**/.dev.vars.*)", "Read(**/.env)", "Read(**/.env.*)",
  "Edit(**/.dev.vars)", "Edit(**/.dev.vars.*)", "Edit(**/.env)", "Edit(**/.env.*)",
  "Bash(cat *.dev.vars*)", "Bash(cat *.env*)", "Bash(type *.dev.vars*)", "Bash(type *.env*)",
  "Bash(head *.dev.vars*)", "Bash(tail *.dev.vars*)", "Bash(less *.dev.vars*)", "Bash(more *.dev.vars*)",
  "Bash(grep * *.dev.vars*)", "Bash(rg * *.dev.vars*)", "Bash(sed * *.dev.vars*)", "Bash(awk * *.dev.vars*)",
  "Bash(cp *.dev.vars*)", "Bash(base64 *.dev.vars*)",
  "Bash(npx wrangler secret put*)", "Bash(npx wrangler secret bulk*)", "Bash(npx wrangler secret delete*)",
  "PowerShell(Get-Content *.dev.vars*)", "PowerShell(Get-Content *.env*)", "PowerShell(gc *.dev.vars*)",
  "PowerShell(type *.dev.vars*)", "PowerShell(Select-String * *.dev.vars*)", "PowerShell(Copy-Item *.dev.vars*)",
];

describe(".claude/settings.json 的 deny 規則", () => {
  it("原有的 31 條一條都沒少", () => {
    expect(ORIGINAL).toHaveLength(31);
    expect(ORIGINAL.filter((r) => !deny.has(r))).toEqual([]);
  });

  it("規則沒有重複", () => {
    expect(settings.permissions.deny.length).toBe(deny.size);
  });

  it("Read、Edit、Write 都擋 worker/.live-samples/raw/ 底下所有檔案", () => {
    for (const tool of ["Read", "Edit", "Write"]) expect(deny.has(`${tool}(**/.live-samples/raw/**)`), tool).toBe(true);
  });

  it("Bash 的常見讀取、複製、搜尋指令都擋原始樣本", () => {
    for (const cmd of ["cat", "type", "head", "tail", "less", "more", "cp", "mv", "base64"]) {
      expect(deny.has(`Bash(${cmd} *.live-samples/raw*)`), cmd).toBe(true);
    }
    for (const cmd of ["grep", "rg", "sed", "awk", "jq", "python", "node"]) {
      expect(deny.has(`Bash(${cmd} * *.live-samples/raw*)`), cmd).toBe(true);
    }
  });

  it("PowerShell 的讀取與複製指令也擋原始樣本", () => {
    for (const rule of [
      "PowerShell(Get-Content *.live-samples*raw*)", "PowerShell(gc *.live-samples*raw*)", "PowerShell(type *.live-samples*raw*)",
      "PowerShell(cat *.live-samples*raw*)", "PowerShell(Select-String * *.live-samples*raw*)",
      "PowerShell(Copy-Item *.live-samples*raw*)", "PowerShell(Move-Item *.live-samples*raw*)",
    ]) expect(deny.has(rule), rule).toBe(true);
  });

  it("沒有任何 allow 或 ask 規則放行原始樣本或金鑰檔", () => {
    const rules = [...(settings.permissions.allow ?? []), ...(settings.permissions.ask ?? [])];
    expect(rules.filter((r) => /live-samples|dev\.vars|\.env/.test(r))).toEqual([]);
  });

  it("去識別後的 clean/ 沒有被擋（人工檢查後才會進 repo，也需要讓我讀來替換假樣本）", () => {
    expect([...deny].filter((r) => /live-samples/.test(r) && !/raw/.test(r))).toEqual([]);
  });
});
