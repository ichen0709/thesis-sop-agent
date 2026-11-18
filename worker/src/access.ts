// Cloudflare Access 的 JWT 驗證。
//
// 為什麼自己驗：官方說明 Worker 帶靜態檔時，內部路由不會把 ctx.access 傳給 Worker，所以不能靠它。
// 公鑰來源：https://<團隊>.cloudflareaccess.com/cdn-cgi/access/certs ，用 kid 對照；官方說金鑰約每 6 週輪替，不可寫死。
// 驗證項目：只接受 RS256；iss 等於團隊網域；aud 含有我們的 ACCESS_AUD（aud 是陣列時，任何一項相符即可，
// 這是 jose 的行為，由測試固定）；exp、iss、aud 三者都必須存在；clockTolerance 為 0 秒。
//
// 網路只有一處：取得公鑰。抓取函式由外面注入（index.ts 傳入執行環境的 fetch 參考），這裡不直接呼叫任何全域網路函式。

import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet } from "jose";
import type { Config } from "./env";

export type AccessFailure =
  | { ok: false; status: 403; code: "config_missing" | "access_denied" }
  | { ok: false; status: 503; code: "access_unavailable" };

export type AccessResult = { ok: true; identity: string } | AccessFailure;

/** 取得公鑰用的 HTTP 函式（測試注入替身；正式環境是 Workers 的 fetch）。 */
export type Http = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

// 防護 5 開始：請求來源檢查（Access 憑證驗證：只收 RS256，簽發者、受眾與到期時間都必須相符；設定缺漏一律拒絕）
export const JWKS_TTL_MS = 10 * 60 * 1000; // 與 jose 預設的 cacheMaxAge 相同（10 分鐘）
export const JWKS_COOLDOWN_MS = 30 * 1000; // 與 jose 預設的 cooldownDuration 相同（30 秒）
export const JWKS_TIMEOUT_MS = 5000;

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;

export interface AccessDeps {
  http: Http;
  /** 毫秒時間；測試可注入。 */
  now?: () => number;
}

interface Cached {
  jwks: JSONWebKeySet;
  fetchedAt: number;
}

export class AccessVerifier {
  // 只存在這個 isolate 的記憶體裡；新的 isolate 從空的開始，各 isolate 之間不共享。
  private cache: Cached | null = null;

  constructor(private readonly deps: AccessDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async fetchJwks(teamDomain: string): Promise<JSONWebKeySet> {
    const response = await this.deps.http(`${teamDomain}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("jwks_http");
    const body = (await response.json()) as unknown;
    if (typeof body !== "object" || body === null || !Array.isArray((body as { keys?: unknown }).keys)) {
      throw new Error("jwks_shape");
    }
    return body as JSONWebKeySet;
  }

  private async getJwks(teamDomain: string, forceRefresh: boolean): Promise<JSONWebKeySet> {
    const now = this.now();
    const fresh = this.cache !== null && now - this.cache.fetchedAt < JWKS_TTL_MS;
    const canRefetch = this.cache === null || now - this.cache.fetchedAt >= JWKS_COOLDOWN_MS;
    if (this.cache !== null && fresh && !(forceRefresh && canRefetch)) return this.cache.jwks;
    try {
      const jwks = await this.fetchJwks(teamDomain);
      this.cache = { jwks, fetchedAt: now };
      return jwks;
    } catch (e) {
      if (this.cache !== null) return this.cache.jwks; // 抓不到時沿用舊的公鑰，總比全部擋住好
      throw e;
    }
  }

  async verify(request: Request, config: Config): Promise<AccessResult> {
    const team = config.accessTeamDomain;
    const aud = config.accessAud;
    if (team === null || aud === null || !TEAM_DOMAIN.test(team)) {
      return { ok: false, status: 403, code: "config_missing" };
    }
    const token = request.headers.get("cf-access-jwt-assertion");
    if (token === null || token.trim() === "") return { ok: false, status: 403, code: "access_denied" };

    let jwks: JSONWebKeySet;
    try {
      jwks = await this.getJwks(team, false);
    } catch {
      return { ok: false, status: 503, code: "access_unavailable" };
    }

    const options = {
      issuer: team,
      audience: aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iss", "aud"],
      clockTolerance: 0,
      currentDate: new Date(this.now()),
    };

    const attempt = async (keys: JSONWebKeySet) => jwtVerify(token.trim(), createLocalJWKSet(keys), options);

    try {
      let verified;
      try {
        verified = await attempt(jwks);
      } catch (e) {
        if (!(e instanceof errors.JWKSNoMatchingKey)) throw e;
        // 沒見過的 kid：可能剛輪替，重抓一次（30 秒內最多一次）再試
        verified = await attempt(await this.getJwks(team, true));
      }
      const payload = verified.payload;
      const identity =
        typeof payload["email"] === "string" && payload["email"] !== ""
          ? payload["email"]
          : typeof payload.sub === "string" && payload.sub !== ""
            ? payload.sub
            : null;
      if (identity === null) return { ok: false, status: 403, code: "access_denied" };
      return { ok: true, identity };
    } catch (e) {
      if (e instanceof errors.JOSEError) return { ok: false, status: 403, code: "access_denied" };
      return { ok: false, status: 503, code: "access_unavailable" };
    }
  }
}
// 防護 5 結束
