// 次數限制（Workers Rate Limiting binding）。
//
// 重要：這個 binding 是「近似」的。計數器以 Cloudflare 資料中心為單位各自計算，更新在背景同步，
// 所以短時間內可能略微超過上限，不同資料中心的計數也不會相加。它是煞車，不是精確計量；
// 真正的硬上限是 Google 的免費額度。key 不用 IP（官方建議不要用，因為很多人可能共用）。

import type { Env } from "./env";

export type RateLimitResult = "ok" | "limited" | "unconfigured" | "error";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 每位使用者先、全站後。使用者的 key 是識別（信箱）的 SHA-256，不把原始信箱交給限制器。
 * 任何一個 binding 不存在都視為設定缺漏（寧可擋住，也不要無限制）。
 */
export async function checkRateLimit(env: Env, identity: string): Promise<RateLimitResult> {
  const user = env.USER_LIMITER;
  const global = env.GLOBAL_LIMITER;
  if (user === undefined || global === undefined) return "unconfigured";
  try {
    const userKey = await sha256Hex(identity.toLowerCase());
    if (!(await user.limit({ key: userKey })).success) return "limited";
    if (!(await global.limit({ key: "global" })).success) return "limited";
    return "ok";
  } catch {
    return "error";
  }
}
