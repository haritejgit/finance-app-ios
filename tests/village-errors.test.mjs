import test from "node:test";
import assert from "node:assert/strict";
import { getVillageLoadMessage, isRetryableVillageError } from "../src/village-errors.ts";

test("village errors explain permission, session, index, timeout, offline, and server failures", () => {
  assert.match(getVillageLoadMessage({ code: "permission-denied" }, false), /permission/);
  assert.match(getVillageLoadMessage({ code: "unauthenticated" }, false), /session expired/);
  assert.match(getVillageLoadMessage({ code: "failed-precondition", message: "query requires an index" }, false), /missing an index/);
  assert.match(getVillageLoadMessage({ code: "village-timeout" }, false), /timed out/);
  assert.match(getVillageLoadMessage({ code: "unavailable" }, true), /offline/);
  assert.match(getVillageLoadMessage({ status: 503 }, false), /server is having trouble/);
  assert.match(getVillageLoadMessage({ message: "CORS policy denied" }, false), /cross-origin/);
});

test("only transient Firestore failures are retried automatically", () => {
  assert.equal(isRetryableVillageError({ code: "unavailable" }), true);
  assert.equal(isRetryableVillageError({ code: "deadline-exceeded" }), true);
  assert.equal(isRetryableVillageError({ code: "permission-denied" }), false);
  assert.equal(isRetryableVillageError({ code: "failed-precondition" }), false);
});
