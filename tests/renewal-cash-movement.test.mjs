import test from "node:test";
import assert from "node:assert/strict";
import { getRenewalCashMovement } from "../src/business-logic.ts";

test("renewal settlement reduces the external cash advanced", () => {
  assert.deepEqual(getRenewalCashMovement(14_700, 10_000), {
    collected: 0,
    distributed: 4_700,
  });
});

test("renewal settlement above the new advance is recorded as cash collected", () => {
  assert.deepEqual(getRenewalCashMovement(8_000, 12_000), {
    collected: 4_000,
    distributed: 0,
  });
});
