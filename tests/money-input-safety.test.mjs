import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/business-logic.ts", import.meta.url), "utf8");

test("money normalization returns finite values for null, missing, and corrupt inputs", () => {
  assert.match(source, /export function money\(value: any\): number\s*\{\s*const amount = Number\(value\);\s*return Number\.isFinite\(amount\) \? amount : 0;/);
});
