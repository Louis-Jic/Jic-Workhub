export function exceptionRequiresActualTime(category) {
  return category !== "leave_pending";
}

// Scheduled times and times mentioned in a reason are references, not actual punches.
export function explicitCorrectionTime(row) {
  const time = String(row?.requestedTime || "").trim();
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : "";
}
