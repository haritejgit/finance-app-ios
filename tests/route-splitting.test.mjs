import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const appConfig = JSON.parse(await readFile(new URL("../app.json", import.meta.url), "utf8"));

test("Expo Router splits web routes without changing native route loading", () => {
  assert.deepEqual(appConfig.expo.extra.router.asyncRoutes, { web: true, default: false });
});
