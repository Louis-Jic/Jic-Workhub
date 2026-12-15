"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { FieldValue } = require("firebase-admin/firestore");
const { createAdminHandlers } = require("../src/lib/admin-service");

function fakeFirestore(initial) {
  const documents = new Map(Object.entries(initial));
  let nextId = 1;
  const snapshot = (path) => ({
    id: path.split("/").at(-1),
    exists: documents.has(path),
    data: () => documents.get(path),
    ref: doc(path)
  });
  function doc(path) {
    return {
      id: path.split("/").at(-1),
      path,
      get: async () => snapshot(path),
      set: async (data, options = {}) => documents.set(path, options.merge ? { ...(documents.get(path) || {}), ...data } : data),
      delete: async () => documents.delete(path)
    };
  }
  return {
    documents,
    doc,
    collection(name) {
      return {
        doc(id = `auto-${nextId++}`) { return doc(`${name}/${id}`); },
        async get() {
          const docs = [...documents.keys()].filter((path) => path.startsWith(`${name}/`) && path.split("/").length === 2).map(snapshot);
          return { docs, size: docs.length };
        }
      };
    },
    async runTransaction(handler) {
      return handler({
        get: async (ref) => ref.path ? snapshot(ref.path) : ref.get(),
        delete: (ref) => documents.delete(ref.path),
        create: (ref, data) => {
          if (documents.has(ref.path)) throw new Error("already exists");
          documents.set(ref.path, data);
        },
        update: (ref, data) => documents.set(ref.path, { ...(documents.get(ref.path) || {}), ...data })
      });
    }
  };
}

function handlersFor(db, calls, role = "admin") {
  return createAdminHandlers({
    db,
    audit: async () => {},
    cleanText: (value, max = 500) => String(value || "").trim().slice(0, max),
    profileFor: async (uid) => uid === "actor"
      ? { id: uid, name: "管理員", role, department: "IT" }
      : { id: uid, name: "員工", role: "employee", department: "IT" },
    requireAdmin: (profile) => {
      if (profile.role !== "admin") throw new Error("只有管理員可以執行此操作");
    },
    requireReviewer: () => {},
    rebuildAttendanceDaily: async (...args) => calls.daily.push(args),
    rebuildPunchGuard: async (...args) => calls.guard.push(args)
  });
}

test("admin permanently deletes attendance, audits it and reopens its correction case", async () => {
  const db = fakeFirestore({
    "attendance/r1": {
      userId: "u1",
      userName: "員工",
      department: "IT",
      date: "2026-07-31",
      type: "checkIn",
      source: "manager_approved_exception",
      exceptionId: "2026-07-31_u1",
      timestamp: new Date("2026-07-31T01:00:00.000Z")
    },
    "users/u1": { name: "員工", department: "IT", role: "employee" },
    "attendanceExceptions/2026-07-31_u1": { status: "approved", manualCorrectionRecordId: "r1", timeline: [] },
    "workSettings/default": { workStart: "09:00", workEnd: "18:00" }
  });
  const calls = { daily: [], guard: [] };
  const handlers = handlersFor(db, calls);

  const result = await handlers.deleteAttendanceRecord({
    auth: { uid: "actor" },
    data: { recordId: "r1", reason: "刪除測試打卡" }
  });

  assert.equal(result.success, true);
  assert.equal(result.exceptionReopened, true);
  assert.equal(db.documents.has("attendance/r1"), false);
  assert.equal(db.documents.get("attendanceExceptions/2026-07-31_u1").status, "needs_more_info");
  const auditRows = [...db.documents.entries()].filter(([path]) => path.startsWith("auditEvents/"));
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0][1].action, "attendance.deleted");
  assert.equal(auditRows[0][1].details.reason, "刪除測試打卡");
  assert.equal(calls.daily.length, 1);
  assert.deepEqual(calls.guard[0], ["u1", "2026-07-31"]);

  await assert.rejects(() => handlers.deleteAttendanceRecord({
    auth: { uid: "actor" },
    data: { recordId: "r1", reason: "再次刪除測試打卡" }
  }), /打卡紀錄已不存在/);
  assert.equal([...db.documents.keys()].filter((path) => path.startsWith("auditEvents/")).length, 1);
});

test("non-admin cannot permanently delete attendance", async () => {
  const db = fakeFirestore({ "attendance/r1": { userId: "u1", date: "2026-07-31" } });
  const handlers = handlersFor(db, { daily: [], guard: [] }, "manager");
  await assert.rejects(() => handlers.deleteAttendanceRecord({
    auth: { uid: "actor" },
    data: { recordId: "r1", reason: "刪除測試打卡" }
  }), /只有管理員/);
  assert.equal(db.documents.has("attendance/r1"), true);
});

test("approving two-day overtime records sixteen hours and credits compensatory leave", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot1": {
      userId: "u1",
      department: "IT",
      startTime: new Date("2026-10-17T01:00:00Z"),
      endTime: new Date("2026-10-18T10:00:00Z"),
      hours: 8,
      convertToCompTime: true,
      status: "pending"
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 0 },
    "workSettings/default": { lunchStart: "12:00", lunchEnd: "13:00" }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  await handlers.reviewHrRequest({
    auth: { uid: "actor" },
    data: { collectionName: "overtimeRequests", requestId: "ot1", status: "approved" }
  });

  const request = db.documents.get("overtimeRequests/ot1");
  assert.equal(request.hours, 16);
  assert.equal(request.status, "approved");
  assert.equal(request.maxOvertimeHoursPerDay, 8);
  assert.ok(db.documents.get("users/u1").compensatoryLeaveHours);
});

test("admin voids approved overtime and reverses its stored compensatory hours exactly once", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot1": {
      userId: "u1", department: "IT", status: "approved",
      hours: 12, convertToCompTime: true
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 16 }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  const result = await handlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot1", reason: "原加班紀錄輸入錯誤" }
  });

  assert.deepEqual(result, { reversedCompTimeHours: 12, convertToCompTime: true });
  const overtime = db.documents.get("overtimeRequests/ot1");
  assert.equal(overtime.status, "voided");
  assert.equal(overtime.voidReason, "原加班紀錄輸入錯誤");
  assert.equal(overtime.voidedBy, "actor");
  assert.equal(overtime.reversedCompTimeHours, 12);
  assert.ok(db.documents.get("users/u1").compensatoryLeaveHours.isEqual(FieldValue.increment(-12)));
  const auditRows = [...db.documents.entries()].filter(([path]) => path.startsWith("auditEvents/"));
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0][1].action, "overtime_request.voided");
  assert.equal(auditRows[0][1].targetUserId, "u1");
  assert.equal(auditRows[0][1].details.reversedCompTimeHours, 12);

  await assert.rejects(() => handlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot1", reason: "再次設為無效" }
  }), /已不是已核准狀態/);
  assert.equal([...db.documents.keys()].filter((path) => path.startsWith("auditEvents/")).length, 1);
});

test("voiding overtime without compensatory leave does not change the employee balance", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot2": {
      userId: "u1", department: "IT", status: "approved",
      hours: 7, convertToCompTime: false
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 3 }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  const result = await handlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot2", reason: "取消加班費申請" }
  });

  assert.deepEqual(result, { reversedCompTimeHours: 0, convertToCompTime: false });
  assert.equal(db.documents.get("overtimeRequests/ot2").status, "voided");
  assert.equal(db.documents.get("users/u1").compensatoryLeaveHours, 3);
});

test("voiding overtime rejects spent compensatory hours without changing the request", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot3": {
      userId: "u1", department: "IT", status: "approved",
      hours: 8, convertToCompTime: true
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 4 }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  await assert.rejects(() => handlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot3", reason: "取消此張加班單" }
  }), (error) => error.code === "failed-precondition" && /補休餘額不足/.test(error.message));
  assert.equal(db.documents.get("overtimeRequests/ot3").status, "approved");
  assert.equal(db.documents.get("users/u1").compensatoryLeaveHours, 4);
  assert.equal([...db.documents.keys()].filter((path) => path.startsWith("auditEvents/")).length, 0);
});

test("only admins can void approved overtime with a nonempty reason", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot4": {
      userId: "u1", department: "IT", status: "approved",
      hours: 8, convertToCompTime: true
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 8 }
  });
  const adminHandlers = handlersFor(db, { daily: [], guard: [] });
  const managerHandlers = handlersFor(db, { daily: [], guard: [] }, "manager");

  await assert.rejects(() => managerHandlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot4", reason: "取消此張加班單" }
  }), /只有管理員/);
  await assert.rejects(() => adminHandlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot4", reason: "  " }
  }), /無效原因都是必填/);
  assert.equal(db.documents.get("overtimeRequests/ot4").status, "approved");
  assert.equal([...db.documents.keys()].filter((path) => path.startsWith("auditEvents/")).length, 0);
});

test("pending overtime cannot be voided", async () => {
  const db = fakeFirestore({
    "overtimeRequests/ot5": {
      userId: "u1", department: "IT", status: "pending",
      hours: 8, convertToCompTime: true
    },
    "users/u1": { name: "員工", department: "IT", compensatoryLeaveHours: 8 }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  await assert.rejects(() => handlers.voidApprovedOvertime({
    auth: { uid: "actor" },
    data: { requestId: "ot5", reason: "取消待審加班單" }
  }), /已不是已核准狀態/);
  assert.equal(db.documents.get("overtimeRequests/ot5").status, "pending");
  assert.equal(db.documents.get("users/u1").compensatoryLeaveHours, 8);
  assert.equal([...db.documents.keys()].filter((path) => path.startsWith("auditEvents/")).length, 0);
});

test("admin can create, update and delete a company event", async () => {
  const db = fakeFirestore({});
  const handlers = handlersFor(db, { daily: [], guard: [] });

  const created = await handlers.saveCompanyEvent({
    auth: { uid: "actor" },
    data: {
      title: "2026-Q3 季會",
      category: "company_activity",
      startDate: "2026-10-12",
      endDate: "2026-10-12",
      allDay: true,
      description: "第三季公司會議",
      isActive: true
    }
  });

  assert.equal(created.success, true);
  assert.equal(created.event.title, "2026-Q3 季會");
  assert.equal(db.documents.get(`companyEvents/${created.event.id}`).createdBy, "actor");

  const updated = await handlers.saveCompanyEvent({
    auth: { uid: "actor" },
    data: {
      eventId: created.event.id,
      title: "2026-Q3 季會暨盤點說明",
      category: "meeting",
      startDate: "2026-10-12",
      endDate: "2026-10-12",
      allDay: false,
      startTime: "09:30",
      endTime: "11:30",
      description: "更新後說明",
      isActive: true
    }
  });

  assert.equal(updated.event.category, "meeting");
  assert.equal(updated.event.startTime, "09:30");
  assert.equal(db.documents.get(`companyEvents/${created.event.id}`).title, "2026-Q3 季會暨盤點說明");

  const deleted = await handlers.deleteCompanyEvent({
    auth: { uid: "actor" },
    data: { eventId: created.event.id }
  });
  assert.equal(deleted.success, true);
  assert.equal(db.documents.has(`companyEvents/${created.event.id}`), false);
});

test("company events reject invalid dates and non-admin changes", async () => {
  const db = fakeFirestore({});
  const adminHandlers = handlersFor(db, { daily: [], guard: [] });
  await assert.rejects(() => adminHandlers.saveCompanyEvent({
    auth: { uid: "actor" },
    data: {
      title: "日期錯誤",
      category: "inventory",
      startDate: "2026-10-13",
      endDate: "2026-10-12",
      allDay: true
    }
  }), /結束日期不得早於開始日期/);

  const managerHandlers = handlersFor(db, { daily: [], guard: [] }, "manager");
  await assert.rejects(() => managerHandlers.saveCompanyEvent({
    auth: { uid: "actor" },
    data: {
      title: "主管不可新增",
      category: "other",
      startDate: "2026-10-12",
      endDate: "2026-10-12",
      allDay: true
    }
  }), /只有管理員/);
});

test("annual calendar migrates legacy settings and rebuilds the shared cache", async () => {
  const db = fakeFirestore({
    "workSettings/default": {
      workStart: "09:00",
      holidayDates: ["2026-10-09", "2027-01-01"],
      specialClosureDates: [{ date: "2026-07-10", closeTime: "17:00", reason: "颱風" }]
    }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });

  const legacy = await handlers.getAnnualCalendar({ auth: { uid: "actor" }, data: { year: "2026" } });
  assert.equal(legacy.migrated, true);
  assert.deepEqual(legacy.days.map((item) => item.date), ["2026-10-09"]);
  assert.equal(legacy.specialClosures[0].time, "17:00");

  const saved = await handlers.saveAnnualCalendar({
    auth: { uid: "actor" },
    data: {
      year: "2026",
      days: [
        { date: "2026-10-09", name: "國慶補假", type: "holiday" },
        { date: "2026-10-10", name: "公司休息日", type: "company_rest" },
        { date: "2026-10-17", name: "補班", type: "makeup_workday" }
      ],
      specialClosures: [{ date: "2026-07-10", time: "17:00", reason: "颱風" }]
    }
  });

  assert.equal(saved.success, true);
  assert.equal(db.documents.get("calendarYears/2026").days.length, 3);
  assert.deepEqual(db.documents.get("workSettings/default").holidayDates, ["2026-10-09", "2026-10-10", "2027-01-01"]);
  assert.deepEqual(db.documents.get("workSettings/default").makeupWorkDates, ["2026-10-17"]);
  assert.deepEqual(db.documents.get("workSettings/default").specialClosureDates, [
    { date: "2026-07-10", closeTime: "17:00", reason: "颱風" }
  ]);
});

test("annual calendar rejects dates outside the selected year", async () => {
  const handlers = handlersFor(fakeFirestore({}), { daily: [], guard: [] });
  await assert.rejects(() => handlers.saveAnnualCalendar({
    auth: { uid: "actor" },
    data: {
      year: "2026",
      days: [{ date: "2027-01-01", name: "跨年度", type: "holiday" }]
    }
  }), /不正確/);
});
