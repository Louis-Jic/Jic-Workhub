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

function handlersFor(db, calls, role = "admin", overrides = {}) {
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
    rebuildPunchGuard: async (...args) => calls.guard.push(args),
    ...overrides
  });
}

test("請假核准人取自登入的審核者，即使直屬主管或送出資料的姓名不同", async () => {
  const db = fakeFirestore({
    "users/u1": { name: "申請人" },
    "leaveRequests/leave1": {
      userId: "u1", managerId: "manager", managerName: "直屬主管",
      leaveType: "personal", status: "pending", hours: 2,
      startTime: "2026-12-14T09:00:00+08:00", endTime: "2026-12-14T11:00:00+08:00"
    }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] });
  await handlers.reviewHrRequest({
    auth: { uid: "actor" },
    data: { collectionName: "leaveRequests", requestId: "leave1", status: "approved", approvedByName: "其他人" }
  });
  const leave = db.documents.get("leaveRequests/leave1");
  assert.equal(leave.approvedBy, "actor");
  assert.equal(leave.approvedByName, "管理員");
});

test("審核跨颱風假的假單時核對適用地區與時數，保留已免扣的日期", async () => {
  const makeDb = (workRegion, hours) => fakeFirestore({
    "users/u1": { workRegion, annualLeaveHours: 24 },
    "workSettings/default": { typhoonDays: [{ date: "2026-12-14", name: "颱風假", regions: ["north"] }] },
    "leaveRequests/typhoon-review": { userId: "u1", leaveType: "annual", status: "pending", hours,
      startTime: "2026-12-14T09:00:00+08:00", endTime: "2026-12-15T18:00:00+08:00",
      workStart: "09:00", workEnd: "18:00" }
  });
  const request = { auth: { uid: "actor" }, data: { collectionName: "leaveRequests", requestId: "typhoon-review", status: "approved" } };
  const approve = (db) => handlersFor(db, { daily: [], guard: [] }).reviewHrRequest(request);

  const stale = makeDb("north", 16);
  await assert.rejects(approve(stale), { code: "failed-precondition" });
  assert.equal(stale.documents.get("users/u1").annualLeaveHours, 24);
  assert.equal(stale.documents.get("leaveRequests/typhoon-review").status, "pending");

  const unknown = makeDb("", 16);
  await assert.rejects(approve(unknown), { code: "failed-precondition" });

  const affected = makeDb("north", 8);
  await approve(affected);
  assert.deepEqual(affected.documents.get("leaveRequests/typhoon-review").typhoonExcludedDates, ["2026-12-14"]);
  assert.equal(affected.documents.get("leaveRequests/typhoon-review").hours, 8);

  const unaffected = makeDb("south", 16);
  await approve(unaffected);
  assert.equal(unaffected.documents.get("leaveRequests/typhoon-review").typhoonExcludedDates, undefined);
});

test("員工新增與編輯可設定地區與到職日期，省略欄位時保留原設定", async () => {
  const db = fakeFirestore({});
  const auditRows = [];
  const auth = {
    createUser: async () => ({ uid: "u1" }),
    getUser: async () => ({ displayName: "測試員工", disabled: false, customClaims: {} }),
    updateUser: async () => {},
    setCustomUserClaims: async () => {}
  };
  const handlers = handlersFor(db, { daily: [], guard: [] }, "admin", {
    audit: async (action, actor, details) => auditRows.push({ action, details }),
    getAuthClient: () => auth
  });
  const authContext = { uid: "actor" };
  const employee = { name: "測試員工", department: "測試部門", workMode: "office" };
  const newEmployee = { ...employee, email: "employee@example.test", password: "測試員工密碼12345678" };
  const editEmployee = {
    ...employee,
    userId: "u1",
    role: "employee",
    annualLeaveHours: 56,
    compensatoryLeaveHours: 0
  };

  await assert.rejects(
    () => handlers.createEmployeeAccount({ auth: authContext, data: { ...newEmployee, workRegion: "east" } }),
    { code: "invalid-argument" }
  );
  await assert.rejects(
    () => handlers.createEmployeeAccount({ auth: authContext, data: { ...newEmployee, startDate: "2027-02-29" } }),
    { code: "invalid-argument" }
  );
  assert.equal(db.documents.has("users/u1"), false);

  await handlers.createEmployeeAccount({ auth: authContext, data: { ...newEmployee, workRegion: "north", startDate: "2026-12-15" } });
  assert.equal(db.documents.get("users/u1").workRegion, "north");
  assert.equal(db.documents.get("users/u1").startDate, "2026-12-15");
  assert.equal(auditRows.at(-1).details.startDate, "2026-12-15");

  await handlers.updateEmployee({ auth: authContext, data: editEmployee });
  assert.equal(db.documents.get("users/u1").workRegion, "north");
  assert.equal(db.documents.get("users/u1").startDate, "2026-12-15");

  await assert.rejects(
    () => handlers.updateEmployee({ auth: authContext, data: { ...editEmployee, workRegion: ["north"] } }),
    { code: "invalid-argument" }
  );
  assert.equal(db.documents.get("users/u1").workRegion, "north");
  for (const startDate of [null, ["2027-01-01"], "2027-01-01T00:00:00Z", "2027-1-1"]) {
    await assert.rejects(
      () => handlers.updateEmployee({ auth: authContext, data: { ...editEmployee, startDate } }),
      { code: "invalid-argument" }
    );
  }
  assert.equal(db.documents.get("users/u1").startDate, "2026-12-15");

  await handlers.updateEmployee({ auth: authContext, data: { ...editEmployee, workRegion: "central", startDate: "2028-02-29" } });
  assert.equal(db.documents.get("users/u1").workRegion, "central");
  assert.equal(db.documents.get("users/u1").startDate, "2028-02-29");
  assert.equal(auditRows.at(-1).details.before.workRegion, "north");
  assert.equal(auditRows.at(-1).details.after.workRegion, "central");
  assert.equal(auditRows.at(-1).details.before.startDate, "2026-12-15");
  assert.equal(auditRows.at(-1).details.after.startDate, "2028-02-29");

  await handlers.updateEmployee({ auth: authContext, data: { ...editEmployee, workRegion: "", startDate: "" } });
  assert.equal(db.documents.get("users/u1").workRegion, "");
  assert.equal(db.documents.get("users/u1").startDate, "");
});

test("新增和完整編輯支援零號、未編號與省略保留，重號時不建立帳號", async () => {
  const db = fakeFirestore({});
  const audits = [];
  let created = 0;
  const auth = {
    createUser: async () => ({ uid: "u" + ++created }),
    getUser: async () => ({ displayName: "測試員工", disabled: false, customClaims: {} }),
    updateUser: async () => {},
    setCustomUserClaims: async () => {}
  };
  const handlers = handlersFor(db, {}, "admin", {
    getAuthClient: () => auth,
    audit: async (action, actor, details) => audits.push(details)
  });
  const base = { name: "測試員工", department: "測試部門" };
  const create = (employeeNumber) => handlers.createEmployeeAccount({
    auth: { uid: "actor" },
    data: { ...base, email: `employee${created + 1}@example.test`, password: "測試密碼12345678", employeeNumber }
  });
  const edit = (extra) => handlers.updateEmployee({
    auth: { uid: "actor" },
    data: { ...base, userId: "u1", role: "employee", annualLeaveHours: 24, compensatoryLeaveHours: 4, ...extra }
  });
  await assert.rejects(create(-1), { code: "invalid-argument" });
  assert.equal(created, 0);
  assert.deepEqual(await create(0), { userId: "u1", employeeNumber: 0 });
  assert.equal(db.documents.get("users/u1").employeeNumber, 0);
  assert.equal(audits.at(-1).employeeNumber, 0);
  await assert.rejects(create(0), { code: "failed-precondition", message: /員工序號 0/ });
  assert.equal(created, 1);
  assert.equal(db.documents.has("users/u2"), false);
  assert.deepEqual(await create(null), { userId: "u2", employeeNumber: null });
  assert.deepEqual(await create(undefined), { userId: "u3" });
  assert.equal(Object.hasOwn(db.documents.get("users/u3"), "employeeNumber"), false);
  assert.deepEqual(await edit({}), { success: true });
  assert.equal(db.documents.get("users/u1").employeeNumber, 0);
  assert.deepEqual(await edit({ employeeNumber: 7 }), { success: true, employeeNumber: 7 });
  assert.equal(audits.at(-1).before.employeeNumber, 0);
  assert.equal(audits.at(-1).after.employeeNumber, 7);
  assert.deepEqual(await edit({ employeeNumber: null }), { success: true, employeeNumber: null });
  assert.equal(db.documents.get("users/u1").employeeNumber, null);
  assert.equal(audits.at(-1).after.employeeNumber, null);
});

test("建立登入帳號期間若序號已被使用，撤回新帳號並保留原有序號", async () => {
  const db = fakeFirestore({});
  const removed = [];
  const auth = {
    createUser: async () => {
      await db.doc("users/other").set({ isActive: true, employeeNumber: 0 });
      return { uid: "new" };
    },
    setCustomUserClaims: async () => {},
    deleteUser: async (uid) => removed.push(uid)
  };
  const handlers = handlersFor(db, {}, "admin", { getAuthClient: () => auth });
  await assert.rejects(handlers.createEmployeeAccount({
    auth: { uid: "actor" },
    data: { name: "新人", department: "測試", email: "new@example.test", password: "測試密碼12345678", employeeNumber: 0 }
  }), { code: "failed-precondition" });
  assert.deepEqual(removed, ["new"]);
  assert.equal(db.documents.has("users/new"), false);
  assert.equal(db.documents.get("users/other").employeeNumber, 0);
});

test("管理員單獨修改序號只寫入序號和更新資訊，停用者不占用序號", async () => {
  const original = {
    name: "員工", department: "測試", role: "employee", isActive: true, annualLeaveHours: 0,
    compensatoryLeaveHours: 12, workRegion: "central", startDate: "2026-05-10", managerId: "actor"
  };
  const db = fakeFirestore({
    "users/u1": original,
    "users/u2": { isActive: false, employeeNumber: 0 },
    "users/u3": { employeeNumber: 11 }
  });
  const audits = [];
  const update = (employeeNumber, role = "admin") => handlersFor(db, {}, role, {
    getAuthClient: () => assert.fail("單獨設定序號不應存取登入帳號"),
    audit: async (action, actor, details) => audits.push({ action, details })
  }).updateEmployee({ auth: { uid: "actor" }, data: { userId: "u1", employeeNumber } });
  await assert.rejects(update(1, "manager"), /只有管理員/);
  for (const value of [-1, 0.5, "0", "", false, [], {}, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(update(value), { code: "invalid-argument" });
  }
  await assert.rejects(update(11), { code: "failed-precondition", message: /員工序號 11/ });
  assert.equal(audits.length, 0);
  assert.deepEqual(db.documents.get("users/u1"), original);
  assert.deepEqual(await update(0), { success: true, employeeNumber: 0 });
  assert.deepEqual(db.documents.get("users/u2"), { isActive: false, employeeNumber: 0 });
  const { updatedAt, ...saved } = db.documents.get("users/u1");
  assert.ok(updatedAt);
  assert.deepEqual(saved, { ...original, employeeNumber: 0, updatedBy: "actor" });
  assert.equal(audits[0].action, "employee.updated");
  assert.equal(audits[0].details.before.employeeNumber, null);
  assert.equal(audits[0].details.after.employeeNumber, 0);
  await update(0);
  assert.deepEqual(await update(null), { success: true, employeeNumber: null });
  assert.equal(audits.at(-1).details.before.employeeNumber, 0);
  assert.equal(audits.at(-1).details.after.employeeNumber, null);
  await update(Number.MAX_SAFE_INTEGER);
  assert.equal(db.documents.get("users/u1").employeeNumber, Number.MAX_SAFE_INTEGER);
});

test("離職停用後可將零號給新人，舊版重新啟用時須先處理重號", async () => {
  const base = { name: "原員工", department: "測試", role: "employee", annualLeaveHours: 0, compensatoryLeaveHours: 8 };
  const db = fakeFirestore({ "users/old": { ...base, employeeNumber: 0, isActive: true } });
  const loginChanges = [];
  const auth = {
    createUser: async () => ({ uid: "new" }),
    getUser: async () => ({ disabled: loginChanges.at(-1) ?? false, customClaims: {} }),
    updateUser: async (uid, changes) => loginChanges.push(changes.disabled),
    setCustomUserClaims: async () => {}
  };
  const handlers = handlersFor(db, {}, "admin", { getAuthClient: () => auth });
  const edit = (extra) => handlers.updateEmployee({
    auth: { uid: "actor" }, data: { ...base, userId: "old", ...extra }
  });
  await edit({ isActive: false });
  assert.equal(db.documents.get("users/old").employeeNumber, 0);
  await handlers.createEmployeeAccount({
    auth: { uid: "actor" },
    data: { name: "新人", department: "測試", email: "new@example.test", password: "測試密碼12345678", employeeNumber: 0 }
  });
  await edit({ name: "停用員工" });
  assert.equal(db.documents.get("users/old").isActive, false);
  await assert.rejects(edit({ isActive: true }), { code: "failed-precondition", message: /員工序號 0/ });
  assert.deepEqual(loginChanges, [true, true]);
  assert.equal(db.documents.get("users/old").isActive, false);
  assert.equal(db.documents.get("users/old").employeeNumber, 0);
  assert.equal(db.documents.get("users/new").employeeNumber, 0);
  assert.deepEqual(await edit({ isActive: true, employeeNumber: 1 }), { success: true, employeeNumber: 1 });
  assert.equal(loginChanges.at(-1), false);
  assert.equal(db.documents.get("users/old").isActive, true);
  assert.equal(db.documents.get("users/old").employeeNumber, 1);
});

test("重新啟用過程中序號被占用，交易再次檢查並復原登入狀態", async () => {
  const db = fakeFirestore({ "users/old": { isActive: false, employeeNumber: 5 } });
  const loginChanges = [];
  const auth = {
    getUser: async () => {
      await db.doc("users/other").set({ isActive: true, employeeNumber: 5 });
      return { disabled: true, customClaims: {} };
    },
    updateUser: async (uid, data) => loginChanges.push(data.disabled),
    setCustomUserClaims: async () => {}
  };
  const handlers = handlersFor(db, {}, "admin", { getAuthClient: () => auth });
  await assert.rejects(handlers.updateEmployee({
    auth: { uid: "actor" },
    data: {
      userId: "old", name: "原員工", department: "測試", role: "employee", isActive: true,
      annualLeaveHours: 0, compensatoryLeaveHours: 8
    }
  }), { code: "failed-precondition", message: /員工序號 5/ });
  assert.deepEqual(loginChanges, [false, true]);
  assert.deepEqual(db.documents.get("users/old"), { isActive: false, employeeNumber: 5 });
});

function employeeImportFixture(role = "admin") {
  const db = fakeFirestore({
    "users/actor": { name: "管理員", email: "admin@example.test", role, department: "管理部" },
    "users/another-admin": { name: "另一位管理員", email: "other-admin@example.test", role: "admin", department: "管理部" },
    "users/u1": {
      email: "First@example.test", name: "甲員工", department: "管理部", annualLeaveHours: 16,
      compensatoryLeaveHours: 5.5, role: "manager", isActive: true, workRegion: "north", startDate: "2024-06-01"
    },
    "users/u2": { email: "second@example.test", name: "乙員工", department: "業務部", annualLeaveHours: 12 }
  });
  const handlers = handlersFor(db, { daily: [], guard: [] }, role, {
    profileFor: async (uid) => ({ id: uid, ...db.documents.get("users/" + uid) }),
    getAuthClient: () => assert.fail("員工資料批次匯入不應變更登入帳號")
  });
  return { db, handlers };
}

function employeeImportRequest(rows, version, uid = "actor") {
  return { auth: { uid }, data: { rows, version } };
}

test("員工匯入預覽不寫入，確認後只更新有差異的欄位並為每人留下稽核", async () => {
  const { db, handlers } = employeeImportFixture();
  const rows = [
    {
      line: 2, userId: "u1", email: "first@example.test",
      fields: {
        name: "甲員工更名", department: "財務部", workRegion: "南部", startDate: "2028/2/29",
        annualLeaveHours: "0", compensatoryLeaveHours: " "
      }
    },
    { line: 3, email: " second@example.test ", fields: { compensatoryLeaveHours: "2.5" } },
    { line: 4, email: "admin@example.test", fields: { workRegion: "未設定", startDate: "未設定" } }
  ];
  const before = [...db.documents.entries()];
  const preview = await handlers.previewEmployeeImport(employeeImportRequest(rows));
  assert.equal(preview.unchanged, 1);
  assert.deepEqual(preview.problems, []);
  assert.match(preview.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.changes, [
    {
      line: 2, email: "First@example.test", name: "甲員工", fields: [
        { field: "name", before: "甲員工", after: "甲員工更名" },
        { field: "department", before: "管理部", after: "財務部" },
        { field: "workRegion", before: "north", after: "south" },
        { field: "startDate", before: "2024-06-01", after: "2028-02-29" },
        { field: "annualLeaveHours", before: 16, after: 0 }
      ]
    },
    {
      line: 3, email: "second@example.test", name: "乙員工",
      fields: [{ field: "compensatoryLeaveHours", before: 0, after: 2.5 }]
    }
  ]);
  assert.deepEqual([...db.documents.entries()], before);

  assert.deepEqual(await handlers.saveEmployeeImport(employeeImportRequest(rows, preview.version)), { updated: 2 });
  const { updatedAt, ...employee } = db.documents.get("users/u1");
  assert.ok(updatedAt);
  assert.deepEqual(employee, {
    email: "First@example.test", name: "甲員工更名", department: "財務部", role: "manager", isActive: true,
    workRegion: "south", startDate: "2028-02-29", annualLeaveHours: 0,
    compensatoryLeaveHours: 5.5, updatedBy: "actor"
  });
  assert.equal(db.documents.get("users/u2").annualLeaveHours, 12);
  assert.equal(db.documents.get("users/u2").compensatoryLeaveHours, 2.5);
  assert.equal(Object.hasOwn(db.documents.get("users/actor"), "startDate"), false);
  assert.equal(Object.hasOwn(db.documents.get("users/actor"), "workRegion"), false);
  const auditEvents = [...db.documents.entries()].filter(([path]) => path.startsWith("auditEvents/")).map(([, audit]) => audit);
  assert.deepEqual(auditEvents.map(({ actorId, action, department, targetUserId, details }) => (
    { actorId, action, department, targetUserId, details }
  )), [
    {
      actorId: "actor", action: "employee.imported", department: "財務部", targetUserId: "u1",
      details: { changes: preview.changes[0].fields, batchVersion: preview.version }
    },
    {
      actorId: "actor", action: "employee.imported", department: "業務部", targetUserId: "u2",
      details: { changes: preview.changes[1].fields, batchVersion: preview.version }
    }
  ]);
  await assert.rejects(handlers.saveEmployeeImport(employeeImportRequest(rows, preview.version)), { code: "failed-precondition" });
  assert.equal([...db.documents.keys()].filter((key) => key.startsWith("auditEvents/")).length, 2);
});

test("員工匯入禁止非管理員、受保護欄位、重複帳號及格式不符，並回報對應列", async () => {
  const { db, handlers } = employeeImportFixture();
  const good = { line: 2, email: "First@example.test", fields: { annualLeaveHours: "22" } };
  const { handlers: forbidden } = employeeImportFixture("manager");
  await assert.rejects(forbidden.previewEmployeeImport(employeeImportRequest([good])), /只有管理員/);
  await assert.rejects(forbidden.saveEmployeeImport(employeeImportRequest([good], "a".repeat(64))), /只有管理員/);
  await assert.rejects(handlers.previewEmployeeImport(employeeImportRequest(Array(201).fill(good))), { code: "invalid-argument" });
  await assert.rejects(handlers.saveEmployeeImport(employeeImportRequest([good])), { code: "invalid-argument" });

  db.documents.set("users/duplicate", { email: "AMBIGUOUS@example.test" });
  db.documents.set("users/ambiguous", { email: "ambiguous@example.test" });
  const badRows = [
    good,
    { ...good, line: 3, email: "first@example.test" },
    { line: 4, email: "absent@example.test", fields: {} },
    { line: 5, email: "ambiguous@example.test", fields: {} },
    { line: 6, email: "second@example.test", userId: "u1", fields: {} },
    { line: 7, email: "admin@example.test", fields: { startDate: "2027/2/29" } },
    { line: 8, email: "other-admin@example.test", fields: { role: "admin" } }
  ];
  const preview = await handlers.previewEmployeeImport(employeeImportRequest(badRows));
  assert.deepEqual(preview.problems.map(({ line }) => line), [3, 4, 5, 6, 7, 8]);
  assert.equal(preview.changes[0].line, good.line);
  assert.equal(preview.version, null);
  await assert.rejects(handlers.saveEmployeeImport(employeeImportRequest(badRows, "a".repeat(64))), { code: "failed-precondition" });
  assert.equal(db.documents.get("users/u1").annualLeaveHours, 16);
  assert.ok(![...db.documents.keys()].some((key) => key.startsWith("auditEvents/")));
});

test("員工匯入確認拒絕不同操作者、修改後的檔案與預覽後已變動的餘額", async () => {
  const { db, handlers } = employeeImportFixture();
  const rows = [
    { line: 2, email: "first@example.test", fields: { workRegion: "未設定", startDate: "未設定" } },
    { line: 3, email: "second@example.test", fields: { annualLeaveHours: "20" } }
  ];
  const preview = await handlers.previewEmployeeImport(employeeImportRequest(rows));
  await assert.rejects(
    handlers.saveEmployeeImport(employeeImportRequest(rows, preview.version, "another-admin")), { code: "failed-precondition" }
  );
  const changedRows = [rows[0], { ...rows[1], fields: { annualLeaveHours: "25" } }];
  await assert.rejects(
    handlers.saveEmployeeImport(employeeImportRequest(changedRows, preview.version)), { code: "failed-precondition" }
  );
  await db.doc("users/u2").set({ annualLeaveHours: 11 }, { merge: true });
  await assert.rejects(
    handlers.saveEmployeeImport(employeeImportRequest(rows, preview.version)), { code: "failed-precondition" }
  );
  assert.equal(db.documents.get("users/u1").startDate, "2024-06-01");
  assert.equal(db.documents.get("users/u2").annualLeaveHours, 11);
  assert.ok(![...db.documents.keys()].some((key) => key.startsWith("auditEvents/")));

  const latest = await handlers.previewEmployeeImport(employeeImportRequest(rows));
  await handlers.saveEmployeeImport(employeeImportRequest(rows, latest.version));
  assert.equal(db.documents.get("users/u1").startDate, "");
  assert.equal(db.documents.get("users/u1").workRegion, "");
  assert.equal(db.documents.get("users/u2").annualLeaveHours, 20);
});

function typhoonRefundFixture(overrides = {}) {
  return fakeFirestore({
    "users/u1": { department: "測試部門", workRegion: "north", annualLeaveHours: 44, compensatoryLeaveHours: 20 },
    "leaveRequests/l1": {
      userId: "u1",
      leaveType: "annual",
      status: "approved",
      workStart: "09:00",
      workEnd: "18:00",
      startTime: new Date("2026-12-14T02:00:00Z"),
      endTime: new Date("2026-12-15T07:30:00Z"),
      hours: 12,
      ...overrides
    },
    "workSettings/default": {
      workStart: "08:00",
      workEnd: "17:00",
      lunchStart: "12:00",
      lunchEnd: "13:00",
      specialClosureDates: [{ date: "2026-12-15", closeTime: "15:00" }],
      typhoonDays: [
        { date: "2026-12-14", name: "中部颱風假", regions: ["central"] },
        { date: "2026-12-15", name: "北部颱風假", regions: ["north"] }
      ]
    }
  });
}

test("颱風假退回以核准當日工時為上限，同日只退一次，之後作廢只歸還剩餘時數", async () => {
  const db = typhoonRefundFixture();
  const handlers = handlersFor(db, { daily: [], guard: [] });
  const auth = { uid: "actor" };
  const requestId = "l1";
  const date = "2026-12-15";

  assert.deepEqual(await handlers.previewTyphoonLeaveRefund({ auth, data: { requestId } }), {
    requestId, leaveType: "annual", originalHours: 12, refundedHours: 0, remainingHours: 12,
    dates: [{ date, maxHours: 5 }], refunds: []
  });
  await assert.rejects(
    () => handlers.refundTyphoonLeave({ auth, data: { requestId, date, hours: 5.01, reason: "確認停班" } }),
    /最多可退回 5 小時/
  );
  assert.equal(db.documents.get("users/u1").annualLeaveHours, 44);

  const result = await handlers.refundTyphoonLeave({ auth, data: { requestId, date, hours: 2.5, reason: "確認停班" } });
  assert.deepEqual(result, { date, hours: 2.5, refundedHours: 2.5, remainingHours: 9.5, leaveType: "annual" });
  assert.equal(db.documents.get("users/u1").annualLeaveHours, 46.5);
  assert.equal(db.documents.get("users/u1").compensatoryLeaveHours, 20);
  assert.equal(db.documents.get("leaveRequests/l1").hours, 12);
  assert.equal(db.documents.get("leaveRequests/l1").status, "approved");

  const after = await handlers.previewTyphoonLeaveRefund({ auth, data: { requestId } });
  assert.deepEqual(after.dates, []);
  assert.equal(after.refunds[0].actorId, "actor");
  assert.equal(after.refunds[0].reason, "確認停班");
  assert.match(after.refunds[0].refundedAt, /^\d{4}-\d{2}-\d{2}T/);
  const audit = [...db.documents.entries()].filter(([path]) => path.startsWith("auditEvents/"));
  assert.equal(audit.length, 1);
  assert.equal(audit[0][1].action, "leave_request.typhoon_refunded");
  assert.equal(audit[0][1].details.reason, "確認停班");
  await assert.rejects(
    () => handlers.refundTyphoonLeave({ auth, data: { requestId, date, hours: 1, reason: "再次退回" } }),
    /已經退回過/
  );

  const voidResult = await handlers.voidApprovedLeave({ auth, data: { requestId, reason: "員工撤回其他時數" } });
  assert.equal(voidResult.refundedHours, 9.5);
  assert.equal(db.documents.get("users/u1").annualLeaveHours, 56);
  assert.equal(db.documents.get("leaveRequests/l1").typhoonRefunds.length, 1);
});

test("颱風假退回拒絕非管理員、原先未扣日期及無法核對的跨日時數", async () => {
  const auth = { uid: "actor" };
  const requestId = "l1";
  const date = "2026-12-15";
  const payload = { auth, data: { requestId, date, hours: 1, reason: "確認停班" } };
  const calls = { daily: [], guard: [] };
  const db = typhoonRefundFixture({ hours: 7, typhoonExcludedDates: [date] });
  const managerHandlers = handlersFor(db, calls, "manager");
  await assert.rejects(() => managerHandlers.previewTyphoonLeaveRefund(payload), /只有管理員/);
  await assert.rejects(() => managerHandlers.refundTyphoonLeave(payload), /只有管理員/);
  const adminHandlers = handlersFor(db, calls);
  assert.deepEqual((await adminHandlers.previewTyphoonLeaveRefund(payload)).dates, []);
  await assert.rejects(() => adminHandlers.refundTyphoonLeave(payload), /沒有可退回的颱風假時數/);

  const ambiguousDb = typhoonRefundFixture({ hours: 11 });
  const ambiguousHandlers = handlersFor(ambiguousDb, calls);
  await assert.rejects(() => ambiguousHandlers.previewTyphoonLeaveRefund(payload), /原核准時數.*不符/);
  await assert.rejects(() => ambiguousHandlers.refundTyphoonLeave(payload), /原核准時數.*不符/);
  assert.equal(ambiguousDb.documents.get("users/u1").annualLeaveHours, 44);
  assert.equal([...ambiguousDb.documents.keys()].some((path) => path.startsWith("auditEvents/")), false);
});

test("補休退回只增加補休餘額，小數上限不超過實際重疊時數", async () => {
  const db = typhoonRefundFixture({
    leaveType: "compensatory", hours: 1,
    startTime: new Date("2026-12-15T06:20:00Z"),
    endTime: new Date("2026-12-15T07:20:00Z")
  });
  const { previewTyphoonLeaveRefund, refundTyphoonLeave } = handlersFor(db, { daily: [], guard: [] });
  const auth = { uid: "actor" };
  const requestId = "l1";
  const date = "2026-12-15";
  const reason = "核對提早下班前的停班時數";
  const preview = await previewTyphoonLeaveRefund({ auth, data: { requestId } });
  assert.deepEqual(preview.dates, [{ date, maxHours: 0.66 }]);
  await assert.rejects(() => refundTyphoonLeave({ auth, data: { requestId, date, hours: 0.67, reason } }), /最多可退回 0.66 小時/);
  await refundTyphoonLeave({ auth, data: { requestId, date, hours: 0.66, reason } });
  assert.equal(db.documents.get("users/u1").annualLeaveHours, 44);
  assert.equal(db.documents.get("users/u1").compensatoryLeaveHours, 20.66);
});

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
