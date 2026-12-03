import { getFunctions, httpsCallable } from "firebase/functions";
import { auth } from "./firebase";

const functions = getFunctions(undefined, "us-central1");

export type CustomerPhotoSummary = {
  id: string;
  customerId: string;
  bookNumber: string;
  customerName: string;
  transactionId: string | null;
  transactionType: string | null;
  loanPrincipalAmount: number | null;
  uploadedAt: number | null;
};

export type GoogleDriveConnection = { connected: boolean; email: string };

function requireSession() {
  if (!auth.currentUser) throw new Error("Your session has expired. Sign in again to continue.");
}

export async function loadCustomerPhotoContext(customerId: string, bookNumber?: string) {
  requireSession();
  const call = httpsCallable<{ customerId: string; bookNumber?: string }, { customerId: string; customerName: string; bookNumber: string }>(functions, "getCustomerPhotoContext");
  return (await call({ customerId, bookNumber })).data;
}

export async function loadGoogleDriveConnection(): Promise<GoogleDriveConnection> {
  requireSession();
  const call = httpsCallable<void, GoogleDriveConnection>(functions, "getGoogleDriveConnection");
  return (await call()).data;
}

export async function beginGoogleDriveOAuth(customerId: string, returnUrl: string) {
  requireSession();
  const call = httpsCallable<{ customerId: string; returnUrl: string }, { authorizationUrl: string }>(functions, "beginGoogleDriveOAuth");
  return (await call({ customerId, returnUrl })).data.authorizationUrl;
}

export async function loadCustomerPhotos(customerId: string) {
  requireSession();
  const call = httpsCallable<{ customerId: string }, { photos: CustomerPhotoSummary[] }>(functions, "listCustomerPhotos");
  return (await call({ customerId })).data.photos;
}

export async function uploadCustomerPhoto(input: {
  customerId: string;
  bookNumber: string;
  transactionId?: string;
  idempotencyKey: string;
  imageBase64: string;
  capturedAt: number;
  consent: boolean;
}) {
  requireSession();
  const call = httpsCallable<typeof input, { photoId: string; uploadedAt: number }>(functions, "uploadCustomerPhoto", { timeout: 120000 });
  return (await call(input)).data;
}

export async function loadCustomerPhoto(photoId: string) {
  requireSession();
  const call = httpsCallable<{ photoId: string }, { mimeType: string; imageBase64: string; customerName: string; bookNumber: string; uploadedAt: number | null }>(functions, "getCustomerPhoto", { timeout: 60000 });
  return (await call({ photoId })).data;
}

export function photoErrorMessage(error: unknown) {
  const code = String((error as any)?.code ?? "");
  if (code.includes("unauthenticated")) return "Your sign-in expired. Sign in again to continue.";
  if (code.includes("permission-denied")) return "You do not have access to this customer's photo.";
  if (code.includes("not-found")) return "This customer or photo could not be found.";
  if (code.includes("failed-precondition")) return (error as any)?.message || "Photo service setup is incomplete.";
  if (code.includes("resource-exhausted")) return "The photo is too large. Retake it and try again.";
  if (code.includes("unavailable") || code.includes("deadline-exceeded")) return "Connection interrupted. Check your internet and try again.";
  return (error as any)?.message || "Photo request failed. Please try again.";
}
