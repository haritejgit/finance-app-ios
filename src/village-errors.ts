export type VillageLoadFailure = Error & { code?: string; status?: number };

export function getVillageLoadMessage(error: unknown, isOffline = typeof navigator !== "undefined" && navigator.onLine === false): string {
  const failure = error as VillageLoadFailure | null;
  const code = String(failure?.code ?? "").replace(/^firestore\//, "");
  const message = String(failure?.message ?? "").toLowerCase();
  const status = Number(failure?.status ?? 0);
  if (isOffline) return "You’re offline. Reconnect to refresh village data.";
  if (code === "permission-denied" || status === 403) return "You don’t have permission to view these villages. Check the signed-in account.";
  if (code === "unauthenticated" || status === 401) return "Your session expired. Sign in again, then retry.";
  if (code === "failed-precondition" && (message.includes("index") || message.includes("query requires"))) {
    return "Firestore is missing an index required by this query. Contact support with the error details.";
  }
  if (code === "failed-precondition") return "Firestore could not run this query because its preconditions were not met.";
  if (code === "deadline-exceeded" || code === "village-timeout") return "The village request timed out. Try again.";
  if (message.includes("cors") || message.includes("cross-origin")) return "The village request was blocked by the server’s cross-origin settings. Contact support.";
  if (status >= 500 || code === "internal") return "The server is having trouble loading village data. Try again shortly.";
  if (["unavailable", "network-request-failed", "webchannel-connection"].includes(code)) {
    return "Village data is temporarily unavailable. Check your connection or try again shortly.";
  }
  return "Villages could not be loaded because the server returned an error. Try again shortly.";
}

export function isRetryableVillageError(error: unknown): boolean {
  const code = String((error as VillageLoadFailure | null)?.code ?? "").replace(/^firestore\//, "");
  return ["unavailable", "deadline-exceeded", "aborted", "internal", "network-request-failed"].includes(code);
}
