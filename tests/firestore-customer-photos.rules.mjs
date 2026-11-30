import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { assertFails, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let testEnv;

before(async () => {
  const rules = await readFile(resolve(root, "firestore.rules"), "utf8");
  testEnv = await initializeTestEnvironment({ projectId: "demo-customer-photos-rules", firestore: { rules } });
});

after(async () => { await testEnv?.cleanup(); });

test("customer photo metadata and recovery records are callable-only", async () => {
  const ownerDb = testEnv.authenticatedContext("owner-a").firestore();
  const otherDb = testEnv.authenticatedContext("owner-b").firestore();
  const anonymousDb = testEnv.unauthenticatedContext().firestore();
  const photo = { ownerId: "owner-a", customerId: "customer-a", googleDriveFileId: "private-drive-id" };
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "customer_photos", "photo-a"), photo);
    await setDoc(doc(context.firestore(), "customer_photo_uploads", "upload-a"), { status: "complete" });
    await setDoc(doc(context.firestore(), "customer_photo_audit", "audit-a"), { event: "photo_view" });
    await setDoc(doc(context.firestore(), "google_drive_integrations", "owner-a"), { googleEmail: "agent@example.test", secretId: "customer-drive-private" });
    await setDoc(doc(context.firestore(), "google_drive_oauth_states", "random-state"), { uid: "owner-a", expiresAt: Date.now() + 60000 });
  });

  for (const db of [ownerDb, otherDb, anonymousDb]) {
    await assertFails(getDoc(doc(db, "customer_photos", "photo-a")));
    await assertFails(setDoc(doc(db, "customer_photos", "forged"), photo));
    await assertFails(getDoc(doc(db, "customer_photo_uploads", "upload-a")));
    await assertFails(setDoc(doc(db, "customer_photo_audit", "forged"), { event: "photo_view" }));
    await assertFails(getDoc(doc(db, "google_drive_integrations", "owner-a")));
    await assertFails(setDoc(doc(db, "google_drive_integrations", "forged"), { googleEmail: "attacker@example.test" }));
    await assertFails(getDoc(doc(db, "google_drive_oauth_states", "random-state")));
    await assertFails(setDoc(doc(db, "google_drive_oauth_states", "forged"), { uid: "owner-b", state: "forged" }));
  }
});
