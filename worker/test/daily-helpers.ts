// 每日計數的測試用輔助：用 Node 內建的 SQLite（node:sqlite）當 SQL 後端，跑真正的 consumeDaily，
// 再包成跟 Durable Object binding 一樣的形狀。測試替身只存在於測試，正式程式碼沒有切換開關。

import { createRequire } from "node:module";
import type { ConsumeResult, DailyCounterNamespace, DailyLimits, SqlRunner } from "../src/daily-count";
import { consumeDaily, ensureSchema } from "../src/daily-count";

const require = createRequire(import.meta.url);

type Row = Record<string, unknown>;
interface Database {
  prepare(sql: string): { all(...args: (string | number)[]): Row[]; run(...args: (string | number)[]): unknown };
}

/** 記憶體中的 SQLite，介面和 Durable Object 的 ctx.storage.sql 一樣。 */
export function memorySql(): { sql: SqlRunner; rows(): Row[] } {
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database };
  const db = new DatabaseSync(":memory:");
  const sql: SqlRunner = {
    exec(query, ...bindings) {
      const rows = /^\s*SELECT/i.test(query) ? db.prepare(query).all(...bindings) : (db.prepare(query).run(...bindings), []);
      return { toArray: () => rows };
    },
  };
  ensureSchema(sql);
  return { sql, rows: () => db.prepare("SELECT day, k, n FROM daily ORDER BY day, k").all().map((r) => ({ ...r })) };
}

export interface FakeCounter extends DailyCounterNamespace {
  /** 儲存的所有列（day、k、n）。 */
  rows(): Row[];
  calls: { userKey: string; day: string; userLimit: number; globalLimit: number }[];
}

/** 跟 Durable Object binding 一樣的形狀；第一次呼叫時才建立資料庫。 */
export function fakeCounter(options: { fail?: boolean } = {}): FakeCounter {
  let db: ReturnType<typeof memorySql> | undefined;
  const calls: FakeCounter["calls"] = [];
  const get = () => (db ??= memorySql());
  return {
    calls,
    rows: () => get().rows(),
    idFromName: () => ({}),
    get: () => ({
      async consume(userKey: string, day: string, userLimit: number, globalLimit: number): Promise<ConsumeResult> {
        if (options.fail) throw new Error("計數器壞了：secret-internal-detail");
        calls.push({ userKey, day, userLimit, globalLimit });
        const limits: DailyLimits = { user: userLimit, global: globalLimit };
        return consumeDaily(get().sql, day, userKey, limits);
      },
    }),
  };
}

/** 測試用的鹽值（假值，不是任何真實設定）。 */
export const TEST_SALT = "test-salt-0123456789abcdef";
