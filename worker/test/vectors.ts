// 讀取與本機版（pytest）共用的測試向量：tests/vectors/*.json。
// 向量檔由 tests/vectors/generate_vectors.py 以本機版（Python）的實際輸出產生。

import { readFileSync } from "node:fs";
import type { SourceDoc } from "../src/schema";

const DIR = new URL("../../tests/vectors/", import.meta.url);

export interface VectorCase<I = any, E = any> {
  name: string;
  input: I;
  expected: E;
}

export function loadVectors<I = any, E = any>(name: string): VectorCase<I, E>[] {
  return JSON.parse(readFileSync(new URL(`${name}.json`, DIR), "utf-8")) as VectorCase<I, E>[];
}

export function loadTexts(): Record<string, any> {
  return JSON.parse(readFileSync(new URL("texts.json", DIR), "utf-8"));
}

export function docsMap(items: SourceDoc[]): Map<string, SourceDoc> {
  return new Map(items.map((d) => [d.id, d]));
}
