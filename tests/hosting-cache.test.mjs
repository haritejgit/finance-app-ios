import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const firebaseConfig = JSON.parse(
  await readFile(new URL("../firebase.json", import.meta.url), "utf8")
);

test("Firebase Hosting keeps the app shell fresh and immutable Expo assets cached", () => {
  const hosting = firebaseConfig.hosting[0];
  const headerRules = hosting.headers;
  const indexRule = headerRules.find((rule) => rule.source === "/index.html");
  const immutableRule = headerRules.find((rule) => rule.source === "**/_expo/static/**");

  assert.ok(indexRule, "expected a cache rule for the app shell");
  assert.match(JSON.stringify(indexRule.headers), /no-cache/);
  assert.ok(immutableRule, "expected a cache rule for hashed Expo assets");
  assert.match(JSON.stringify(immutableRule.headers), /max-age=31536000, immutable/);
  assert.deepEqual(hosting.rewrites, [{ source: "**", destination: "/index.html" }]);
});
