import { getFunctions, httpsCallable } from "firebase/functions";
import { auth } from "./firebase";
import { showToast } from "./notify";

const pending = new Set<string>();

export async function sendCustomerUpiQr(customerId: string): Promise<void> {
  if (!auth.currentUser) throw new Error("Sign in again to send a UPI QR.");
  if (pending.has(customerId)) throw new Error("A QR send is already in progress.");
  pending.add(customerId);
  try {
    const send = httpsCallable<{ customerId: string }, { messageId: string }>(
      getFunctions(undefined, "us-central1"), "sendCustomerUpiQr", { timeout: 65000 },
    );
    await send({ customerId });
  } finally {
    pending.delete(customerId);
  }
}

export function upiQrErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message && !error.message.includes("internal")) return error.message;
  return "Could not send the QR. Check WhatsApp Business configuration and try again.";
}

export function sendUpiQrWithFeedback(customerId: string): void {
  void sendCustomerUpiQr(customerId).then(() => {
    showToast("success", "QR submitted", "WhatsApp accepted the payment QR message.");
  }).catch((error: unknown) => {
    showToast("error", "QR send failed", upiQrErrorMessage(error));
  });
}
