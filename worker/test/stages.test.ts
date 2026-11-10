import { describe, expect, it } from "vitest";
import { StagesError, parseStagesText } from "../src/stages";
import { loadVectors } from "./vectors";

describe("parseStagesText（共用向量）", () => {
  for (const c of loadVectors<{ text: string | null }, { names?: string[]; placeholder?: boolean; error?: string }>(
    "stages",
  )) {
    it(c.name, () => {
      if (c.expected.error !== undefined) {
        expect(() => parseStagesText(c.input.text)).toThrow(StagesError);
        expect(() => parseStagesText(c.input.text)).toThrow(c.expected.error);
      } else {
        expect(parseStagesText(c.input.text)).toStrictEqual(c.expected);
      }
    });
  }
});
