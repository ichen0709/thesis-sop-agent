// "cloudflare:workers" 只存在於 Workers 執行環境（打包時由 wrangler 提供），Node 與 tsc 都沒有它。
// 專案不引入 @cloudflare/workers-types，所以這裡只宣告每日計數的 Durable Object 用到的最小部分。

declare module "cloudflare:workers" {
  export interface SqlStorageCursor {
    toArray(): Record<string, unknown>[];
  }
  export interface DurableObjectStorage {
    sql: { exec(query: string, ...bindings: (string | number)[]): SqlStorageCursor };
    transactionSync<T>(closure: () => T): T;
  }
  export interface DurableObjectState {
    storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  }
  export class DurableObject<Env = unknown> {
    constructor(ctx: DurableObjectState, env: Env);
    protected ctx: DurableObjectState;
    protected env: Env;
  }
}
