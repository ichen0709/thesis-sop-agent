// 部署相關的設定檢查：示範設定有醒目警告、部署指令明確指向正式設定。
// 這裡只讀檔，不執行 wrangler、不部署。

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(WORKER, rel), "utf-8");
const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;

describe("wrangler.demo.jsonc 頂端有醒目的警告", () => {
  const lines = read("wrangler.demo.jsonc").split(/\r?\n/);
  const header = lines.slice(0, 8).join("\n");

  it("檔案第一行就是註解，警告在前 8 行內", () => {
    expect(lines[0]).toMatch(/^\/\//);
    expect(header).toContain("警告");
    expect(header).toContain("絕對不可以部署");
  });

  it("警告說明了三件事：只給本機示範、次數限制放寬、不驗證真實 Access", () => {
    expect(header).toContain("dev:demo");
    expect(header).toContain("1000");
    expect(header).toContain("不驗證真實的 Access");
  });

  it("警告指向正式設定 wrangler.jsonc", () => {
    expect(header).toContain("wrangler.jsonc");
  });
});

describe("部署指令明確指向正式設定", () => {
  const deployScripts = Object.entries(scripts).filter(([name, value]) => /wrangler\s+(deploy|publish|versions\s+upload|triggers)/.test(value) || /deploy/.test(name));

  it("有 deploy 與 deploy:dry-run 兩個指令", () => {
    expect(Object.keys(scripts)).toContain("deploy");
    expect(Object.keys(scripts)).toContain("deploy:dry-run");
  });

  it("每個部署相關的指令都明確寫 -c wrangler.jsonc", () => {
    expect(deployScripts.length).toBeGreaterThanOrEqual(2);
    for (const [name, value] of deployScripts) expect(value, name).toContain("wrangler deploy -c wrangler.jsonc");
  });

  it("部署指令不含 demo，也不帶本機略過驗證的變數", () => {
    for (const [name, value] of deployScripts) {
      expect(/demo/i.test(name + " " + value), name).toBe(false);
      expect(/LOCAL_BYPASS|local-dev-only|ALLOWED_HOSTS/.test(value), name).toBe(false);
    }
  });

  it("deploy:dry-run 只是多了 --dry-run（不會真的部署）", () => {
    expect(scripts["deploy:dry-run"]).toContain("--dry-run");
    expect(scripts["deploy"]).not.toContain("--dry-run");
  });

  it("只有 dev:demo 引用 wrangler.demo.jsonc", () => {
    const users = Object.entries(scripts).filter(([, v]) => v.includes("wrangler.demo")).map(([k]) => k);
    expect(users).toEqual(["dev:demo"]);
  });
});
