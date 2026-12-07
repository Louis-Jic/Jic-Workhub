function punchDate(value) {
  if (value == null) return null;
  const date = typeof value.toDate === "function" ? value.toDate()
    : typeof value.seconds === "number" ? new Date(value.seconds * 1000 + (value.nanoseconds || 0) / 1e6)
      : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function analyzeAttendanceSequence(rows = []) {
  const entries = rows
    .map((row) => ({ row, at: punchDate(row.timestamp) }))
    .filter((entry) => entry.at)
    .sort((a, b) => a.at - b.at);
  let firstCheckIn = null;
  let lastCheckIn = null;
  let lastCheckOut = null;
  let openEntry = null;
  const workRanges = [];

  for (const entry of entries) {
    if (entry.row.type === "checkIn") {
      firstCheckIn ||= entry.row;
      lastCheckIn = entry.row;
      openEntry ||= entry;
    } else if (entry.row.type === "checkOut") {
      lastCheckOut = entry.row;
      if (openEntry && entry.at > openEntry.at) {
        workRanges.push({ start: openEntry.at, end: entry.at });
        openEntry = null;
      }
    }
  }

  return {
    orderedRows: entries.map((entry) => entry.row),
    firstCheckIn,
    lastCheckIn,
    lastCheckOut,
    finalCheckOut: openEntry ? null : lastCheckOut,
    unmatchedCheckIn: openEntry?.row || null,
    hasOpenCheckIn: Boolean(openEntry),
    workRanges
  };
}
