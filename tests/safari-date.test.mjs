import test from "node:test";
import assert from "node:assert/strict";
import { parseSafariDateMillis } from "../src/safari-date.ts";

test("Safari date parser normalizes legacy local date-time strings", () => {
  const expected = new Date(2026, 2, 15, 18, 30, 45).getTime();
  assert.equal(parseSafariDateMillis("2026-03-15 18:30:45"), expected);
});

test("date-only strings use the local calendar date and reject invalid dates", () => {
  assert.equal(parseSafariDateMillis("2026-03-15"), new Date(2026, 2, 15).getTime());
  assert.equal(parseSafariDateMillis("2026-02-30"), 0);
});

test("ISO timestamps with an explicit timezone retain their instant", () => {
  assert.equal(
    parseSafariDateMillis("2026-03-15 18:30:45+05:30"),
    Date.parse("2026-03-15T18:30:45+05:30")
  );
  assert.equal(parseSafariDateMillis("not a date"), 0);
});
