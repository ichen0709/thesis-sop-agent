// 每日計數的 Durable Object（SQLite 儲存）。邏輯都在 daily-count.ts；這裡只是接上 Workers 的執行環境，
// 所以 Node 裡的測試載入不了它，改由 wrangler deploy --dry-run 的打包測試確認它被打進去。
// 只有一個固定名稱的實例；用 RPC 呼叫，不走 HTTP。

import { DurableObject } from "cloudflare:workers";
import { type ConsumeResult, consumeDaily, ensureSchema } from "./daily-count";

export class DailyCounter extends DurableObject {
  constructor(ctx: ConstructorParameters<typeof DurableObject>[0], env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => ensureSchema(ctx.storage.sql));
  }

  consume(userKey: string, day: string, userLimit: number, globalLimit: number): ConsumeResult {
    return this.ctx.storage.transactionSync(() =>
      consumeDaily(this.ctx.storage.sql, day, userKey, { user: userLimit, global: globalLimit }),
    );
  }
}
