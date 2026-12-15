"use strict";

const { effectiveWorkEnd, findTyphoonDay, isRestDay, taipeiDateTime, todayKeyTaipei } = require("../core");
const { isBeforeStartDate } = require("./employment");

function recentDates(now, days = 31) {
  const today = todayKeyTaipei(now);
  return Array.from({ length: days }, (_, index) => {
    const day = new Date(`${today}T12:00:00+08:00`);
    day.setUTCDate(day.getUTCDate() - index);
    return todayKeyTaipei(day);
  });
}

function attendanceState(rows) {
  let invalidCount = 0;
  const ordered = rows.filter((row) => ["checkIn", "checkOut"].includes(row.type)).flatMap((row) => {
    const timestamp = row.timestamp?.toDate ? row.timestamp.toDate() : new Date(row.timestamp);
    if (!row.timestamp || Number.isNaN(timestamp.getTime())) {
      invalidCount += 1;
      return [];
    }
    return [{ ...row, timestamp }];
  }).sort((a, b) => a.timestamp - b.timestamp || String(a.id || "").localeCompare(String(b.id || "")));
  const lastPunch = ordered.at(-1) || null;
  return {
    ordered,
    invalidCount,
    firstIn: ordered.find((row) => row.type === "checkIn") || null,
    lastPunch,
    openCheckIn: lastPunch?.type === "checkIn" ? lastPunch : null,
    lastCompletedOut: [...ordered].reverse().find((row) => row.type === "checkOut") || null
  };
}

function validateCorrectionInsertion(rows, { date, time, type, now = new Date() }) {
  const invalid = (message, code = "failed-precondition") => ({ valid: false, code, message });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time || "")
    || !["checkIn", "checkOut"].includes(type)) {
    return invalid("請填寫有效日期、實際時間及打卡類型。", "invalid-argument");
  }
  const timestamp = taipeiDateTime(date, time);
  if (Number.isNaN(timestamp.getTime()) || todayKeyTaipei(timestamp) !== date || timestamp > now) {
    return invalid("補登必須使用有效且不晚於現在的實際日期與時間。", "invalid-argument");
  }
  const state = attendanceState(rows);
  if (state.invalidCount) return invalid("當日有無效的打卡時間，請先確認原始紀錄。");
  if (state.ordered.some((row) => row.timestamp.getTime() === timestamp.getTime())) {
    return invalid("這個實際時間已有打卡紀錄，不能重複補登。");
  }
  const nextIndex = state.ordered.findIndex((row) => row.timestamp > timestamp);
  const previous = nextIndex === -1 ? state.lastPunch : state.ordered[nextIndex - 1] || null;
  const next = nextIndex === -1 ? null : state.ordered[nextIndex];
  if (type === "checkOut" && (previous?.type !== "checkIn" || (next && next.type !== "checkIn"))) {
    return invalid("實際離開時間必須晚於未配對的簽到，且不能與既有簽退重複。");
  }
  if (type === "checkIn" && ((previous && previous.type !== "checkOut") || (next && next.type !== "checkOut"))) {
    return invalid("實際到達時間必須位於有效的簽到缺口，不能與既有簽到重複。");
  }
  return { valid: true, timestamp, previous, next };
}

function validateReasonOnlyException(rows, { date, type, now = new Date() }) {
  const invalid = (message, code = "failed-precondition") => ({ valid: false, code, message });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !["checkIn", "checkOut"].includes(type)) {
    return invalid("請選擇有效的日期與漏打卡類型。", "invalid-argument");
  }
  const dayStart = taipeiDateTime(date, "00:00");
  if (Number.isNaN(dayStart.getTime()) || todayKeyTaipei(dayStart) !== date || dayStart > now) {
    return invalid("請選擇有效且不晚於今天的日期。", "invalid-argument");
  }
  const state = attendanceState(rows);
  if (state.invalidCount) return invalid("當日有無效的打卡時間，請先確認原始紀錄。");
  if (type === "checkIn" && state.firstIn) return invalid("該日期已有簽到紀錄，請重新載入。");
  if (type === "checkOut" && !state.openCheckIn) return invalid("該日期沒有未簽退的簽到，請重新載入。");
  return { valid: true, openCheckIn: state.openCheckIn };
}

function selectMissingAttendanceCandidates({ dates, now, employee, settings, shift, attendance, leaves, leaveCoversShift }) {
  return dates.flatMap((date) => {
    if (isBeforeStartDate(date, employee.startDate)) return [];
    const regionalTyphoonDay = findTyphoonDay(date, settings.typhoonDays, employee.workRegion);
    if (!regionalTyphoonDay && isRestDay(date, settings)) return [];
    const dayRows = attendance.filter((row) => row.date === date);
    const state = attendanceState(dayRows);
    if (state.invalidCount) return [];
    const hasCheckIn = Boolean(state.firstIn);
    const workEnd = effectiveWorkEnd(date, shift, settings);
    if (state.openCheckIn) {
      const dueAt = new Date(taipeiDateTime(date, workEnd).getTime() + Number(settings.punchWindowMinutes || 13) * 60000);
      return now >= dueAt ? [{ date, missingType: "checkOut", shiftName: shift.name, workStart: shift.workStart, workEnd }] : [];
    }
    if (regionalTyphoonDay) return [];
    const dueAt = new Date(taipeiDateTime(date, shift.workStart).getTime() + Number(settings.lateGraceMinutes || 0) * 60000);
    return !hasCheckIn && now >= dueAt && !leaveCoversShift(leaves, employee.id, date, shift)
      ? [{ date, missingType: "checkIn", shiftName: shift.name, workStart: shift.workStart, workEnd }]
      : [];
  });
}

function validCheckoutCorrectionTime(rows, date, time) {
  const state = attendanceState(rows);
  const validation = validateCorrectionInsertion(rows, { date, time, type: "checkOut" });
  return Boolean(state.openCheckIn && validation.valid
    && validation.previous?.timestamp.getTime() === state.openCheckIn.timestamp.getTime());
}

module.exports = { attendanceState, recentDates, selectMissingAttendanceCandidates, validateCorrectionInsertion, validateReasonOnlyException, validCheckoutCorrectionTime };
