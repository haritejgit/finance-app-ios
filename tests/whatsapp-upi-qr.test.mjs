import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { normalizeWhatsAppNumber } from "../functions/src/whatsapp-upi-qr-validation.ts";
import { UPI_PAYMENT_URI } from "../functions/src/upi-qr-image.ts";

test("normalizes Indian mobile numbers for WhatsApp", () => {
  for (const value of ["9876543210", "+91 98765 43210", "09876543210"]) {
    assert.equal(normalizeWhatsAppNumber(value), "919876543210");
  }
  for (const value of [null, "", "1234567890", "+1 9876543210", "98765"]) {
    assert.equal(normalizeWhatsAppNumber(value), null);
  }
});

test("payment URI has the requested payee and no fixed amount", async () => {
  const uri = new URL(UPI_PAYMENT_URI);
  assert.equal(uri.searchParams.get("pa"), "7032354284-2@ybl");
  assert.equal(uri.searchParams.has("am"), false);
  const png = await readFile(new URL("../functions/assets/upi-payment-qr.png", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});
