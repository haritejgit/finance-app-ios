import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/error-logging.ts", import.meta.url), "utf8");
const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");

test("client crash logs match the restricted debugLogs schema and omit raw error details", () => {
  assert.match(source, /timestamp: now, userUid, message/);
  assert.match(source, /client-error:/);
  assert.match(rules, /keys\(\)\.hasOnly\(\['timestamp', 'userUid', 'message'\]\)/);
  assert.doesNotMatch(source, /error\.stack|error\.message/);
});

test("Firebase Analytics logs only the sanitized error category when configured", () => {
  assert.match(source, /EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID/);
  assert.match(source, /logEvent\(getAnalytics\(getApp\(\)\), "exception"/);
  assert.match(source, /description: message/);
  assert.doesNotMatch(source, /description: error/);
});
