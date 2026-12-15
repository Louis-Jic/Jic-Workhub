export function normalizeStartDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}

export function isBeforeStartDate(date, startDate) {
  const normalized = normalizeStartDate(startDate);
  return normalized !== "" && normalizeStartDate(date) !== "" && date < normalized;
}
