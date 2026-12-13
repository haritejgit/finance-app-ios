import { auth, db } from "./firebase";

const recentErrors = new Map<string, number>();
const DEDUPE_WINDOW_MS = 60_000;

/**
 * Record only a short error category in the existing owner-private debug log.
 * Raw messages and stacks are intentionally kept in the local console only so
 * customer details, money values, and route parameters are not uploaded.
 */
export function reportAppError(error: unknown, scope: string): void {
  console.error(`[App error: ${scope}]`, error);

  const userUid = auth.currentUser?.uid;
  if (!userUid) return;

  const errorName = error instanceof Error ? error.name : "UnknownError";
  const safeScope = scope.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "app";
  const safeName = errorName.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "Error";
  const message = `client-error:${safeScope}:${safeName}`;
  const now = Date.now();
  const previousTime = recentErrors.get(message) ?? 0;
  if (now - previousTime < DEDUPE_WINDOW_MS) return;
  recentErrors.set(message, now);

  if (recentErrors.size > 100) {
    for (const [key, timestamp] of recentErrors) {
      if (now - timestamp >= DEDUPE_WINDOW_MS) recentErrors.delete(key);
    }
  }

  void import("firebase/firestore")
    .then(({ addDoc, collection }) =>
      addDoc(collection(db, "debugLogs"), { timestamp: now, userUid, message })
    )
    .catch(() => {
      // Logging is best effort and must never interrupt app recovery.
    });

  if (process.env.EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID) {
    void Promise.all([import("firebase/app"), import("firebase/analytics")])
      .then(async ([{ getApp }, { getAnalytics, isSupported, logEvent }]) => {
        if (!(await isSupported())) return;
        logEvent(getAnalytics(getApp()), "exception", {
          description: message,
          fatal: false,
        });
      })
      .catch(() => {
        // Analytics may be unavailable in unsupported browsers or strict privacy modes.
      });
  }
}
