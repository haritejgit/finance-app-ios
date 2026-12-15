/** Parse the date forms written by the app without relying on WebKit's legacy parsing. */
export function parseSafariDateMillis(value: unknown): number {
  const raw = String(value ?? "").trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]) - 1;
    const day = Number(dateOnly[3]);
    const localDate = new Date(year, month, day);
    if (localDate.getFullYear() !== year || localDate.getMonth() !== month || localDate.getDate() !== day) return 0;
    return localDate.getTime();
  }

  const legacyDateTime = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i.exec(raw);
  const normalized = legacyDateTime
    ? `${legacyDateTime[1]}T${legacyDateTime[2]}${legacyDateTime[3] ?? ""}`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}
