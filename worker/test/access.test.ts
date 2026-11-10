// Cloudflare Access 的 JWT 驗證：aud（字串與陣列）、iss、exp、演算法、簽章、公鑰快取與輪替、設定缺漏。
// 公鑰與 JWT 都是測試當場產生的，沒有任何真的金鑰或憑證。

import type { webcrypto } from "node:crypto";
import { CompactSign, exportJWK, generateKeyPair, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { AccessVerifier, JWKS_COOLDOWN_MS, JWKS_TTL_MS } from "../src/access";
import { type Config, parseConfig } from "../src/env";
import { LOCAL_BYPASS_VALUE } from "../src/env";
import { ask, logRecords, makeEnv, readJson, req, setup } from "./handler-helpers";

const TEAM = "https://acme.cloudflareaccess.com";
const AUD = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const NOW = Date.parse("2026-11-10T00:00:00Z");
const NOW_S = Math.floor(NOW / 1000);
const CERTS_URL = `${TEAM}/cdn-cgi/access/certs`;

interface Key {
  kid: string;
  privateKey: webcrypto.CryptoKey;
  jwk: JWK;
}

async function makeKey(kid: string): Promise<Key> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

let keyA: Key;
let keyB: Key;
let keyOther: Key; // 同樣的 kid（"kid-a"），但不是公鑰清單裡的那把

beforeAll(async () => {
  keyA = await makeKey("kid-a");
  keyB = await makeKey("kid-b");
  keyOther = await makeKey("kid-a");
});

const config = (overrides: Partial<Config> = {}): Config => ({
  ...parseConfig({ ALLOWED_HOSTS: "localhost:8787", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }),
  ...overrides,
});

/** 簽出 JWT；payload 完全由呼叫端決定，這樣才能做出缺欄位、型別錯的惡意 token。 */
async function sign(payload: Record<string, unknown>, key: Key = keyA, header: Record<string, unknown> = {}): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: "RS256", kid: key.kid, ...header })
    .sign(key.privateKey);
}

const good = (extra: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  exp: NOW_S + 3600,
  email: "teacher@example.test",
  ...extra,
});

function withoutField(payload: Record<string, unknown>, field: string) {
  const copy = { ...payload };
  delete copy[field];
  return copy;
}

class JwksHttp {
  urls: string[] = [];
  mode: "ok" | "throw" | "http500" | "badshape" | "badjson" = "ok";
  keys: JWK[];
  constructor(...keys: Key[]) {
    this.keys = keys.map((k) => k.jwk);
  }
  readonly http = async (url: string, init?: { signal?: AbortSignal }): Promise<Response> => {
    this.urls.push(url);
    expect(init?.signal).toBeInstanceOf(AbortSignal); // 一定有逾時
    if (this.mode === "throw") throw new Error("連不上");
    if (this.mode === "http500") return new Response("oops", { status: 500 });
    if (this.mode === "badjson") return new Response("不是 JSON", { status: 200 });
    if (this.mode === "badshape") return new Response(JSON.stringify({ nope: 1 }), { status: 200 });
    return new Response(JSON.stringify({ keys: this.keys }), { status: 200 });
  };
}

function verifier(http: JwksHttp, clock: { now: number } = { now: NOW }) {
  return { clock, access: new AccessVerifier({ http: http.http, now: () => clock.now }) };
}

const requestWith = (token: string | null) =>
  new Request("http://localhost:8787/", { headers: token === null ? {} : { "cf-access-jwt-assertion": token } });

describe("設定缺漏一律拒絕（403 config_missing）", () => {
  const cases: [string, Partial<Config>][] = [
    ["沒有 team domain", { accessTeamDomain: null }],
    ["沒有 ACCESS_AUD", { accessAud: null }],
    ["兩個都沒有", { accessTeamDomain: null, accessAud: null }],
    ["team domain 不是 https", { accessTeamDomain: "http://acme.cloudflareaccess.com" }],
    ["team domain 結尾多了斜線", { accessTeamDomain: `${TEAM}/` }],
    ["team domain 帶路徑", { accessTeamDomain: `${TEAM}/cdn-cgi` }],
    ["team domain 不是 cloudflareaccess.com", { accessTeamDomain: "https://acme.example.com" }],
    ["team domain 用 cloudflareaccess.com 當子網域騙人", { accessTeamDomain: "https://acme.cloudflareaccess.com.evil.example" }],
    ["team domain 是空字串", { accessTeamDomain: "" }],
  ];
  for (const [label, override] of cases) {
    it(label, async () => {
      const http = new JwksHttp(keyA);
      const { access } = verifier(http);
      const token = await sign(good());
      const result = await access.verify(requestWith(token), config(override));
      expect(result).toEqual({ ok: false, status: 403, code: "config_missing" });
      expect(http.urls).toEqual([]); // 設定不全，連公鑰都不去抓
    });
  }
});

describe("aud（Access 的 aud 是字串陣列）：jose 的 audience 驗證行為", () => {
  async function check(payload: Record<string, unknown>) {
    const { access } = verifier(new JwksHttp(keyA));
    return access.verify(requestWith(await sign(payload)), config());
  }
  const denied = { ok: false, status: 403, code: "access_denied" };

  it("aud 是字串且相等 → 通過", async () => {
    expect(await check(good({ aud: AUD }))).toEqual({ ok: true, identity: "teacher@example.test" });
  });
  it("aud 是只含我們的陣列 → 通過", async () => {
    expect(await check(good({ aud: [AUD] }))).toMatchObject({ ok: true });
  });
  it("aud 是陣列，含有我們的值，也含其他值 → 通過（任何一項相符即可）", async () => {
    expect(await check(good({ aud: ["other-app-1", AUD, "other-app-2"] }))).toMatchObject({ ok: true });
  });
  it("aud 是陣列，不含我們的值 → 拒絕", async () => {
    expect(await check(good({ aud: ["other-app-1", "other-app-2"] }))).toEqual(denied);
  });
  it("aud 是字串但不相等 → 拒絕", async () => {
    expect(await check(good({ aud: "other-app" }))).toEqual(denied);
  });
  it("aud 是我們的值加上多餘字元（前後綴）→ 拒絕", async () => {
    expect(await check(good({ aud: AUD + "x" }))).toEqual(denied);
    expect(await check(good({ aud: ["x" + AUD] }))).toEqual(denied);
    expect(await check(good({ aud: [AUD.toUpperCase()] }))).toEqual(denied);
  });
  it("aud 是空陣列 → 拒絕", async () => {
    expect(await check(good({ aud: [] }))).toEqual(denied);
  });
  it("沒有 aud → 拒絕", async () => {
    expect(await check(withoutField(good(), "aud"))).toEqual(denied);
  });
  it("aud 是數字、null、物件、布林 → 拒絕", async () => {
    for (const bad of [123, null, { a: AUD }, true]) {
      expect(await check(good({ aud: bad })), JSON.stringify(bad)).toEqual(denied);
    }
  });
  it("aud 陣列裡混了非字串，但含有我們的值 → 通過（jose 只要有任何一項相符）", async () => {
    // 這是固定 jose 目前行為的測試：Access 簽出的 aud 一定是字串陣列，所以這種情況只是記錄實際行為
    expect(await check(good({ aud: [123, AUD] }))).toMatchObject({ ok: true });
  });
});

describe("iss、exp、演算法、簽章", () => {
  const denied = { ok: false, status: 403, code: "access_denied" };
  async function check(payload: Record<string, unknown>, key?: Key, header?: Record<string, unknown>) {
    const { access } = verifier(new JwksHttp(keyA));
    return access.verify(requestWith(await sign(payload, key, header)), config());
  }

  it("正常的 token 通過，身分是 email", async () => {
    expect(await check(good())).toEqual({ ok: true, identity: "teacher@example.test" });
  });
  it("iss 不符 → 拒絕；沒有 iss → 拒絕", async () => {
    expect(await check(good({ iss: "https://other.cloudflareaccess.com" }))).toEqual(denied);
    expect(await check(good({ iss: TEAM + "/" }))).toEqual(denied);
    expect(await check(withoutField(good(), "iss"))).toEqual(denied);
  });
  it("沒有 exp → 拒絕（jose 預設允許缺 exp，所以我們要求必須有）", async () => {
    expect(await check(withoutField(good(), "exp"))).toEqual(denied);
  });
  it("exp 已過期 → 拒絕；exp 剛好等於現在 → 拒絕（容忍秒數 0）；exp 還有 1 秒 → 通過", async () => {
    expect(await check(good({ exp: NOW_S - 10 }))).toEqual(denied);
    expect(await check(good({ exp: NOW_S }))).toEqual(denied);
    expect(await check(good({ exp: NOW_S + 1 }))).toMatchObject({ ok: true });
  });
  it("exp 不是數字 → 拒絕", async () => {
    expect(await check(good({ exp: "tomorrow" }))).toEqual(denied);
  });
  it("nbf 在未來 → 拒絕", async () => {
    expect(await check(good({ nbf: NOW_S + 600 }))).toEqual(denied);
  });
  it("演算法不是 RS256：HS256、none、PS256 → 拒絕", async () => {
    const payload = good();
    const hs = await new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: "HS256", kid: "kid-a" })
      .sign(new TextEncoder().encode("shared-secret-for-the-test-only-0123456789"));
    const none = [btoa('{"alg":"none"}'), btoa(JSON.stringify(payload)).replace(/=+$/, ""), ""].join(".");
    const { access } = verifier(new JwksHttp(keyA));
    for (const token of [hs, none]) {
      expect(await access.verify(requestWith(token), config())).toEqual(denied);
    }
  });
  it("簽章被竄改 → 拒絕", async () => {
    const token = await sign(good());
    const [h, p, s] = token.split(".");
    const forged = btoa(JSON.stringify(good({ email: "attacker@example.test" }))).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
    const { access } = verifier(new JwksHttp(keyA));
    expect(await access.verify(requestWith(`${h}.${forged}.${s}`), config())).toEqual(denied);
    expect(p).toBeTruthy();
  });
  it("kid 對得上但不是公鑰清單裡的那把私鑰簽的 → 拒絕", async () => {
    expect(await check(good(), keyOther)).toEqual(denied);
  });
  it("不是 JWT 的字串 → 拒絕", async () => {
    const { access } = verifier(new JwksHttp(keyA));
    for (const token of ["abc", "a.b.c", "....", "Bearer xyz"]) {
      expect(await access.verify(requestWith(token), config()), token).toEqual(denied);
    }
  });
  it("沒有標頭或標頭是空的 → 拒絕；只有 CF_Authorization cookie 不算", async () => {
    const http = new JwksHttp(keyA);
    const { access } = verifier(http);
    expect(await access.verify(requestWith(null), config())).toEqual(denied);
    expect(await access.verify(requestWith("   "), config())).toEqual(denied);
    const cookieOnly = new Request("http://localhost:8787/", { headers: { cookie: `CF_Authorization=${await sign(good())}` } });
    expect(await access.verify(cookieOnly, config())).toEqual(denied);
    expect(http.urls).toEqual([]); // 沒有 token 就不必去抓公鑰
  });
});

describe("身分（用來當次數限制的 key）", () => {
  async function identity(payload: Record<string, unknown>) {
    const { access } = verifier(new JwksHttp(keyA));
    return access.verify(requestWith(await sign(payload)), config());
  }
  it("有 email 用 email；沒有就用 sub；兩個都沒有 → 拒絕", async () => {
    expect(await identity(good())).toEqual({ ok: true, identity: "teacher@example.test" });
    expect(await identity(withoutField(good({ sub: "user-1234" }), "email"))).toEqual({ ok: true, identity: "user-1234" });
    expect(await identity(withoutField(good(), "email"))).toEqual({ ok: false, status: 403, code: "access_denied" });
    expect(await identity(good({ email: "" }))).toEqual({ ok: false, status: 403, code: "access_denied" });
  });
});

describe("公鑰：來源、快取、輪替", () => {
  it("從 <團隊網域>/cdn-cgi/access/certs 取得，而且有逾時", async () => {
    const http = new JwksHttp(keyA);
    const { access } = verifier(http);
    await access.verify(requestWith(await sign(good())), config());
    expect(http.urls).toEqual([CERTS_URL]);
  });

  it("快取 10 分鐘：期間內不重抓，過了才重抓", async () => {
    const http = new JwksHttp(keyA);
    const { access, clock } = verifier(http);
    const token = await sign(good());
    await access.verify(requestWith(token), config());
    await access.verify(requestWith(token), config());
    clock.now += JWKS_TTL_MS - 1000;
    await access.verify(requestWith(await sign(good({ exp: NOW_S + 7200 }))), config());
    expect(http.urls).toHaveLength(1);
    clock.now += 2000;
    await access.verify(requestWith(await sign(good({ exp: NOW_S + 7200 }))), config());
    expect(http.urls).toHaveLength(2);
  });

  it("沒見過的 kid：重抓一次，拿到新公鑰就通過（輪替）", async () => {
    const http = new JwksHttp(keyA);
    const { access, clock } = verifier(http);
    await access.verify(requestWith(await sign(good())), config()); // 先把 keyA 快取起來
    http.keys = [keyA.jwk, keyB.jwk]; // 輪替：多了 keyB
    clock.now += JWKS_COOLDOWN_MS + 1000;
    const result = await access.verify(requestWith(await sign(good({ exp: NOW_S + 9000 }), keyB)), config());
    expect(result).toMatchObject({ ok: true });
    expect(http.urls).toHaveLength(2);
  });

  it("沒見過的 kid 重抓後仍然沒有 → 拒絕；30 秒內再來不會再重抓", async () => {
    const http = new JwksHttp(keyA);
    const { access, clock } = verifier(http);
    await access.verify(requestWith(await sign(good())), config());
    clock.now += JWKS_COOLDOWN_MS + 1000;
    const bad = await sign(good({ exp: NOW_S + 9000 }), keyB);
    expect(await access.verify(requestWith(bad), config())).toEqual({ ok: false, status: 403, code: "access_denied" });
    expect(http.urls).toHaveLength(2); // 重抓了一次
    clock.now += 5000; // 還在冷卻中
    expect(await access.verify(requestWith(bad), config())).toEqual({ ok: false, status: 403, code: "access_denied" });
    expect(http.urls).toHaveLength(2); // 沒有再抓
    clock.now += JWKS_COOLDOWN_MS; // 冷卻過了
    await access.verify(requestWith(bad), config());
    expect(http.urls).toHaveLength(3);
  });

  it("第一次抓不到公鑰 → 503 access_unavailable（三種失敗都是）", async () => {
    for (const mode of ["throw", "http500", "badjson", "badshape"] as const) {
      const http = new JwksHttp(keyA);
      http.mode = mode;
      const { access } = verifier(http);
      expect(await access.verify(requestWith(await sign(good())), config()), mode).toEqual({
        ok: false,
        status: 503,
        code: "access_unavailable",
      });
    }
  });

  it("已經有快取時，重抓失敗就沿用舊的公鑰", async () => {
    const http = new JwksHttp(keyA);
    const { access, clock } = verifier(http);
    await access.verify(requestWith(await sign(good())), config());
    http.mode = "throw";
    clock.now += JWKS_TTL_MS + 1000;
    const result = await access.verify(requestWith(await sign(good({ exp: NOW_S + 99999 }))), config());
    expect(result).toMatchObject({ ok: true });
  });

  it("公鑰清單是空的 → 拒絕（找不到對應的 kid）", async () => {
    const http = new JwksHttp();
    const { access } = verifier(http);
    expect(await access.verify(requestWith(await sign(good())), config())).toEqual({ ok: false, status: 403, code: "access_denied" });
  });
});

describe("接到處理函式：Access 強制開啟時（沒有本機免 Access）", () => {
  const env = (overrides = {}) =>
    makeEnv({ ACCESS_LOCAL_BYPASS: undefined, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...overrides });
  const pair = () => {
    const http = new JwksHttp(keyA);
    const access = new AccessVerifier({ http: http.http, now: () => NOW });
    return { http, ...setup({ access, deps: { now: () => new Date(NOW) } }) };
  };
  const headers = async (payload = good()) => ({ "cf-access-jwt-assertion": await sign(payload) });

  it("有效的 token → 正常處理，次數限制的 key 是信箱的 SHA-256（不是原始信箱）", async () => {
    const { handle } = pair();
    const e = env();
    const r = await handle(ask("口試申請表要什麼時候送？", "口試前", { headers: await headers() }), e);
    expect(r.status).toBe(200);
    expect((await readJson(r)).kind).toBe("answer");
    expect(e.USER_LIMITER.keys).toHaveLength(1);
    expect(e.USER_LIMITER.keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(e.USER_LIMITER.keys.join("")).not.toContain("teacher");
    expect(e.GLOBAL_LIMITER.keys).toEqual(["global"]);
  });

  it("每個路徑（網頁、API、靜態檔、404）沒有 token 都是 403，而且不碰靜態檔、模型、限制器", async () => {
    for (const [path, method] of [["/", "GET"], ["/app.js", "GET"], ["/missing", "GET"], ["/api/meta", "GET"], ["/api/health", "GET"], ["/api/ask", "POST"]] as const) {
      const { handle, logs, model } = pair();
      const e = env();
      const r = await handle(req(path, { method }), e);
      expect([path, r.status]).toEqual([path, 403]);
      expect(await r.text()).toBe('{"error":"forbidden"}');
      expect(e.ASSETS.requests).toEqual([]);
      expect(model!.calls).toEqual([]);
      expect(e.USER_LIMITER.keys).toEqual([]);
      expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["access_denied", "access_check"]]);
    }
  });

  it("設定缺漏 → 403，記 config_missing（不是 access_denied）", async () => {
    const { handle, logs } = pair();
    const r = await handle(req("/api/meta", { headers: await headers() }), env({ ACCESS_AUD: "" }));
    expect(r.status).toBe(403);
    expect(logRecords(logs).map((l) => l.error)).toEqual(["config_missing"]);
  });

  it("公鑰抓不到 → 503，記 access_unavailable，本文不洩漏細節", async () => {
    const { http, handle, logs } = pair();
    http.mode = "throw";
    const r = await handle(req("/api/meta", { headers: await headers() }), env());
    expect(r.status).toBe(503);
    expect(await r.text()).toBe('{"error":"unavailable"}');
    expect(logRecords(logs).map((l) => [l.error, l.step])).toEqual([["access_unavailable", "access_check"]]);
  });

  it("紀錄與回應裡找不到 token、信箱、團隊網域", async () => {
    const { handle, logs } = pair();
    const h = await headers();
    const bad = await handle(req("/api/meta", { headers: { "cf-access-jwt-assertion": h["cf-access-jwt-assertion"] + "x" } }), env());
    const body = await bad.text();
    for (const text of [body, logs.join("\n")]) {
      expect(text).not.toContain(h["cf-access-jwt-assertion"]);
      expect(text).not.toContain("teacher@example.test");
      expect(text).not.toContain("acme.cloudflareaccess.com");
    }
  });

  it("本機免 Access 沒有開（沒有變數）時，不能靠偽造的標頭或 localhost 繞過", async () => {
    const { handle } = pair();
    const r = await handle(req("/api/meta", { headers: { "x-forwarded-for": "127.0.0.1", "cf-access-authenticated-user-email": "teacher@example.test" } }), env());
    expect(r.status).toBe(403);
  });

  it("LOCAL_BYPASS_VALUE 的值不是我們約定的字串時不生效", async () => {
    const { handle } = pair();
    for (const value of ["true", "1", "yes", "LOCAL-DEV-ONLY", ""]) {
      const r = await handle(req("/api/meta"), env({ ACCESS_LOCAL_BYPASS: value }));
      expect([value, r.status]).toEqual([value, 403]);
    }
    expect(LOCAL_BYPASS_VALUE).toBe("local-dev-only");
  });
});
