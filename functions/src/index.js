"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createSecurityRuntime } = require("./lib/security-runtime");
const { createAdminHandlers } = require("./lib/admin-service");
const { isBeforeStartDate, isCalendarDate } = require("./lib/employment");
const { normalizeWorkRegion } = require("./lib/work-regions");
const { attendanceState, recentDates, selectMissingAttendanceCandidates, validateCorrectionInsertion, validateReasonOnlyException, validCheckoutCorrectionTime } = require("./lib/missing-attendance");
const {
  canPunchOutsideWindow,
  calculateWorkHours,
  decideLocation,
  effectiveWorkEnd,
  earliestCheckInsByUserDate,
  findTyphoonDay,
  taipeiDateTime,
  todayKeyTaipei,
  workingMinutesBetween
} = require("./core");

initializeApp();
const db = getFirestore();
const {
  audit,
  callable,
  cleanText,
  profileFor,
  requireAdmin,
  requireReviewer,
  timestampDate
} = createSecurityRuntime(db);
const adminHandlers = createAdminHandlers({
  db,
  audit,
  cleanText,
  profileFor,
  requireAdmin,
  requireReviewer,
  rebuildAttendanceDaily,
  rebuildPunchGuard
});

exports.createEmployeeAccount = callable(adminHandlers.createEmployeeAccount);
exports.updateEmployee = callable(adminHandlers.updateEmployee);
exports.previewEmployeeImport = callable(adminHandlers.previewEmployeeImport);
exports.saveEmployeeImport = callable(adminHandlers.saveEmployeeImport);
exports.reviewHrRequest = callable(adminHandlers.reviewHrRequest);
exports.recalculateOvertimeRequest = callable(adminHandlers.recalculateOvertimeRequest);
exports.voidApprovedLeave = callable(adminHandlers.voidApprovedLeave);
exports.previewTyphoonLeaveRefund = callable(adminHandlers.previewTyphoonLeaveRefund);
exports.refundTyphoonLeave = callable(adminHandlers.refundTyphoonLeave);
exports.voidApprovedOvertime = callable(adminHandlers.voidApprovedOvertime);
exports.saveWorkSettings = callable(adminHandlers.saveWorkSettings);
exports.getAnnualCalendar = callable(adminHandlers.getAnnualCalendar);
exports.saveAnnualCalendar = callable(adminHandlers.saveAnnualCalendar);
exports.previewTaiwanHolidayImport = callable(adminHandlers.previewTaiwanHolidayImport);
exports.saveTaiwanHolidayImport = callable(adminHandlers.saveTaiwanHolidayImport);
exports.saveCompanyEvent = callable(adminHandlers.saveCompanyEvent);
exports.deleteCompanyEvent = callable(adminHandlers.deleteCompanyEvent);
exports.deleteAttendanceRecord = callable(adminHandlers.deleteAttendanceRecord);

exports.getEmployeeDirectory = callable(async function getEmployeeDirectory(request) {
  const viewer = await profileFor(request.auth.uid);
  const users = await db.collection("users").get();
  const employees = users.docs
    .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }))
    .filter((employee) => employee.isActive !== false && employee.id !== viewer.id)
    .filter((employee) => !viewer.department || employee.department === viewer.department)
    .map((employee) => ({
      id: employee.id,
      name: cleanText(employee.name, 100),
      department: cleanText(employee.department, 100)
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  return { employees };
});

exports.getCompanyEvents = callable(async function getCompanyEvents(request) {
  const admin = await profileFor(request.auth.uid);
  requireAdmin(admin);
  const requestedYear = cleanText(request.data?.year, 4);
  const year = /^\d{4}$/.test(requestedYear) ? requestedYear : "";
  const yearStart = year ? `${year}-01-01` : "";
  const yearEnd = year ? `${year}-12-31` : "";
  const snap = await db.collection("companyEvents").get();
  return {
    companyEvents: snap.docs
      .map(publicCompanyEvent)
      .filter((event) => event.title && event.startDate && event.endDate)
      .filter((event) => !year || (event.startDate <= yearEnd && event.endDate >= yearStart))
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title, "zh-Hant"))
  };
});

exports.getTeamCalendar = callable(async function getTeamCalendar(request) {
  const viewer = await profileFor(request.auth.uid);
  const workRegion = normalizeWorkRegion(viewer.workRegion);
  const [leaveSnap, attendanceSnap, settingsSnap, companyEventSnap, annualCalendarSnap] = await Promise.all([
    db.collection("leaveRequests").where("status", "==", "approved").get(),
    db.collection("attendance").where("type", "==", "checkIn").get(),
    db.doc("workSettings/default").get(),
    db.collection("companyEvents").get(),
    db.collection("calendarYears").get()
  ]);
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const toIso = (value) => {
    const date = timestampDate(value);
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  };
  const leaves = leaveSnap.docs
    .map((docSnap) => docSnap.data())
    .map((leave) => ({
      userId: cleanText(leave.userId, 128),
      userName: cleanText(leave.userName, 100),
      department: cleanText(leave.department, 100),
      leaveType: cleanText(leave.leaveType, 50),
      startTime: toIso(leave.startTime),
      endTime: toIso(leave.endTime),
      hours: Math.max(0, Number(leave.hours) || 0)
    }))
    .filter((leave) => leave.startTime && leave.endTime);
  const lateRecords = earliestCheckInsByUserDate(attendanceSnap.docs
    .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() })))
    .map((record) => ({
      id: cleanText(record.id, 128),
      userId: cleanText(record.userId, 128),
      userName: cleanText(record.userName, 100),
      department: cleanText(record.department, 100),
      date: cleanText(record.date, 10),
      shiftName: cleanText(record.shiftName, 100),
      workStart: cleanText(record.workStart, 5),
      timestamp: toIso(record.timestamp),
      lateGraceMinutes: Number.isFinite(Number(record.lateGraceMinutes))
        ? Number(record.lateGraceMinutes)
        : Number(settings.lateGraceMinutes || 0),
      graceSource: Number.isFinite(Number(record.lateGraceMinutes)) ? "record" : "current_settings",
      source: cleanText(record.source, 80),
      locationDecision: cleanText(record.locationDecision, 80),
      manualCorrection: record.manualCorrection === true,
      correctionReason: cleanText(record.correctionReason, 500),
      correctedByName: cleanText(record.correctedByName, 100)
    }))
    .filter((record) => record.timestamp);
  const companyEvents = companyEventSnap.docs
    .map(publicCompanyEvent)
    .filter((event) => event.isActive !== false)
    .filter((event) => event.title && /^\d{4}-\d{2}-\d{2}$/.test(event.startDate)
      && /^\d{4}-\d{2}-\d{2}$/.test(event.endDate));
  const calendarDays = annualCalendarSnap.docs
    .flatMap((docSnap) => Array.isArray(docSnap.data()?.days) ? docSnap.data().days : [])
    .map((item) => ({
      date: cleanText(item?.date, 10),
      name: cleanText(item?.name, 120),
      type: cleanText(item?.type, 30)
    }))
    .filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.date))
    .filter((item) => ["holiday", "company_rest", "makeup_workday"].includes(item.type));
  const typhoonDays = workRegion && Array.isArray(settings.typhoonDays) ? settings.typhoonDays
    .filter((item) => Array.isArray(item?.regions) && item.regions.includes(workRegion))
    .filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.date))
    .map((item) => ({ date: item.date, name: cleanText(item.name, 120) || "颱風假" })) : [];
  return {
    leaves,
    lateRecords,
    companyEvents,
    workCalendar: {
      days: calendarDays,
      typhoonDays,
      workRegion,
      restDays: (Array.isArray(settings.holidayDates) ? settings.holidayDates : [])
        .map((date) => cleanText(date, 10))
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)),
      makeupWorkDays: (Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : [])
        .map((date) => cleanText(date, 10))
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    },
    attendanceSettings: {
      lateGraceMinutes: Number(settings.lateGraceMinutes || 0),
      lunchStart: cleanText(settings.lunchStart, 5) || "12:00",
      lunchEnd: cleanText(settings.lunchEnd, 5) || "13:00"
    }
  };
}, { enforceAppCheck: false });

function publicCompanyEvent(docSnap) {
  const event = docSnap.data();
  return {
    id: cleanText(docSnap.id, 128),
    title: cleanText(event.title, 120),
    category: cleanText(event.category, 40),
    startDate: cleanText(event.startDate, 10),
    endDate: cleanText(event.endDate, 10),
    allDay: event.allDay !== false,
    startTime: cleanText(event.startTime, 5),
    endTime: cleanText(event.endTime, 5),
    description: cleanText(event.description, 1000),
    isActive: event.isActive !== false
  };
}

function normalizedShift(profile, settings) {
  const shifts = Array.isArray(settings.workShifts) ? settings.workShifts : [];
  return shifts.find((item) => item.id === profile.defaultShiftId)
    || shifts[0]
    || { id: "default", name: "日班 09:00", workStart: settings.workStart || "09:00", workEnd: settings.workEnd || "18:00" };
}

async function activeFieldAssignments(userId, now) {
  const snap = await db.collection("fieldAssignments").where("userId", "==", userId).get();
  return snap.docs.map((item) => ({ id: item.id, ...item.data() })).filter((item) => {
    const start = timestampDate(item.startAt);
    const end = timestampDate(item.endAt);
    return item.active !== false && start && end && start <= now && end >= now;
  });
}

async function currentLocationDecision(employee, now, location) {
  if (employee.workMode === "field") {
    return decideLocation(location, [], [], { unrestricted: true, maxAccuracyM: 150 });
  }
  const [siteSnap, assignments] = await Promise.all([
    db.collection("workSites").where("active", "==", true).get(),
    activeFieldAssignments(employee.id, now)
  ]);
  return decideLocation(location,
    siteSnap.docs.map((item) => ({ id: item.id, ...item.data() })),
    assignments);
}

function assertPunchWindow(now, date, shift, settings) {
  const minutes = Number(settings.punchWindowMinutes || 13);
  const openAt = new Date(taipeiDateTime(date, shift.workStart).getTime() - minutes * 60000);
  const closeAt = new Date(taipeiDateTime(date, effectiveWorkEnd(date, shift, settings)).getTime() + minutes * 60000);
  if (now < openAt || now > closeAt) throw new HttpsError("failed-precondition", "目前不在允許的打卡時段內。");
}

function recordsQuery(userId, date) {
  return db.collection("attendance").where("userId", "==", userId).where("date", "==", date);
}

function attendanceRows(snap) {
  return snap.docs.map((item) => ({ ...item.data(), id: item.id, timestamp: timestampDate(item.data().timestamp) }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

async function recordsForDate(userId, date) {
  return attendanceRows(await recordsQuery(userId, date).get());
}

function assertCorrectionInsertion(rows, date, time, type, now = new Date()) {
  const validation = validateCorrectionInsertion(rows, { date, time, type, now });
  if (!validation.valid) throw new HttpsError(validation.code, validation.message);
  return validation;
}

function writePunchGuard(transaction, guardRef, userId, date, rows) {
  const last = attendanceState(rows).lastPunch;
  if (last) transaction.set(guardRef, { userId, date, lastType: last.type, updatedAt: FieldValue.serverTimestamp() });
}

function correctionBelongsToCase(row, employeeId, date, type, caseId) {
  return row && row.userId === employeeId && row.date === date && row.type === type
    && row.manualCorrection === true && row.exceptionId === caseId;
}

function transactionAudit(transaction, ref, action, actor, details) {
  transaction.create(ref, {
    action,
    actorId: actor.id,
    actorName: actor.name || actor.email || "",
    department: details.department || actor.department || "",
    targetUserId: details.targetUserId || "",
    details,
    createdAt: FieldValue.serverTimestamp()
  });
}

function validatePunchSequence(type, rows) {
  const last = rows.at(-1);
  if (type === "checkIn" && last?.type === "checkIn") throw new HttpsError("already-exists", "目前已有未簽退的簽到紀錄。");
  if (type === "checkOut" && (!last || last.type !== "checkIn")) throw new HttpsError("failed-precondition", "必須先完成簽到才能簽退。");
}

async function approvedLeavesForDate(userId, date) {
  const snap = await db.collection("leaveRequests").where("userId", "==", userId).get();
  const dayStart = taipeiDateTime(date, "00:00");
  const dayEnd = taipeiDateTime(date, "23:59");
  return snap.docs.map((item) => item.data()).filter((leave) => leave.status === "approved"
    && timestampDate(leave.startTime) <= dayEnd && timestampDate(leave.endTime) >= dayStart);
}

function overlapMinutes(start, end, blockStart, blockEnd) {
  return Math.max(0, (Math.min(end.getTime(), blockEnd.getTime()) - Math.max(start.getTime(), blockStart.getTime())) / 60000);
}

function leaveCoverageMinutes(start, end, leaveRows, date, settings) {
  if (end <= start) return 0;
  const lunchStart = taipeiDateTime(date, settings.lunchStart || "12:00");
  const lunchEnd = taipeiDateTime(date, settings.lunchEnd || "13:00");
  return leaveRows.reduce((sum, leave) => {
    const leaveStart = timestampDate(leave.startTime);
    const leaveEnd = timestampDate(leave.endTime);
    const gross = overlapMinutes(start, end, leaveStart, leaveEnd);
    const lunch = overlapMinutes(
      new Date(Math.max(start.getTime(), lunchStart.getTime())),
      new Date(Math.min(end.getTime(), lunchEnd.getTime())),
      leaveStart,
      leaveEnd
    );
    return sum + Math.max(0, gross - lunch);
  }, 0);
}

function scheduledHours(date, shift, settings) {
  const start = taipeiDateTime(date, shift.workStart);
  const end = taipeiDateTime(date, effectiveWorkEnd(date, shift, settings));
  const lunchStart = taipeiDateTime(date, settings.lunchStart || "12:00");
  const lunchEnd = taipeiDateTime(date, settings.lunchEnd || "13:00");
  const gross = (end.getTime() - start.getTime()) / 60000;
  return Number(((gross - overlapMinutes(start, end, lunchStart, lunchEnd)) / 60).toFixed(2));
}

function resolveStatusWithLeaves(type, at, date, shift, settings, leaveRows, workRegion) {
  if (findTyphoonDay(date, settings.typhoonDays, workRegion)) return "normal";
  const lunchStart = taipeiDateTime(date, settings.lunchStart || "12:00");
  const lunchEnd = taipeiDateTime(date, settings.lunchEnd || "13:00");
  if (type === "checkIn") {
    const start = taipeiDateTime(date, shift.workStart);
    const lateMinutes = workingMinutesBetween(start, at, lunchStart, lunchEnd)
      - Number(settings.lateGraceMinutes || 0)
      - leaveCoverageMinutes(start, at, leaveRows, date, settings);
    return lateMinutes > 0 ? "late" : "normal";
  }
  const end = taipeiDateTime(date, effectiveWorkEnd(date, shift, settings));
  const earlyMinutes = workingMinutesBetween(at, end, lunchStart, lunchEnd)
    - leaveCoverageMinutes(at, end, leaveRows, date, settings);
  return earlyMinutes > 0 ? "earlyLeave" : "normal";
}

async function rebuildAttendanceDaily(employee, date, settings) {
  const [rows, approvedLeaves] = await Promise.all([
    recordsForDate(employee.id, date),
    approvedLeavesForDate(employee.id, date)
  ]);
  const state = attendanceState(rows);
  const firstIn = state.firstIn;
  const lastOut = state.openCheckIn ? null : state.lastCompletedOut;
  const shift = normalizedShift(employee, settings);
  const hours = calculateWorkHours(state.ordered, date, settings);
  const typhoonDay = findTyphoonDay(date, settings.typhoonDays, employee.workRegion);
  const expectedHours = typhoonDay ? 0 : scheduledHours(date, shift, settings);
  const creditedLeaveHours = typhoonDay ? 0 : Number((leaveCoverageMinutes(
    taipeiDateTime(date, shift.workStart),
    taipeiDateTime(date, effectiveWorkEnd(date, shift, settings)),
    approvedLeaves,
    date,
    settings
  ) / 60).toFixed(2));
  let status = "incomplete";
  if (!state.ordered.length && !state.invalidCount) status = typhoonDay ? "normal" : "missing";
  else if (!state.invalidCount && firstIn && lastOut) {
    const checkInStatus = resolveStatusWithLeaves("checkIn", firstIn.timestamp, date, shift, settings, approvedLeaves, employee.workRegion);
    const checkOutStatus = resolveStatusWithLeaves("checkOut", lastOut.timestamp, date, shift, settings, approvedLeaves, employee.workRegion);
    status = checkInStatus === "late" ? "late"
      : checkOutStatus === "earlyLeave" ? "earlyLeave"
        : hours + creditedLeaveHours >= expectedHours ? "normal" : "workTimeNotEnough";
  }
  await db.doc(`attendanceDaily/${date}_${employee.id}`).set({
    userId: employee.id,
    userName: employee.name || employee.email || "",
    department: employee.department || "",
    date,
    shiftId: shift.id,
    shiftName: shift.name,
    workStart: shift.workStart,
    workEnd: shift.workEnd,
    effectiveWorkEnd: effectiveWorkEnd(date, shift, settings),
    checkInTime: firstIn ? Timestamp.fromDate(firstIn.timestamp) : null,
    checkOutTime: lastOut ? Timestamp.fromDate(lastOut.timestamp) : null,
    totalWorkHours: hours,
    creditedLeaveHours,
    expectedHours,
    status,
    isEightHoursReached: hours + creditedLeaveHours >= expectedHours,
    hasManualCorrection: rows.some((row) => row.manualCorrection),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
}

async function rebuildPunchGuard(userId, date) {
  const rows = await recordsForDate(userId, date);
  const guardRef = db.doc(`punchGuards/${date}_${userId}`);
  const last = rows.at(-1);
  if (!last) {
    await guardRef.delete();
    return;
  }
  await guardRef.set({
    userId,
    date,
    lastType: last.type,
    updatedAt: Timestamp.fromDate(last.timestamp)
  });
}

exports.punch = callable(async function punch(request) {
  const employee = await profileFor(request.auth.uid);
  if (employee.attendanceRequired === false) {
    throw new HttpsError("failed-precondition", "此帳號已設定為免打卡人員。");
  }
  const type = request.data?.type;
  if (!["checkIn", "checkOut"].includes(type)) {
    throw new HttpsError("invalid-argument", "打卡類型錯誤。");
  }

  const now = new Date();
  const date = todayKeyTaipei(now);
  const settingsSnap = await db.doc("workSettings/default").get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const shift = normalizedShift(employee, settings);
  if (!canPunchOutsideWindow(employee)) {
    assertPunchWindow(now, date, shift, settings);
  }
  const rows = await recordsForDate(employee.id, date);
  validatePunchSequence(type, rows);
  const locationDecision = await currentLocationDecision(employee, now, request.data?.location);
  if (!locationDecision.allowed) {
    throw new HttpsError("permission-denied", locationDecision.reason === "gps_accuracy_too_low"
      ? "定位精度不足，請移至可接收 GPS 的位置後重試。" : "目前位置不在公司據點或核准外勤範圍內。");
  }
  const approvedLeaves = await approvedLeavesForDate(employee.id, date);
  const hasEarlierCheckIn = type === "checkIn"
    && rows.some((row) => row.type === "checkIn" && timestampDate(row.timestamp) <= now);
  const status = hasEarlierCheckIn
    ? "normal"
    : resolveStatusWithLeaves(type, now, date, shift, settings, approvedLeaves, employee.workRegion);
  const exceptionRef = db.doc(`attendanceExceptions/${date}_${employee.id}${type === "checkOut" ? "_checkOut" : ""}`);
  let exceptionSnap = await exceptionRef.get();
  if (!exceptionSnap.exists && type === "checkOut") {
    const legacyRef = db.doc(`attendanceExceptions/${date}_${employee.id}`);
    const legacySnap = await legacyRef.get();
    if (legacySnap.exists) {
      exceptionSnap = legacySnap;
    }
  }
  const recordRef = db.collection("attendance").doc();
  const guardRef = db.doc(`punchGuards/${date}_${employee.id}`);
  await db.runTransaction(async (transaction) => {
    const guard = await transaction.get(guardRef);
    const currentRows = attendanceRows(await transaction.get(recordsQuery(employee.id, date)));
    validatePunchSequence(type, currentRows);
    if (guard.exists && guard.data().lastType === type
      && Date.now() - timestampDate(guard.data().updatedAt).getTime() < 60_000) {
      throw new HttpsError("already-exists", "重複打卡已被阻擋。");
    }
    transaction.create(recordRef, {
      userId: employee.id,
      userName: employee.name || employee.email || "",
      department: employee.department || "",
      type,
      shiftId: shift.id,
      shiftName: shift.name,
      workStart: shift.workStart,
      workEnd: shift.workEnd,
      lateGraceMinutes: Number(settings.lateGraceMinutes || 0),
      timestamp: Timestamp.fromDate(now),
      serverReceivedAt: FieldValue.serverTimestamp(),
      date,
      latitude: locationDecision.location.latitude,
      longitude: locationDecision.location.longitude,
      gpsAccuracyM: locationDecision.location.accuracy,
      locationDecision: locationDecision.reason,
      locationDistanceM: locationDecision.distanceM,
      workSiteId: locationDecision.workSiteId || null,
      fieldAssignmentId: locationDecision.fieldAssignmentId || null,
      status,
      source: "authenticated_gps_web",
      exceptionId: exceptionSnap.exists ? exceptionSnap.id : null,
      deviceInfo: cleanText(request.data?.deviceInfo, 300),
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.set(guardRef, { userId: employee.id, date, lastType: type, updatedAt: FieldValue.serverTimestamp() });
    if (exceptionSnap.exists) {
      transaction.set(exceptionSnap.ref, { laterPunchAt: Timestamp.fromDate(now), laterPunchType: type, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
  });
  await rebuildAttendanceDaily(employee, date, settings);
  await audit("attendance.punched", employee, {
    targetUserId: employee.id,
    department: employee.department,
    recordId: recordRef.id,
    type,
    locationDecision: locationDecision.reason
  });
  return { success: true, recordId: recordRef.id, timestamp: now.toISOString(), status, locationDecision: locationDecision.reason };
});

exports.submitExceptionReason = callable(async function submitExceptionReason(request) {
  const employee = await profileFor(request.auth.uid);
  if (employee.isActive === false || employee.attendanceRequired === false) {
    throw new HttpsError("failed-precondition", "此帳號目前不適用未打卡申請。");
  }
  const date = cleanText(request.data?.date, 32);
  if (request.data?.missingType && !["checkIn", "checkOut"].includes(request.data.missingType)) {
    throw new HttpsError("invalid-argument", "漏打卡類型無效。");
  }
  const missingType = request.data?.missingType === "checkOut" ? "checkOut" : "checkIn";
  const caseId = `${date}_${employee.id}${missingType === "checkOut" ? "_checkOut" : ""}`;
  const category = cleanText(request.data?.category, 40);
  const reason = cleanText(request.data?.reason, 1000);
  const reasonOnly = category === "leave_pending";
  const requestedTime = reasonOnly ? "" : cleanText(request.data?.requestedTime, 20);
  if (!isCalendarDate(date) || !["forgot", "device_failure", "fieldwork", "leave_pending", "other"].includes(category)
    || !reason) {
    throw new HttpsError("invalid-argument", "請確認漏打卡日期、原因分類及說明。");
  }
  if (isBeforeStartDate(date, employee.startDate)) {
    throw new HttpsError("failed-precondition", "到職日前不用申請未打卡原因。");
  }
  if (!reasonOnly && !/^([01]\d|2[0-3]):[0-5]\d$/.test(requestedTime)) {
    throw new HttpsError("invalid-argument", "請填寫實際打卡時間。");
  }
  const ref = db.doc(`attendanceExceptions/${caseId}`);
  const snap = await ref.get();
  if (snap.exists && snap.data().userId !== employee.id) throw new HttpsError("permission-denied", "你無權處理此案件。");
  if (snap.exists && !["pending_employee_reason", "overdue", "needs_more_info"].includes(snap.data().status)) {
    throw new HttpsError("failed-precondition", "此案件已送審或結案。");
  }
  const settingsSnap = await db.doc("workSettings/default").get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const shift = normalizedShift(employee, settings);
  if (snap.data()?.status !== "needs_more_info") {
    const candidates = await missingAttendanceCandidates(employee, settings, [date]);
    if (!candidates.some((item) => item.missingType === missingType)) {
      throw new HttpsError("failed-precondition", "該日期不符合這項漏打卡申請條件。");
    }
  }
  const now = new Date();
  const guardRef = db.doc(`punchGuards/${date}_${employee.id}`);
  const auditRef = db.collection("auditEvents").doc();
  await db.runTransaction(async (transaction) => {
    const employeeSnap = await transaction.get(db.doc(`users/${employee.id}`));
    const currentEmployee = employeeSnap.data();
    if (!currentEmployee || currentEmployee.isActive === false || currentEmployee.attendanceRequired === false) {
      throw new HttpsError("failed-precondition", "此帳號目前不適用未打卡申請。");
    }
    if (isBeforeStartDate(date, currentEmployee.startDate)) {
      throw new HttpsError("failed-precondition", "到職日前不用申請未打卡原因。");
    }
    const latest = await transaction.get(ref);
    if (latest.exists && (latest.data().userId !== employee.id
      || !["pending_employee_reason", "overdue", "needs_more_info"].includes(latest.data().status))) {
      throw new HttpsError("failed-precondition", "案件狀態已變更，請重新載入。");
    }
    await transaction.get(guardRef);
    const rows = attendanceRows(await transaction.get(recordsQuery(employee.id, date)));
    let openCheckIn;
    if (reasonOnly) {
      const validation = validateReasonOnlyException(rows, { date, type: missingType, now });
      if (!validation.valid) throw new HttpsError(validation.code, validation.message);
      openCheckIn = validation.openCheckIn;
    } else {
      assertCorrectionInsertion(rows, date, requestedTime, missingType, now);
      openCheckIn = attendanceState(rows).openCheckIn;
      if (missingType === "checkOut" && !validCheckoutCorrectionTime(rows, date, requestedTime)) {
        throw new HttpsError("failed-precondition", "實際離開時間必須晚於最後一筆未簽退的簽到。");
      }
    }
    if (latest.exists && (latest.data().date !== date
      || (latest.data().missingType === "checkOut" ? "checkOut" : "checkIn") !== missingType)) {
      throw new HttpsError("failed-precondition", "案件日期或漏打卡類型不符。");
    }
    transaction.set(ref, {
      ...(latest.exists ? {} : {
        userId: employee.id,
        userName: employee.name || employee.email || "",
        department: employee.department || "",
        managerId: employee.managerId || "",
        date,
        shiftId: shift.id,
        shiftName: shift.name,
        workStart: shift.workStart,
        workEnd: effectiveWorkEnd(date, shift, settings),
        missingType,
        dueAt: Timestamp.fromDate(new Date(taipeiDateTime(date, missingType === "checkOut" ? effectiveWorkEnd(date, shift, settings) : shift.workStart).getTime()
          + Number(missingType === "checkOut" ? settings.punchWindowMinutes || 13 : settings.lateGraceMinutes || 0) * 60000)),
        createdAt: FieldValue.serverTimestamp()
      }),
      reasonCategory: category,
      reason,
      requestedTime,
      anchorCheckInId: missingType === "checkOut" ? openCheckIn.id : "",
      status: "pending_manager_review",
      submittedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      timeline: FieldValue.arrayUnion({ action: "reason_submitted", actorId: employee.id, at: now.toISOString() })
    }, { merge: true });
    transactionAudit(transaction, auditRef, "attendance_exception.reason_submitted", employee, {
      targetUserId: employee.id, department: employee.department || "", caseId, category, missingType
    });
  });
  return { status: "pending_manager_review" };
});

exports.reviewException = callable(async function reviewException(request) {
  const reviewer = await profileFor(request.auth.uid);
  const caseId = cleanText(request.data?.caseId, 128);
  const decision = cleanText(request.data?.decision, 40);
  const note = cleanText(request.data?.note, 1000);
  const suppliedTime = cleanText(request.data?.correctionTime, 20);
  if (!caseId || caseId.includes("/") || !["approved", "rejected", "needs_more_info"].includes(decision)) {
    throw new HttpsError("invalid-argument", "案件編號或審核決定無效。");
  }
  const ref = db.doc(`attendanceExceptions/${caseId}`);
  const initialSnap = await ref.get();
  if (!initialSnap.exists) throw new HttpsError("not-found", "找不到未打卡案件。");
  const initial = initialSnap.data();
  const employee = await profileFor(initial.userId);
  requireReviewer(reviewer, employee);
  const missingType = initial.missingType === "checkOut" ? "checkOut" : "checkIn";
  const date = initial.date;
  const settingsSnap = await db.doc("workSettings/default").get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const shift = normalizedShift(employee, settings);
  const approvedLeaves = decision === "approved" && initial.reasonCategory !== "leave_pending"
    ? await approvedLeavesForDate(employee.id, date) : [];
  const guardRef = db.doc(`punchGuards/${date}_${employee.id}`);
  const correctionRef = db.doc(`attendance/exception_${caseId}_${missingType}`);
  const correctionAuditRef = db.collection("auditEvents").doc();
  const reviewAuditRef = db.collection("auditEvents").doc();
  const now = new Date();
  let result;

  await db.runTransaction(async (transaction) => {
    const currentSnap = await transaction.get(ref);
    if (!currentSnap.exists) throw new HttpsError("not-found", "找不到未打卡案件。");
    const current = currentSnap.data();
    if (current.userId !== employee.id || current.date !== date || current.reasonCategory !== initial.reasonCategory
      || (current.missingType === "checkOut" ? "checkOut" : "checkIn") !== missingType) {
      throw new HttpsError("failed-precondition", "案件內容已變更，請重新載入。");
    }
    if (current.status !== "pending_manager_review" && !(current.status === "approved" && decision === "approved")) {
      throw new HttpsError("failed-precondition", "只有已送審案件可以審核；已核准案件僅能補回原補登紀錄。");
    }
    const reasonOnly = current.reasonCategory === "leave_pending";
    if (reasonOnly && current.status === "approved") {
      result = { status: "approved", idempotent: true };
      return;
    }
    let recordId = "";
    let correctionTime = "";
    if (decision === "approved" && !reasonOnly) {
      correctionTime = suppliedTime || cleanText(current.requestedTime, 20);
      // Only an explicitly supplied or previously submitted actual time is usable.
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(correctionTime)) {
        throw new HttpsError("invalid-argument", "核准或補回時必須填寫實際打卡時間。");
      }
      await transaction.get(guardRef);
      const rows = attendanceRows(await transaction.get(recordsQuery(employee.id, date)));
      const correctionSnap = await transaction.get(correctionRef);
      const linked = rows.find((row) => row.id === current.manualCorrectionRecordId);
      const deterministic = correctionSnap.exists ? { ...correctionSnap.data(), id: correctionSnap.id } : null;
      if (deterministic && !correctionBelongsToCase(deterministic, employee.id, date, missingType, caseId)) {
        throw new HttpsError("failed-precondition", "補登編號已有其他紀錄，不能覆寫。");
      }
      const owned = correctionBelongsToCase(linked, employee.id, date, missingType, caseId) ? linked : deterministic;
      const timestamp = taipeiDateTime(date, correctionTime);
      if (owned) {
        if (timestampDate(owned.timestamp).getTime() !== timestamp.getTime()) {
          throw new HttpsError("failed-precondition", "原補登紀錄已存在，不能透過重審修改實際時間。");
        }
        recordId = owned.id;
        if (current.status === "approved") {
          result = { status: "approved", recordId, idempotent: true };
          return;
        }
      } else {
        // A previously approved case may repair a deleted/missing correction, but never an existing punch.
        if (current.status === "approved" && !suppliedTime) {
          throw new HttpsError("invalid-argument", "補回已核准案件時，請明確填寫實際打卡時間。");
        }
        const validation = assertCorrectionInsertion(rows, date, correctionTime, missingType, now);
        const openCheckIn = attendanceState(rows).openCheckIn;
        if (missingType === "checkOut" && (!validCheckoutCorrectionTime(rows, date, correctionTime)
          || (current.anchorCheckInId && current.anchorCheckInId !== openCheckIn?.id))) {
          throw new HttpsError("failed-precondition", "最後未簽退的簽到已變更，請重新確認案件與實際時間。");
        }
        recordId = correctionRef.id;
        const correction = {
          userId: employee.id,
          userName: employee.name || employee.email || "",
          department: employee.department || "",
          type: missingType,
          shiftId: shift.id,
          shiftName: shift.name,
          workStart: shift.workStart,
          workEnd: shift.workEnd,
          lateGraceMinutes: Number(settings.lateGraceMinutes || 0),
          timestamp: Timestamp.fromDate(validation.timestamp),
          serverReceivedAt: FieldValue.serverTimestamp(),
          date,
          latitude: null,
          longitude: null,
          locationDecision: "manager_approved_exception",
          status: resolveStatusWithLeaves(missingType, validation.timestamp, date, shift, settings, approvedLeaves, employee.workRegion),
          source: "manager_approved_exception",
          manualCorrection: true,
          correctionReason: current.reason || note || "主管核准缺卡補登",
          correctedBy: reviewer.id,
          correctedByName: reviewer.name || reviewer.email || "",
          exceptionId: caseId,
          createdAt: FieldValue.serverTimestamp()
        };
        transaction.create(correctionRef, correction);
        writePunchGuard(transaction, guardRef, employee.id, date, [...rows, correction]);
        transactionAudit(transaction, correctionAuditRef, "attendance.manager_correction", reviewer, {
          targetUserId: employee.id, department: employee.department || "", recordId,
          date, time: correctionTime, type: missingType, caseId
        });
      }
    }
    transaction.update(ref, {
      status: decision,
      reviewNote: note,
      ...(recordId ? { requestedTime: correctionTime, manualCorrectionRecordId: recordId } : {}),
      reviewedBy: reviewer.id,
      reviewedByName: reviewer.name || reviewer.email || "",
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      timeline: FieldValue.arrayUnion({ action: `review_${decision}`, actorId: reviewer.id, at: now.toISOString(), note })
    });
    transactionAudit(transaction, reviewAuditRef, "attendance_exception.reviewed", reviewer, {
      targetUserId: employee.id, department: employee.department || "", caseId, decision, note, missingType
    });
    result = { status: decision, ...(recordId ? { recordId } : {}) };
  });
  // This derived view is also rebuilt after an idempotent retry of a committed approval.
  if (result.recordId) await rebuildAttendanceDaily(employee, date, settings);
  return result;
});

exports.saveWorkSite = callable(async function saveWorkSite(request) {
  const admin = await profileFor(request.auth.uid);
  requireAdmin(admin);
  const data = request.data || {};
  const name = cleanText(data.name, 100);
  const latitude = Number(data.latitude);
  const longitude = Number(data.longitude);
  const radiusM = Number(data.radiusM || 150);
  const maxAccuracyM = Number(data.maxAccuracyM || 100);
  if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)
    || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180
    || radiusM < 20 || radiusM > 5000 || maxAccuracyM < 10 || maxAccuracyM > 1000) {
    throw new HttpsError("invalid-argument", "據點名稱、座標、半徑或定位精度設定無效。");
  }
  const ref = data.id ? db.doc(`workSites/${cleanText(data.id, 128)}`) : db.collection("workSites").doc();
  await ref.set({ name, latitude, longitude, radiusM, maxAccuracyM, active: data.active !== false, updatedBy: admin.id, updatedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp() }, { merge: true });
  await audit("work_site.saved", admin, { siteId: ref.id, name, latitude, longitude, radiusM, maxAccuracyM });
  return { id: ref.id };
});

exports.saveFieldAssignment = callable(async function saveFieldAssignment(request) {
  const admin = await profileFor(request.auth.uid);
  requireAdmin(admin);
  const data = request.data || {};
  const employee = await profileFor(cleanText(data.userId, 128));
  const startAt = new Date(data.startAt);
  const endAt = new Date(data.endAt);
  const reason = cleanText(data.reason, 500);
  const latitude = Number(data.latitude);
  const longitude = Number(data.longitude);
  const radiusM = Number(data.radiusM || 150);
  if (!reason || !Number.isFinite(startAt.getTime()) || !Number.isFinite(endAt.getTime()) || endAt <= startAt
    || !Number.isFinite(latitude) || !Number.isFinite(longitude) || radiusM < 20 || radiusM > 5000) {
    throw new HttpsError("invalid-argument", "外勤時段、地點、半徑或原因無效。");
  }
  const ref = data.id ? db.doc(`fieldAssignments/${cleanText(data.id, 128)}`) : db.collection("fieldAssignments").doc();
  await ref.set({
    userId: employee.id,
    userName: employee.name || employee.email || "",
    department: employee.department || "",
    name: cleanText(data.name, 100) || "核准外勤",
    startAt: Timestamp.fromDate(startAt),
    endAt: Timestamp.fromDate(endAt),
    latitude,
    longitude,
    radiusM,
    maxAccuracyM: Number(data.maxAccuracyM || 150),
    reason,
    active: data.active !== false,
    assignedBy: admin.id,
    assignedByName: admin.name || admin.email || "",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  await audit("field_assignment.saved", admin, { targetUserId: employee.id, department: employee.department, assignmentId: ref.id, reason });
  return { id: ref.id };
});

exports.createManualCorrection = callable(async function createManualCorrection(request) {
  const admin = await profileFor(request.auth.uid);
  requireAdmin(admin);
  const data = request.data || {};
  const employee = await profileFor(cleanText(data.userId, 128));
  const date = cleanText(data.date, 32);
  const type = data.type;
  const time = cleanText(data.time, 20);
  const reason = cleanText(data.reason, 1000);
  const exceptionId = cleanText(data.exceptionId, 128) || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    || !["checkIn", "checkOut"].includes(type) || !reason || exceptionId?.includes("/")) {
    throw new HttpsError("invalid-argument", "補登日期、實際時間、類型及原因必須完整且有效。");
  }
  const settingsSnap = await db.doc("workSettings/default").get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const shift = normalizedShift(employee, settings);
  const approvedLeaves = await approvedLeavesForDate(employee.id, date);
  const ref = db.doc(`attendance/manual_${date}_${employee.id}_${type}_${time.replace(":", "")}`);
  const exceptionRef = exceptionId ? db.doc(`attendanceExceptions/${exceptionId}`) : null;
  const guardRef = db.doc(`punchGuards/${date}_${employee.id}`);
  const auditRef = db.collection("auditEvents").doc();
  const now = new Date();
  let idempotent = false;
  await db.runTransaction(async (transaction) => {
    await transaction.get(guardRef);
    const rows = attendanceRows(await transaction.get(recordsQuery(employee.id, date)));
    const existing = await transaction.get(ref);
    const exceptionSnap = exceptionRef ? await transaction.get(exceptionRef) : null;
    if (exceptionRef && (!exceptionSnap.exists || exceptionSnap.data().userId !== employee.id
      || exceptionSnap.data().date !== date
      || (exceptionSnap.data().missingType === "checkOut" ? "checkOut" : "checkIn") !== type)) {
      throw new HttpsError("failed-precondition", "關聯缺卡案件的員工、日期或漏打卡類型不符。");
    }
    if (existing.exists) {
      const prior = existing.data();
      if (prior.userId !== employee.id || prior.date !== date || prior.type !== type
        || prior.source !== "admin_manual_correction" || prior.exceptionId !== exceptionId
        || prior.correctionReason !== reason
        || timestampDate(prior.timestamp).getTime() !== taipeiDateTime(date, time).getTime()) {
        throw new HttpsError("failed-precondition", "補登編號已有其他紀錄，不能覆寫。");
      }
      idempotent = true;
      return;
    }
    const validation = assertCorrectionInsertion(rows, date, time, type, now);
    if (exceptionSnap?.exists && type === "checkOut") {
      const openCheckIn = attendanceState(rows).openCheckIn;
      if (!validCheckoutCorrectionTime(rows, date, time)
        || (exceptionSnap.data().anchorCheckInId && exceptionSnap.data().anchorCheckInId !== openCheckIn?.id)) {
        throw new HttpsError("failed-precondition", "關聯案件的最後未簽退簽到已變更，請重新確認。");
      }
    }
    const hasEarlierCheckIn = type === "checkIn"
      && rows.some((row) => row.type === "checkIn" && row.timestamp < validation.timestamp);
    const correction = {
      userId: employee.id,
      userName: employee.name || employee.email || "",
      department: employee.department || "",
      type,
      shiftId: shift.id,
      shiftName: shift.name,
      workStart: shift.workStart,
      workEnd: shift.workEnd,
      lateGraceMinutes: Number(settings.lateGraceMinutes || 0),
      timestamp: Timestamp.fromDate(validation.timestamp),
      serverReceivedAt: FieldValue.serverTimestamp(),
      date,
      latitude: null,
      longitude: null,
      locationDecision: "manual_correction",
      status: hasEarlierCheckIn ? "normal" : resolveStatusWithLeaves(type, validation.timestamp, date, shift, settings, approvedLeaves, employee.workRegion),
      source: "admin_manual_correction",
      manualCorrection: true,
      correctionReason: reason,
      correctedBy: admin.id,
      correctedByName: admin.name || admin.email || "",
      exceptionId,
      createdAt: FieldValue.serverTimestamp()
    };
    transaction.create(ref, correction);
    writePunchGuard(transaction, guardRef, employee.id, date, [...rows, correction]);
    if (exceptionRef) transaction.update(exceptionRef, { manualCorrectionRecordId: ref.id, updatedAt: FieldValue.serverTimestamp() });
    transactionAudit(transaction, auditRef, "attendance.manual_correction", admin, {
      targetUserId: employee.id, department: employee.department || "", recordId: ref.id,
      date, time, type, reason, exceptionId
    });
  });
  await rebuildAttendanceDaily(employee, date, settings);
  return { recordId: ref.id, ...(idempotent ? { idempotent: true } : {}) };
});

function leaveCoversShift(leaveRows, userId, date, shift) {
  const start = taipeiDateTime(date, shift.workStart);
  const end = taipeiDateTime(date, shift.workEnd);
  return leaveRows.some((leave) => leave.userId === userId && leave.status === "approved"
    && timestampDate(leave.startTime) <= start && timestampDate(leave.endTime) >= end);
}

async function missingAttendanceCandidates(employee, settings, dates = recentDates(new Date())) {
  const now = new Date();
  const allowedDates = new Set(recentDates(now));
  const [attendanceSnap, leaveSnap] = await Promise.all([
    db.collection("attendance").where("userId", "==", employee.id).get(),
    db.collection("leaveRequests").where("userId", "==", employee.id).get()
  ]);
  const attendance = attendanceSnap.docs.map((item) => item.data());
  const leaves = leaveSnap.docs.map((item) => item.data());
  return selectMissingAttendanceCandidates({
    dates: dates.filter((date) => allowedDates.has(date)),
    now,
    employee,
    settings,
    shift: normalizedShift(employee, settings),
    attendance,
    leaves,
    leaveCoversShift
  });
}

exports.getMissingAttendanceCandidates = callable(async function getMissingAttendanceCandidates(request) {
  const employee = await profileFor(request.auth.uid);
  if (employee.isActive === false || employee.attendanceRequired === false) return { candidates: [] };
  const settingsSnap = await db.doc("workSettings/default").get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const candidates = await missingAttendanceCandidates(employee, settings);
  const existingSnap = await db.collection("attendanceExceptions").where("userId", "==", employee.id).get();
  const formalDates = new Set(existingSnap.docs
    .filter((item) => !["pending_employee_reason", "overdue"].includes(item.data().status))
    .map((item) => `${item.data().date}:${item.data().missingType === "checkOut" ? "checkOut" : "checkIn"}`));
  return { candidates: candidates.filter((item) => !formalDates.has(`${item.date}:${item.missingType}`)) };
});
