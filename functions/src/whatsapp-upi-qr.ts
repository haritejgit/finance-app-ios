import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { normalizeWhatsAppNumber } from "./whatsapp-upi-qr-validation";

const accessToken = defineSecret("WHATSAPP_ACCESS_TOKEN");
const phoneNumberId = defineSecret("WHATSAPP_PHONE_NUMBER_ID");
const GRAPH_VERSION = "v27.0";
const TEMPLATE_NAME = "upi_payment_qr";
const TEMPLATE_LANGUAGE = "en_US";

async function authorizedCustomer(uid: string, customerId: string) {
  const db = getFirestore();
  const snapshot = await db.collection("customers").doc(customerId).get();
  if (!snapshot.exists) throw new HttpsError("not-found", "Customer not found.");
  const customer = snapshot.data()!;
  const ownerId = String(customer.userId ?? "");
  if (!ownerId) throw new HttpsError("permission-denied", "Customer access is not configured.");
  if (ownerId !== uid) {
    const [profileSnap, nestedSnap] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("nestedAccounts").doc(uid).get(),
    ]);
    const profile = profileSnap.data();
    const nested = nestedSnap.data();
    const linkedOwner = profile?.role === "nested" && profile.active !== false && profile.parentUid === ownerId;
    const linkedNested = nestedSnap.exists && nested?.active !== false &&
      (nested?.ownerUid === ownerId || nested?.masterUserId === ownerId);
    if (!linkedOwner && !linkedNested) throw new HttpsError("permission-denied", "You cannot send to this customer.");
  }
  return customer;
}

async function graphRequest(url: string, token: string, body: BodyInit, json = false): Promise<Record<string, any>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) },
      body,
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new HttpsError("unavailable", "WhatsApp could not be reached. Check the chat before retrying.");
  }
  const result = await response.json().catch(() => null) as Record<string, any> | null;
  if (!response.ok || !result) {
    // Do not expose access tokens, customer details, or raw provider responses.
    if (response.status === 429) throw new HttpsError("resource-exhausted", "WhatsApp rate limit reached. Try again later.");
    throw new HttpsError("failed-precondition", "WhatsApp rejected the request. Check the Business API credentials and approved QR template.");
  }
  return result;
}

export const sendCustomerUpiQr = onCall({
  region: "us-central1", secrets: [accessToken, phoneNumberId], timeoutSeconds: 60, maxInstances: 10,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in again to send a UPI QR.");
  const customerId = request.data?.customerId;
  if (typeof customerId !== "string" || !customerId.trim() || customerId.length > 160 || customerId.includes("/")) {
    throw new HttpsError("invalid-argument", "Invalid customer ID.");
  }
  const customer = await authorizedCustomer(uid, customerId);
  const recipient = normalizeWhatsAppNumber(customer.phone);
  if (!recipient) throw new HttpsError("failed-precondition", "This customer needs a valid Indian mobile number.");
  const token = accessToken.value();
  const senderId = phoneNumberId.value();
  if (!token || !/^\d+$/.test(senderId)) throw new HttpsError("failed-precondition", "WhatsApp Business is not configured.");

  const base = `https://graph.facebook.com/${GRAPH_VERSION}/${senderId}`;
  const png = await readFile(join(__dirname, "..", "assets", "upi-payment-qr.png"));
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", "image/png");
  form.set("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "upi-payment-qr.png");
  const media = await graphRequest(`${base}/media`, token, form);
  if (typeof media.id !== "string") throw new HttpsError("internal", "WhatsApp did not return a QR media ID.");
  const message = await graphRequest(`${base}/messages`, token, JSON.stringify({
    messaging_product: "whatsapp", to: recipient, type: "template",
    template: {
      name: TEMPLATE_NAME, language: { code: TEMPLATE_LANGUAGE },
      components: [{ type: "header", parameters: [{ type: "image", image: { id: media.id } }] }],
    },
  }), true);
  const messageId = message.messages?.[0]?.id;
  if (typeof messageId !== "string") throw new HttpsError("internal", "WhatsApp did not confirm the message. Check the chat before retrying.");
  // The API accepting a message does not establish delivery to the recipient.
  await getFirestore().collection("_whatsappUpiSends").add({
    uid, customerId, messageId, acceptedAt: FieldValue.serverTimestamp(),
  }).catch(() => undefined);
  return { messageId };
});
