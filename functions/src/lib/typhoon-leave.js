"use strict";

const { effectiveWorkEnd, isRestDay, taipeiDateTime, todayKeyTaipei } = require("../core");
const { normalizeWorkRegion } = require("./work-regions");

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOUR_MS = 3_600_000;

function asDate(value) {
  return value?.toDate ? value.toDate() : new Date(value ?? NaN);
}

function leaveHoursOnDate(leave, user, settings, date) {
  if (!ISO_DATE.test(date) || isRestDay(date, settings)) return 0;
  const start = asDate(leave.startTime);
  const end = asDate(leave.endTime);
  const shifts = Array.isArray(settings.workShifts) ? settings.workShifts : [];
  const assignedShift = shifts.find((shift) => shift.id === user.defaultShiftId) || shifts[0] || settings;
  const workStart = CLOCK_TIME.test(leave.workStart) ? leave.workStart : assignedShift.workStart || "09:00";
  const workEnd = CLOCK_TIME.test(leave.workEnd) ? leave.workEnd : assignedShift.workEnd || "18:00";
  if (workEnd <= workStart) return 0;
  const closureEnd = effectiveWorkEnd(date, { workEnd }, settings);
  const startMs = Math.max(start.getTime(), taipeiDateTime(date, workStart).getTime());
  const endMs = Math.min(end.getTime(), taipeiDateTime(date, closureEnd < workEnd ? closureEnd : workEnd).getTime());
  if (!(endMs > startMs)) return 0;
  const lunchStart = taipeiDateTime(date, settings.lunchStart || "12:00").getTime();
  const lunchEnd = taipeiDateTime(date, settings.lunchEnd || "13:00").getTime();
  const lunchMs = Math.max(0, Math.min(endMs, lunchEnd) - Math.max(startMs, lunchStart));
  return Math.min((endMs - startMs - lunchMs) / HOUR_MS, Number(settings.standardHours || 8));
}

function typhoonLeaveDateHours(leave, user, settings, { anyRegion = false } = {}) {
  const region = normalizeWorkRegion(user.workRegion);
  const rows = Array.isArray(settings.typhoonDays) ? settings.typhoonDays : [];
  const dates = new Set(rows
    .filter((row) => Array.isArray(row?.regions) && row.regions.length
      && (anyRegion || (region && row.regions.includes(region))))
    .map((row) => row.date));
  return [...dates].sort()
    .map((date) => ({ date, hours: leaveHoursOnDate(leave, user, settings, date) }))
    .filter(({ hours }) => hours > 0);
}

function payableLeaveHours(leave, user, settings, excludedDates) {
  const firstDay = todayKeyTaipei(asDate(leave.startTime));
  const lastDay = todayKeyTaipei(asDate(leave.endTime));
  const cursor = new Date(`${firstDay}T00:00:00Z`);
  const last = new Date(`${lastDay}T00:00:00Z`);
  if (last - cursor > 366 * 86_400_000) return null;
  const excluded = new Set(excludedDates);
  let hours = 0;
  while (cursor <= last) {
    const date = cursor.toISOString().slice(0, 10);
    if (!excluded.has(date)) hours += leaveHoursOnDate(leave, user, settings, date);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return Number(hours.toFixed(2));
}

module.exports = { leaveHoursOnDate, payableLeaveHours, typhoonLeaveDateHours };
