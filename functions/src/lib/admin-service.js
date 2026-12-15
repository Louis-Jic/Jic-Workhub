"use strict";

const { getAuth } = require("firebase-admin/auth");
const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { calculateHoursExcludingLunch } = require("../core");
const { calendarSnapshotState, officialImportPreview, appendHolidayProjection, projectManagedCalendars } = require("./taiwan-holiday-import");

const ROLES = new Set(["employee", "manager", "admin"]);
const WORK_MODES = new Set(["office", "field"]);
const REQUEST_COLLECTIONS = new Set(["leaveRequests", "overtimeRequests"]);
const REVIEW_STATUSES = new Set(["approved", "rejected"]);
const COMPANY_EVENT_CATEGORIES = new Set([
  "company_activity",
  "inventory",
  "training",
  "meeting",
  "holiday_notice",
  "other"
]);
const CALENDAR_DAY_TYPES = new Set(["holiday", "company_rest", "makeup_workday"]);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function finiteNumber(value, label, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new HttpsError("invalid-argument", `${label}格式不正確。`);
  }
  return number;
}

function wholeHours(value) {
  const hours = finiteNumber(value, "時數", 0.01, 24 * 31);
  if (!Number.isInteger(hours)) {
    throw new HttpsError("failed-precondition", "請假時數必須為整數小時。");
  }
  return hours;
}

function assertTime(value, label) {
  if (!TIME_PATTERN.test(value)) {
    throw new HttpsError("invalid-argument", `${label}格式必須為 HH:mm。`);
  }
}

function isCalendarDate(value) {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function timeMinutes(value) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function publicUserState(user) {
  if (!user) return null;
  return {
    name: user.name || "",
    department: user.department || "",
    role: user.role || "",
    managerId: user.managerId || "",
    proxyUserId: user.proxyUserId || "",
    defaultShiftId: user.defaultShiftId || "",
    workMode: WORK_MODES.has(user.workMode) ? user.workMode : "office",
    attendanceRequired: user.attendanceRequired !== false,
    annualLeaveHours: Number(user.annualLeaveHours || 0),
    compensatoryLeaveHours: Number(user.compensatoryLeaveHours || 0),
    isActive: user.isActive !== false
  };
}

function createAdminHandlers({
  db,
  audit,
  cleanText,
  profileFor,
  requireAdmin,
  requireReviewer,
  rebuildAttendanceDaily,
  rebuildPunchGuard,
  loadTaiwanHolidays = (year) => require("./taiwan-holiday-source").loadTaiwanHolidays(year)
}) {
  async function relatedUserName(userId) {
    if (!userId) return "";
    const snap = await db.doc(`users/${userId}`).get();
    return snap.exists ? cleanText(snap.data().name || snap.data().email, 120) : "";
  }

  async function createEmployeeAccount(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const name = cleanText(request.data?.name, 120);
    const department = cleanText(request.data?.department, 120);
    const workMode = cleanText(request.data?.workMode, 20) || "office";
    const attendanceRequired = request.data?.attendanceRequired !== false;
    const email = cleanText(request.data?.email, 320).toLowerCase();
    const password = String(request.data?.password || "");
    if (!name || !department || !WORK_MODES.has(workMode)
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HttpsError("invalid-argument", "姓名、部門及有效 Email 都是必填欄位。");
    }
    if (password.length < 8) {
      throw new HttpsError("invalid-argument", "初始密碼至少需要 8 個字元。");
    }

    const auth = getAuth();
    let authUser;
    try {
      authUser = await auth.createUser({
        email,
        password,
        displayName: name,
        disabled: false,
        emailVerified: false
      });
      await auth.setCustomUserClaims(authUser.uid, { role: "employee", department });
      await db.doc(`users/${authUser.uid}`).set({
        name,
        email,
        department,
        role: "employee",
        workMode,
        attendanceRequired,
        annualLeaveHours: 56,
        compensatoryLeaveHours: 0,
        isActive: true,
        createdBy: admin.id,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } catch (error) {
      if (authUser?.uid) await auth.deleteUser(authUser.uid).catch(() => {});
      if (error?.code === "auth/email-already-exists") {
        throw new HttpsError("already-exists", "這個 Email 已經有人使用。");
      }
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", "員工帳號建立失敗。");
    }
    await audit("employee.created", admin, {
      targetUserId: authUser.uid,
      department,
      email
    });
    return { userId: authUser.uid };
  }

  async function updateEmployee(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const userId = cleanText(request.data?.userId, 128);
    if (!userId) throw new HttpsError("invalid-argument", "缺少員工編號。");
    const employeeSnap = await db.doc(`users/${userId}`).get();
    if (!employeeSnap.exists) throw new HttpsError("not-found", "找不到員工資料。");
    const before = employeeSnap.data();
    const role = cleanText(request.data?.role, 20);
    const name = cleanText(request.data?.name, 120);
    const department = cleanText(request.data?.department, 120);
    const workMode = cleanText(request.data?.workMode, 20) || "office";
    const attendanceRequired = request.data?.attendanceRequired !== false;
    if (!name || !department || !ROLES.has(role) || !WORK_MODES.has(workMode)) {
      throw new HttpsError("invalid-argument", "姓名、部門或角色設定不正確。");
    }
    const isActive = request.data?.isActive !== false;
    if (userId === admin.id && (!isActive || role !== "admin")) {
      throw new HttpsError("failed-precondition", "不能停用自己或移除自己的管理員權限。");
    }
    const managerId = cleanText(request.data?.managerId, 128);
    const proxyUserId = cleanText(request.data?.proxyUserId, 128);
    if (managerId === userId || proxyUserId === userId) {
      throw new HttpsError("invalid-argument", "員工不能設為自己的主管或代理人。");
    }
    const payload = {
      name,
      department,
      role,
      workMode,
      attendanceRequired,
      managerId,
      managerName: await relatedUserName(managerId),
      proxyUserId,
      proxyUserName: await relatedUserName(proxyUserId),
      defaultShiftId: cleanText(request.data?.defaultShiftId, 80),
      annualLeaveHours: finiteNumber(request.data?.annualLeaveHours, "特休時數", 0, 10000),
      compensatoryLeaveHours: finiteNumber(request.data?.compensatoryLeaveHours, "補休時數", 0, 10000),
      isActive,
      updatedBy: admin.id,
      updatedAt: FieldValue.serverTimestamp()
    };

    const auth = getAuth();
    const oldAuthUser = await auth.getUser(userId);
    try {
      await auth.updateUser(userId, { displayName: name, disabled: !isActive });
      await auth.setCustomUserClaims(userId, {
        ...(oldAuthUser.customClaims || {}),
        role,
        department
      });
      await employeeSnap.ref.set(payload, { merge: true });
    } catch (error) {
      await auth.updateUser(userId, {
        displayName: oldAuthUser.displayName || before.name || "",
        disabled: oldAuthUser.disabled
      }).catch(() => {});
      await auth.setCustomUserClaims(userId, oldAuthUser.customClaims || {}).catch(() => {});
      throw error;
    }
    await audit("employee.updated", admin, {
      targetUserId: userId,
      department,
      before: publicUserState(before),
      after: publicUserState({ ...before, ...payload })
    });
    return { success: true };
  }

  async function reviewHrRequest(request) {
    const reviewer = await profileFor(request.auth.uid);
    const collectionName = cleanText(request.data?.collectionName, 40);
    const requestId = cleanText(request.data?.requestId, 128);
    const status = cleanText(request.data?.status, 20);
    if (!REQUEST_COLLECTIONS.has(collectionName) || !requestId || !REVIEW_STATUSES.has(status)) {
      throw new HttpsError("invalid-argument", "審核資料不正確。");
    }
    const requestRef = db.doc(`${collectionName}/${requestId}`);
    const initialSnap = await requestRef.get();
    if (!initialSnap.exists) throw new HttpsError("not-found", "找不到申請單。");
    const employee = await profileFor(initialSnap.data().userId);
    requireReviewer(reviewer, employee);
    const settingsSnap = collectionName === "overtimeRequests"
      ? await db.doc("workSettings/default").get()
      : null;
    const workSettings = settingsSnap?.exists ? settingsSnap.data() : {};
    let adjustment = null;

    await db.runTransaction(async (transaction) => {
      const currentSnap = await transaction.get(requestRef);
      const userRef = db.doc(`users/${employee.id}`);
      const userSnap = await transaction.get(userRef);
      if (!currentSnap.exists || currentSnap.data().status !== "pending") {
        throw new HttpsError("failed-precondition", "申請單已處理，請重新整理。");
      }
      if (!userSnap.exists) throw new HttpsError("not-found", "找不到員工資料。");
      const data = currentSnap.data();
      let hours = finiteNumber(data.hours, "時數", 0.01, 24 * 31);
      if (collectionName === "overtimeRequests") {
        hours = calculateHoursExcludingLunch(data.startTime, data.endTime, workSettings);
        if (hours < 1) {
          throw new HttpsError("failed-precondition", "扣除午休後，加班時間必須至少 1 小時。");
        }
      }
      if (status === "approved" && collectionName === "leaveRequests") {
        wholeHours(hours);
        const field = data.leaveType === "annual"
          ? "annualLeaveHours"
          : data.leaveType === "compensatory"
            ? "compensatoryLeaveHours"
            : "";
        if (field) {
          const balance = Number(userSnap.data()[field] || 0);
          if (balance < hours) throw new HttpsError("failed-precondition", "員工假別餘額不足。");
          adjustment = { field, amount: -hours };
        }
      }
      if (status === "approved" && collectionName === "overtimeRequests" && data.convertToCompTime === true) {
        adjustment = { field: "compensatoryLeaveHours", amount: hours };
      }
      transaction.update(requestRef, {
        status,
        ...(collectionName === "overtimeRequests" ? {
          hours,
          lunchDeducted: true,
          hoursCalculation: "lunch_excluded_daily_capped",
          maxOvertimeHoursPerDay: 8,
          maxOvertimeHours: FieldValue.delete()
        } : {}),
        approvedBy: reviewer.id,
        approvedByName: reviewer.name || reviewer.email || "",
        approvedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      if (adjustment) {
        transaction.update(userRef, {
          [adjustment.field]: FieldValue.increment(adjustment.amount),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
    });
    await audit(`hr_request.${status}`, reviewer, {
      targetUserId: employee.id,
      department: employee.department,
      collectionName,
      requestId,
      adjustment
    });
    return { status };
  }

  async function recalculateOvertimeRequest(request) {
    const reviewer = await profileFor(request.auth.uid);
    const requestId = cleanText(request.data?.requestId, 128);
    if (!requestId) throw new HttpsError("invalid-argument", "請指定加班申請單。");

    const requestRef = db.doc(`overtimeRequests/${requestId}`);
    const initialSnap = await requestRef.get();
    if (!initialSnap.exists) throw new HttpsError("not-found", "找不到加班申請單。");
    const employee = await profileFor(initialSnap.data().userId);
    requireReviewer(reviewer, employee);
    const settingsSnap = await db.doc("workSettings/default").get();
    const settings = settingsSnap.exists ? settingsSnap.data() : {};
    let result;

    await db.runTransaction(async (transaction) => {
      const overtimeSnap = await transaction.get(requestRef);
      const userRef = db.doc(`users/${employee.id}`);
      const userSnap = await transaction.get(userRef);
      if (!overtimeSnap.exists) throw new HttpsError("not-found", "找不到加班申請單。");
      if (!userSnap.exists) throw new HttpsError("not-found", "找不到員工資料。");
      const overtime = overtimeSnap.data();
      if (overtime.status !== "approved") {
        throw new HttpsError("failed-precondition", "只有已核准的加班單可以修正時數。");
      }

      const oldHours = finiteNumber(overtime.hours, "原加班時數", 0.01, 24 * 31);
      const newHours = calculateHoursExcludingLunch(overtime.startTime, overtime.endTime, settings);
      if (newHours < 1) {
        throw new HttpsError("failed-precondition", "扣除午休後，加班時間必須至少 1 小時。");
      }
      const balanceAdjustment = overtime.convertToCompTime === true
        ? Number((newHours - oldHours).toFixed(2))
        : 0;

      transaction.update(requestRef, {
        hours: newHours,
        lunchDeducted: true,
        hoursCalculation: "lunch_excluded_daily_capped",
        maxOvertimeHoursPerDay: 8,
        maxOvertimeHours: FieldValue.delete(),
        hoursRecalculatedBy: reviewer.id,
        hoursRecalculatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      if (balanceAdjustment) {
        transaction.update(userRef, {
          compensatoryLeaveHours: FieldValue.increment(balanceAdjustment),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      result = { oldHours, newHours, balanceAdjustment };
    });

    await audit("overtime.hours_recalculated", reviewer, {
      targetUserId: employee.id,
      department: employee.department,
      requestId,
      ...result
    });
    return result;
  }

  async function voidApprovedLeave(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const requestId = cleanText(request.data?.requestId, 128);
    const reason = cleanText(request.data?.reason, 1000);
    if (!requestId || !reason) throw new HttpsError("invalid-argument", "假單與作廢原因都是必填。");
    const requestRef = db.doc(`leaveRequests/${requestId}`);
    let result;
    let employee;
    await db.runTransaction(async (transaction) => {
      const requestSnap = await transaction.get(requestRef);
      if (!requestSnap.exists) throw new HttpsError("not-found", "找不到這張假單。");
      const leave = requestSnap.data();
      if (leave.status !== "approved") {
        throw new HttpsError("failed-precondition", "這張假單已不是已核准狀態。");
      }
      const userRef = db.doc(`users/${leave.userId}`);
      const userSnap = await transaction.get(userRef);
      if (!userSnap.exists) throw new HttpsError("not-found", "找不到員工資料。");
      employee = { id: userSnap.id, ...userSnap.data() };
      const field = leave.leaveType === "annual"
        ? "annualLeaveHours"
        : leave.leaveType === "compensatory"
          ? "compensatoryLeaveHours"
          : "";
      const refundedHours = field ? wholeHours(leave.hours) : 0;
      transaction.update(requestRef, {
        status: "voided",
        voidReason: reason,
        voidedBy: admin.id,
        voidedByName: admin.name || admin.email || "",
        voidedAt: FieldValue.serverTimestamp(),
        refundedLeaveHours: refundedHours,
        refundedLeaveType: field ? leave.leaveType : "",
        updatedAt: FieldValue.serverTimestamp()
      });
      if (field) {
        transaction.update(userRef, {
          [field]: FieldValue.increment(refundedHours),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      result = { refundedHours, leaveType: leave.leaveType };
    });
    await audit("leave_request.voided", admin, {
      targetUserId: employee.id,
      department: employee.department,
      requestId,
      reason,
      ...result
    });
    return result;
  }

  async function voidApprovedOvertime(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const requestId = cleanText(request.data?.requestId, 128);
    const reason = cleanText(request.data?.reason, 1000);
    if (!requestId || requestId.includes("/") || !reason) {
      throw new HttpsError("invalid-argument", "加班單與無效原因都是必填，且加班單編號不可包含斜線。");
    }

    const requestRef = db.doc(`overtimeRequests/${requestId}`);
    const auditRef = db.collection("auditEvents").doc();
    let result;
    await db.runTransaction(async (transaction) => {
      const requestSnap = await transaction.get(requestRef);
      if (!requestSnap.exists) throw new HttpsError("not-found", "找不到這張加班單。");
      const overtime = requestSnap.data();
      if (overtime.status !== "approved") {
        throw new HttpsError("failed-precondition", "這張加班單已不是已核准狀態。");
      }
      const userRef = db.doc(`users/${overtime.userId}`);
      const userSnap = await transaction.get(userRef);
      if (!userSnap.exists) throw new HttpsError("not-found", "找不到員工資料。");

      const approvedHours = finiteNumber(overtime.hours, "已核准加班時數", 0.01, 24 * 31);
      const reversedCompTimeHours = overtime.convertToCompTime === true ? approvedHours : 0;
      if (reversedCompTimeHours) {
        const balance = Number(userSnap.data().compensatoryLeaveHours || 0);
        if (!Number.isFinite(balance) || balance < reversedCompTimeHours) {
          throw new HttpsError("failed-precondition", "員工補休餘額不足，請先處理已使用的補休，才能將加班單設為無效。");
        }
      }

      const employee = { id: userSnap.id, ...userSnap.data() };
      const details = {
        targetUserId: employee.id,
        department: employee.department || "",
        requestId,
        reason,
        approvedHours,
        reversedCompTimeHours,
        convertToCompTime: overtime.convertToCompTime === true
      };
      transaction.update(requestRef, {
        status: "voided",
        voidReason: reason,
        voidedBy: admin.id,
        voidedByName: admin.name || admin.email || "",
        voidedAt: FieldValue.serverTimestamp(),
        reversedCompTimeHours,
        updatedAt: FieldValue.serverTimestamp()
      });
      if (reversedCompTimeHours) {
        transaction.update(userRef, {
          compensatoryLeaveHours: FieldValue.increment(-reversedCompTimeHours),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      transaction.create(auditRef, {
        action: "overtime_request.voided",
        actorId: admin.id,
        actorName: admin.name || admin.email || "",
        department: details.department || admin.department || "",
        targetUserId: employee.id,
        details,
        createdAt: FieldValue.serverTimestamp()
      });
      result = { reversedCompTimeHours, convertToCompTime: details.convertToCompTime };
    });
    return result;
  }

  async function deleteAttendanceRecord(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const recordId = cleanText(request.data?.recordId, 128);
    const reason = cleanText(request.data?.reason, 1000);
    if (!recordId || recordId.includes("/")) throw new HttpsError("invalid-argument", "打卡紀錄編號格式錯誤。");
    if (reason.length < 4) throw new HttpsError("invalid-argument", "永久刪除原因至少需要 4 個字元。");

    const recordRef = db.doc(`attendance/${recordId}`);
    const auditRef = db.collection("auditEvents").doc();
    let deletedRecord;
    let employee;
    let reopenedException = false;

    await db.runTransaction(async (transaction) => {
      const recordSnap = await transaction.get(recordRef);
      if (!recordSnap.exists) {
        throw new HttpsError("not-found", "打卡紀錄已不存在。", { reason: "attendance_record_missing" });
      }
      const attendance = recordSnap.data();
      const userId = cleanText(attendance.userId, 128);
      const date = cleanText(attendance.date, 10);
      if (!userId || !DATE_PATTERN.test(date)) {
        throw new HttpsError("failed-precondition", "打卡紀錄缺少員工或日期，無法安全重算。");
      }

      const employeeSnap = await transaction.get(db.doc(`users/${userId}`));
      if (!employeeSnap.exists) throw new HttpsError("failed-precondition", "找不到打卡紀錄對應的員工。");
      employee = { id: employeeSnap.id, ...employeeSnap.data() };

      const exceptionId = cleanText(attendance.exceptionId, 128) || `${date}_${userId}`;
      const exceptionRef = db.doc(`attendanceExceptions/${exceptionId}`);
      const exceptionSnap = await transaction.get(exceptionRef);

      transaction.delete(recordRef);
      if (exceptionSnap.exists && exceptionSnap.data().manualCorrectionRecordId === recordId) {
        transaction.update(exceptionRef, {
          manualCorrectionRecordId: FieldValue.delete(),
          status: "needs_more_info",
          updatedAt: FieldValue.serverTimestamp(),
          timeline: FieldValue.arrayUnion({
            action: "manual_correction_deleted",
            actorId: admin.id,
            reason,
            at: new Date().toISOString()
          })
        });
        reopenedException = true;
      }

      deletedRecord = {
        recordId,
        userId,
        userName: cleanText(attendance.userName || employee.name || employee.email, 120),
        department: cleanText(attendance.department || employee.department, 120),
        date,
        type: cleanText(attendance.type, 20),
        timestamp: attendance.timestamp || null,
        source: cleanText(attendance.source, 80)
      };
      transaction.create(auditRef, {
        action: "attendance.deleted",
        actorId: admin.id,
        actorName: admin.name || admin.email || "",
        department: deletedRecord.department,
        targetUserId: userId,
        details: {
          ...deletedRecord,
          reason,
          exceptionReopened: reopenedException
        },
        createdAt: FieldValue.serverTimestamp()
      });
    });

    const settingsSnap = await db.doc("workSettings/default").get();
    const settings = settingsSnap.exists ? settingsSnap.data() : {};
    await Promise.all([
      rebuildAttendanceDaily(employee, deletedRecord.date, settings),
      rebuildPunchGuard(employee.id, deletedRecord.date)
    ]);
    return {
      success: true,
      recordId,
      dailyRecordId: `${deletedRecord.date}_${employee.id}`,
      exceptionReopened: reopenedException
    };
  }

  async function saveWorkSettings(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const input = request.data || {};
    const shifts = Array.isArray(input.workShifts) ? input.workShifts.slice(0, 10) : [];
    if (!shifts.length) throw new HttpsError("invalid-argument", "至少需要一個班別。");
    const workShifts = shifts.map((shift, index) => {
      const normalized = {
        id: cleanText(shift.id, 80) || `shift_${index + 1}`,
        name: cleanText(shift.name, 120),
        workStart: cleanText(shift.workStart, 5),
        workEnd: cleanText(shift.workEnd, 5)
      };
      assertTime(normalized.workStart, "上班時間");
      assertTime(normalized.workEnd, "下班時間");
      if (!normalized.name || timeMinutes(normalized.workEnd) <= timeMinutes(normalized.workStart)) {
        throw new HttpsError("invalid-argument", "班別名稱必填，且下班時間必須晚於上班時間。");
      }
      return normalized;
    });
    const lunchStart = cleanText(input.lunchStart, 5);
    const lunchEnd = cleanText(input.lunchEnd, 5);
    assertTime(lunchStart, "午休開始");
    assertTime(lunchEnd, "午休結束");
    if (timeMinutes(lunchEnd) <= timeMinutes(lunchStart)) {
      throw new HttpsError("invalid-argument", "午休結束時間必須晚於開始時間。");
    }
    const payload = {
      workStart: workShifts[0].workStart,
      workEnd: workShifts[0].workEnd,
      workShifts,
      lunchStart,
      lunchEnd,
      standardHours: finiteNumber(input.standardHours, "標準工時", 1, 24),
      lateGraceMinutes: finiteNumber(input.lateGraceMinutes, "寬限分鐘", 0, 120),
      updatedBy: admin.id,
      updatedAt: FieldValue.serverTimestamp()
    };
    const ref = db.doc("workSettings/default");
    const beforeSnap = await ref.get();
    await ref.set(payload, { merge: true });
    await audit("work_settings.updated", admin, {
      before: beforeSnap.exists ? beforeSnap.data() : null,
      shiftCount: workShifts.length,
      calendarManagedSeparately: true
    });
    return { success: true };
  }

  function calendarYear(value) {
    const year = cleanText(value, 32);
    if (!/^\d{4}$/.test(year) || Number(year) < 2000 || Number(year) > 2100) {
      throw new HttpsError("invalid-argument", "年度必須介於 2000 到 2100 年。");
    }
    return year;
  }

  function normalizeCalendarDay(item, year) {
    const date = cleanText(item?.date, 10);
    const type = cleanText(item?.type, 30);
    if (!isCalendarDate(date) || !date.startsWith(`${year}-`) || !CALENDAR_DAY_TYPES.has(type)) {
      throw new HttpsError("invalid-argument", "年度行事曆日期或類型不正確。");
    }
    return { date, name: cleanText(item?.name, 120), type };
  }

  function normalizeCalendarClosure(item, year) {
    const date = cleanText(item?.date, 10);
    const time = cleanText(item?.time || item?.closeTime, 5);
    if (!isCalendarDate(date) || !date.startsWith(`${year}-`)) {
      throw new HttpsError("invalid-argument", "提早下班日期不屬於所選年度。");
    }
    assertTime(time, "提早下班時間");
    return { date, time, reason: cleanText(item?.reason, 200) };
  }

  async function readCalendar(transaction, year, includeManagedYears = false) {
    const yearRef = db.doc(`calendarYears/${year}`);
    const settingsRef = db.doc("workSettings/default");
    const [yearSnap, settingsSnap] = await Promise.all([transaction.get(yearRef), transaction.get(settingsRef)]);
    const managedSnap = includeManagedYears ? await transaction.get(db.collection("calendarYears")) : null;
    return {
      yearRef, settingsRef, yearSnap, settingsSnap,
      calendar: calendarSnapshotState(year, yearSnap, settingsSnap),
      managedCalendars: managedSnap ? managedSnap.docs.map((item) => ({ ...item.data(), year: item.id })) : null
    };
  }

  async function currentCalendar(year) {
    return db.runTransaction(async (transaction) => (await readCalendar(transaction, year)).calendar, { readOnly: true });
  }

  function assertCalendarRevision(value, expected) {
    if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
      throw new HttpsError("invalid-argument", "缺少有效的行事曆版本，請重新載入或預覽。");
    }
    if (value !== expected) {
      throw new HttpsError("failed-precondition", "行事曆或官方資料已變更，請重新預覽後再確認。");
    }
  }

  function persistCalendar(transaction, snapshot, admin, days, specialClosures, auditRef, action, details = {}, importedAdditions = null) {
    const { calendar, yearRef, yearSnap, settingsRef, settingsSnap } = snapshot;
    const payload = {
      year: calendar.year,
      days,
      specialClosures,
      updatedBy: admin.id,
      updatedAt: FieldValue.serverTimestamp()
    };
    if (yearSnap.exists) transaction.update(yearRef, payload);
    else transaction.create(yearRef, payload);
    const settings = settingsSnap.exists ? settingsSnap.data() : {};
    const calendarProjection = importedAdditions
      ? appendHolidayProjection(settings, importedAdditions)
      : projectManagedCalendars(settings, [
        ...snapshot.managedCalendars.filter((item) => item.year !== calendar.year),
        { year: calendar.year, days, specialClosures }
      ]);
    const projection = {
      ...calendarProjection,
      calendarUpdatedAt: FieldValue.serverTimestamp()
    };
    if (settingsSnap.exists) transaction.update(settingsRef, projection);
    else transaction.create(settingsRef, projection);
    transaction.create(auditRef, {
      action,
      actorId: admin.id,
      actorName: admin.name || admin.email || "",
      department: admin.department || "",
      targetUserId: "",
      details: {
        year: calendar.year,
        before: yearSnap.exists ? yearSnap.data() : null,
        migratedLegacy: !yearSnap.exists && calendar.migrated,
        dayCount: days.length,
        closureCount: specialClosures.length,
        ...details
      },
      createdAt: FieldValue.serverTimestamp()
    });
  }

  async function getAnnualCalendar(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    return currentCalendar(calendarYear(request.data?.year));
  }

  async function saveAnnualCalendar(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const input = request.data || {};
    const year = calendarYear(input.year);
    const dayMap = new Map((Array.isArray(input.days) ? input.days : [])
      .slice(0, 400).map((item) => normalizeCalendarDay(item, year)).map((item) => [item.date, item]));
    const closureMap = new Map((Array.isArray(input.specialClosures) ? input.specialClosures : [])
      .slice(0, 100).map((item) => normalizeCalendarClosure(item, year)).map((item) => [item.date, item]));
    const days = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
    const specialClosures = [...closureMap.values()].sort((a, b) => a.date.localeCompare(b.date));
    const auditRef = db.collection("auditEvents").doc();
    await db.runTransaction(async (transaction) => {
      const snapshot = await readCalendar(transaction, year, true);
      // The optional revision keeps existing callers compatible; the current UI always supplies it.
      if (Object.hasOwn(input, "revision")) assertCalendarRevision(input.revision, snapshot.calendar.revision);
      persistCalendar(transaction, snapshot, admin, days, specialClosures, auditRef, "annual_calendar.updated");
    });
    return { success: true, ...await currentCalendar(year) };
  }

  async function officialHolidays(year) {
    let source;
    try {
      source = await loadTaiwanHolidays(Number(year));
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      if (error?.code === "year-unavailable") {
        throw new HttpsError("failed-precondition", "官方尚未提供這個年度的假日資料。");
      }
      throw new HttpsError("unavailable", "無法取得官方假日資料，請稍後重新預覽。");
    }
    if (!source || typeof source.sourceUrl !== "string" || !Array.isArray(source.holidays)
      || source.holidays.length > 366) {
      throw new HttpsError("unavailable", "官方假日資料格式不正確，尚未儲存任何資料。");
    }
    const holidays = source.holidays.map((item) => {
      if (typeof item?.date !== "string" || typeof item?.name !== "string" || !item.name.trim()
        || item.type !== "holiday" || !isCalendarDate(item.date) || !item.date.startsWith(`${year}-`)
        || item.name.length > 120) {
        throw new HttpsError("unavailable", "官方假日日期或名稱不正確，尚未儲存任何資料。");
      }
      return { date: item.date, name: item.name.trim(), type: "holiday" };
    }).sort((a, b) => a.date.localeCompare(b.date));
    if (new Set(holidays.map((item) => item.date)).size !== holidays.length) {
      throw new HttpsError("unavailable", "官方假日資料有重複日期，尚未儲存任何資料。");
    }
    return { sourceUrl: source.sourceUrl, holidays };
  }

  async function previewTaiwanHolidayImport(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const year = calendarYear(request.data?.year);
    const [snapshot, source] = await Promise.all([
      db.runTransaction((transaction) => readCalendar(transaction, year), { readOnly: true }), officialHolidays(year)
    ]);
    return officialImportPreview(snapshot.calendar, source, snapshot.settingsSnap.exists ? snapshot.settingsSnap.data() : {});
  }

  async function saveTaiwanHolidayImport(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const input = request.data || {};
    const year = calendarYear(input.year);
    if (!Array.isArray(input.additions) || input.additions.length > 366) {
      throw new HttpsError("invalid-argument", "請提交預覽中選取的新增假日。");
    }
    const selected = input.additions.map((item) => {
      if (typeof item?.date !== "string" || !isCalendarDate(item.date) || !item.date.startsWith(`${year}-`)
        || typeof item?.name !== "string" || !item.name.trim() || item.name.length > 120 || item.type !== "holiday") {
        throw new HttpsError("invalid-argument", "新增假日必須完整符合所選年度的官方預覽。");
      }
      return { date: item.date, name: item.name.trim(), type: "holiday" };
    });
    if (new Set(selected.map((item) => item.date)).size !== selected.length) {
      throw new HttpsError("invalid-argument", "新增假日不可包含重複日期。");
    }
    const source = await officialHolidays(year);
    const auditRef = db.collection("auditEvents").doc();
    await db.runTransaction(async (transaction) => {
      const snapshot = await readCalendar(transaction, year);
      const preview = officialImportPreview(snapshot.calendar, source, snapshot.settingsSnap.exists ? snapshot.settingsSnap.data() : {});
      assertCalendarRevision(input.revision, preview.revision);
      const eligible = new Map(preview.additions.map((item) => [item.date, item]));
      for (const item of selected) {
        if (eligible.get(item.date)?.name !== item.name) {
          throw new HttpsError("failed-precondition", "提交日期不是預覽中的無衝突新增假日，請重新預覽。");
        }
      }
      if (!selected.length) return;
      const days = [...snapshot.calendar.days, ...selected].sort((a, b) => a.date.localeCompare(b.date));
      // Company closures, makeup days and existing names are retained exactly as previewed.
      persistCalendar(transaction, snapshot, admin, days, snapshot.calendar.specialClosures, auditRef,
        "annual_calendar.official_holidays_imported", { sourceUrl: source.sourceUrl, addedDates: selected.map((item) => item.date) }, selected);
    });
    return { ...await currentCalendar(year), addedCount: selected.length };
  }
  async function saveCompanyEvent(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const input = request.data || {};
    const eventId = cleanText(input.eventId, 128);
    const title = cleanText(input.title, 120);
    const category = cleanText(input.category, 40);
    const startDate = cleanText(input.startDate, 10);
    const endDate = cleanText(input.endDate, 10);
    const allDay = input.allDay !== false;
    const startTime = allDay ? "" : cleanText(input.startTime, 5);
    const endTime = allDay ? "" : cleanText(input.endTime, 5);

    if (!title) throw new HttpsError("invalid-argument", "活動標題為必填欄位。");
    if (!COMPANY_EVENT_CATEGORIES.has(category)) {
      throw new HttpsError("invalid-argument", "公司活動類型不正確。");
    }
    if (!isCalendarDate(startDate) || !isCalendarDate(endDate) || endDate < startDate) {
      throw new HttpsError("invalid-argument", "活動日期格式錯誤，且結束日期不得早於開始日期。");
    }
    if (!allDay) {
      assertTime(startTime, "活動開始時間");
      assertTime(endTime, "活動結束時間");
      if (startDate === endDate && timeMinutes(endTime) <= timeMinutes(startTime)) {
        throw new HttpsError("invalid-argument", "同日活動的結束時間必須晚於開始時間。");
      }
    }

    const collection = db.collection("companyEvents");
    const ref = eventId ? collection.doc(eventId) : collection.doc();
    const beforeSnap = await ref.get();
    if (eventId && !beforeSnap.exists) {
      throw new HttpsError("failed-precondition", "公司活動已不存在。");
    }
    const payload = {
      title,
      category,
      startDate,
      endDate,
      allDay,
      startTime,
      endTime,
      description: cleanText(input.description, 1000),
      isActive: input.isActive !== false,
      updatedBy: admin.id,
      updatedByName: cleanText(admin.name || admin.email, 120),
      updatedAt: FieldValue.serverTimestamp()
    };
    if (!beforeSnap.exists) {
      payload.createdBy = admin.id;
      payload.createdByName = cleanText(admin.name || admin.email, 120);
      payload.createdAt = FieldValue.serverTimestamp();
    }
    await ref.set(payload, { merge: true });
    await audit(beforeSnap.exists ? "company_event.updated" : "company_event.created", admin, {
      eventId: ref.id,
      before: beforeSnap.exists ? beforeSnap.data() : null,
      event: { title, category, startDate, endDate, allDay, startTime, endTime }
    });
    return {
      success: true,
      event: {
        id: ref.id,
        title,
        category,
        startDate,
        endDate,
        allDay,
        startTime,
        endTime,
        description: payload.description,
        isActive: payload.isActive
      }
    };
  }

  async function deleteCompanyEvent(request) {
    const admin = await profileFor(request.auth.uid);
    requireAdmin(admin);
    const eventId = cleanText(request.data?.eventId, 128);
    if (!eventId) throw new HttpsError("invalid-argument", "缺少公司活動識別碼。");
    const ref = db.collection("companyEvents").doc(eventId);
    const beforeSnap = await ref.get();
    if (!beforeSnap.exists) throw new HttpsError("failed-precondition", "公司活動已不存在。");
    await ref.delete();
    await audit("company_event.deleted", admin, { eventId, event: beforeSnap.data() });
    return { success: true, eventId };
  }

  return {
    createEmployeeAccount,
    updateEmployee,
    reviewHrRequest,
    recalculateOvertimeRequest,
    voidApprovedLeave,
    voidApprovedOvertime,
    saveWorkSettings,
    getAnnualCalendar,
    saveAnnualCalendar,
    previewTaiwanHolidayImport,
    saveTaiwanHolidayImport,
    saveCompanyEvent,
    deleteCompanyEvent,
    deleteAttendanceRecord
  };
}

module.exports = { createAdminHandlers };
