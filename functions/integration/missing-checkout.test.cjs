"use strict";

// 獨立入口；不由一般單元測試啟動，也不會啟動或連線至正式 Firebase。
// PowerShell：$env:FIRESTORE_EMULATOR_HOST='127.0.0.1:8080'; node --test functions/integration/missing-checkout.test.cjs
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const http = require("node:http");
const { test, before, after } = require("node:test");

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(emulatorHost)
  || Number(emulatorHost.split(":").at(-1)) < 1
  || Number(emulatorHost.split(":").at(-1)) > 65535) {
  throw new Error("整合測試必須明確設定 FIRESTORE_EMULATOR_HOST 為 localhost／127.0.0.1 的 Firestore Emulator；未執行任何資料操作。");
}

const projectId = `demo-jic-checkout-it-${process.pid}-${randomBytes(4).toString("hex")}`;
assert(projectId.startsWith("demo-"));
process.env.GCLOUD_PROJECT = projectId;
process.env.GOOGLE_CLOUD_PROJECT = projectId;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const handlers = require("../src/index");
const { getApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { todayKeyTaipei } = require("../src/core");
assert.equal(getApp().options.projectId, projectId);

const db = getFirestore();
const managerId = "integration-manager";
const adminId = "integration-admin";
const shiftId = "integration-day";
const originalPunches = [
  ["morning-in", "checkIn", "09:00"],
  ["morning-out", "checkOut", "11:30"],
  ["afternoon-in", "checkIn", "13:28"]
];

function previousWorkday() {
  const day = new Date(`${todayKeyTaipei(new Date())}T12:00:00+08:00`);
  do { day.setUTCDate(day.getUTCDate() - 1); } while ([0, 6].includes(day.getUTCDay()));
  return todayKeyTaipei(day);
}

const date = previousWorkday();
const at = (time) => Timestamp.fromDate(new Date(`${date}T${time}:00+08:00`));
const invoke = (name, uid, data = {}) => handlers[name].run({ auth: { uid }, data });

async function verifyEmulatorAvailable() {
  await new Promise((resolve, reject) => {
    const request = http.get(`http://${emulatorHost}/v1/projects/${projectId}/databases/(default)/documents/integrationHealthcheck?pageSize=1`, {
      headers: { Authorization: "Bearer owner" }
    }, response => {
      response.resume();
      if (response.statusCode !== 200) reject(new Error(`本機 Firestore Emulator 健康檢查失敗：HTTP ${response.statusCode}，未寫入測試資料。`));
      else response.on("end", resolve);
    });
    request.setTimeout(1500, () => request.destroy(new Error("本機 Firestore Emulator 未在 1500ms 內回應，未寫入測試資料。")));
    request.on("error", error => reject(new Error(`本機 Firestore Emulator 無法連線：${error.message}，未寫入測試資料。`)));
  });
}

before(async () => {
  await verifyEmulatorAvailable();
  const now = Timestamp.now();
  const batch = db.batch();
  batch.create(db.doc(`users/${managerId}`), {
    name: "合成整合測試主管", role: "manager", isActive: true, department: "整合測試部門"
  });
  batch.create(db.doc(`users/${adminId}`), {
    name: "合成整合測試管理員", role: "admin", isActive: true, department: "整合測試部門"
  });
  batch.create(db.doc("workSettings/default"), {
    workStart: "09:00", workEnd: "18:00", lunchStart: "12:00", lunchEnd: "13:00",
    lateGraceMinutes: 0, punchWindowMinutes: 13, holidayDates: [], makeupWorkDates: [],
    specialClosureDates: [], workShifts: [{ id: shiftId, name: "合成日班", workStart: "09:00", workEnd: "18:00" }],
    createdAt: now
  });
  await batch.commit();
});

after(async () => {
  await db.terminate();
  await deleteApp(getApp());
});

async function fixture(suffix, punches = originalPunches) {
  const userId = `integration-employee-${suffix}`;
  const employee = { name: "合成漏簽退測試員工", role: "employee", isActive: true,
    attendanceRequired: true, department: "整合測試部門", managerId, defaultShiftId: shiftId };
  const batch = db.batch();
  batch.create(db.doc(`users/${userId}`), employee);
  const refs = punches.map(([id, type, time], index) => {
    const ref = db.doc(`attendance/${userId}-${id}`);
    batch.create(ref, {
      userId, userName: employee.name, department: employee.department, date, type, timestamp: at(time),
      shiftId, shiftName: "合成日班", workStart: "09:00", workEnd: "18:00", lateGraceMinutes: 0,
      source: "synthetic_integration_original", deviceInfo: `original-${index}`,
      latitude: 25.01 + index / 10000, longitude: 121.5, gpsAccuracyM: 5,
      createdAt: at(time), status: "normal"
    });
    return ref;
  });
  await batch.commit();
  const originals = new Map((await db.getAll(...refs)).map(snap => [snap.id, snap.data()]));
  return { userId, employee, refs, originals, caseId: `${date}_${userId}_checkOut` };
}

async function records(f) {
  const snap = await db.collection("attendance").where("userId", "==", f.userId).where("date", "==", date).get();
  return snap.docs.map(doc => ({ ...doc.data(), id: doc.id }));
}

async function assertOriginalsUnchanged(f) {
  const originals = await db.getAll(...f.refs);
  assert.equal(originals.length, f.originals.size);
  for (const doc of originals) {
    assert(doc.exists, `原始紀錄 ${doc.id} 不得消失`);
    assert.deepEqual(doc.data(), f.originals.get(doc.id), `原始紀錄 ${doc.id} 不得被改寫`);
  }
}

async function auditCount(f, action) {
  const snap = await db.collection("auditEvents").where("targetUserId", "==", f.userId).get();
  return snap.docs.filter(doc => doc.get("action") === action).length;
}

async function createPendingCase(f, overrides = {}) {
  await db.doc(`attendanceExceptions/${f.caseId}`).create({
    userId: f.userId, userName: f.employee.name, department: f.employee.department, managerId,
    date, missingType: "checkOut", status: "pending_manager_review",
    shiftId, shiftName: "合成日班", workStart: "09:00", workEnd: "18:00",
    reasonCategory: "forgot", reason: "合成測試：忘記簽退，並未填寫實際離開時間", ...overrides
  });
}

test("最後一筆重新簽到後仍提供漏簽退，送審與核准只新增實際時間並保留三筆原始打卡", async () => {
  const f = await fixture("review");
  const result = await invoke("getMissingAttendanceCandidates", f.userId);
  assert(result.candidates.some(row => row.date === date && row.missingType === "checkOut"));
  assert(!result.candidates.some(row => row.date === date && row.missingType === "checkIn"));

  await invoke("submitExceptionReason", f.userId, {
    date, missingType: "checkOut", category: "forgot", reason: "合成測試：實際於17:42離開", requestedTime: "17:42"
  });
  const pending = await db.doc(`attendanceExceptions/${f.caseId}`).get();
  assert.equal(pending.get("status"), "pending_manager_review");
  assert.equal(pending.get("requestedTime"), "17:42");
  assert.equal(pending.get("anchorCheckInId"), `${f.userId}-afternoon-in`);

  await invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved", note: "核對合成資料後核准" });
  const approved = await db.doc(`attendanceExceptions/${f.caseId}`).get();
  const all = await records(f);
  const added = all.filter(row => !f.originals.has(row.id));
  assert.equal(all.length, 4);
  assert.equal(added.length, 1);
  assert.equal(added[0].type, "checkOut");
  assert.equal(added[0].timestamp.toMillis(), at("17:42").toMillis());
  assert.equal(added[0].manualCorrection, true);
  assert.equal(approved.get("manualCorrectionRecordId"), added[0].id);
  assert.notEqual(approved.get("manualCorrectionRecordId"), `${f.userId}-morning-out`);
  assert(!all.some(row => row.timestamp.toMillis() === at("18:00").toMillis()));
  await assertOriginalsUnchanged(f);
  const daily = await db.doc(`attendanceDaily/${date}_${f.userId}`).get();
  assert.equal(daily.get("checkOutTime").toMillis(), at("17:42").toMillis());
  assert.equal(daily.get("totalWorkHours"), 6.73);
  assert.notEqual(daily.get("status"), "incomplete");
  const after = await invoke("getMissingAttendanceCandidates", f.userId);
  assert(!after.candidates.some(row => row.date === date));
});

test("同一核准案件重審保持相同補登紀錄，不改時間或再新增出勤及補登稽核", async () => {
  const f = await fixture("repeat");
  await createPendingCase(f, { requestedTime: "17:42" });
  await Promise.all([
    invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" }),
    invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" })
  ]);
  const beforeCase = await db.doc(`attendanceExceptions/${f.caseId}`).get();
  const id = beforeCase.get("manualCorrectionRecordId");
  const beforeRecord = await db.doc(`attendance/${id}`).get();

  await invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" });
  const afterCase = await db.doc(`attendanceExceptions/${f.caseId}`).get();
  const afterRecord = await db.doc(`attendance/${id}`).get();
  assert.equal(afterCase.get("manualCorrectionRecordId"), id);
  assert.equal(afterCase.get("requestedTime"), "17:42");
  assert.deepEqual(afterRecord.data(), beforeRecord.data());
  assert.equal((await records(f)).length, 4);
  assert.equal(await auditCount(f, "attendance.manager_correction"), 1);
  await assert.rejects(() => invoke("reviewException", managerId, {
    caseId: f.caseId, decision: "approved", correctionTime: "17:50"
  }), error => error.code === "failed-precondition");
  assert.deepEqual((await db.doc(`attendance/${id}`).get()).data(), beforeRecord.data());
  await assertOriginalsUnchanged(f);
});

test("缺少實際簽退時間時審核不得從18點班表或原因文字推測", async () => {
  const f = await fixture("no-time");
  await createPendingCase(f, { reason: "合成測試：班表18:00下班，但實際離開時間尚未確認" });
  await assert.rejects(() => invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" }),
    error => ["invalid-argument", "failed-precondition"].includes(error.code));
  assert.equal((await records(f)).length, 3);
  assert.equal((await db.doc(`attendanceExceptions/${f.caseId}`).get()).get("status"), "pending_manager_review");
  assert.equal(await auditCount(f, "attendance.manager_correction"), 0);
  await assertOriginalsUnchanged(f);
});

test("主管不能把上午簽退或最後簽到之前的時間當作下午補簽退", async () => {
  const f = await fixture("early-review");
  await createPendingCase(f, { requestedTime: "17:42" });
  for (const time of ["11:30", "12:00", "13:28"]) {
    await assert.rejects(() => invoke("reviewException", managerId, {
      caseId: f.caseId, decision: "approved", correctionTime: time
    }), error => ["invalid-argument", "failed-precondition", "already-exists"].includes(error.code));
    assert.equal((await records(f)).length, 3);
    assert.equal((await db.doc(`attendanceExceptions/${f.caseId}`).get()).get("status"), "pending_manager_review");
  }
  assert.equal(await auditCount(f, "attendance.manager_correction"), 0);
  await assertOriginalsUnchanged(f);
});

test("管理員手動補簽退拒絕空值與非法插入，合法時間只新增一筆", async () => {
  const f = await fixture("manual");
  for (const time of ["", " ", "24:00", "99:99", "11:30", "12:00", "13:28"]) {
    await assert.rejects(() => invoke("createManualCorrection", adminId, {
      userId: f.userId, date, type: "checkOut", time, reason: "合成測試：檢查補登時間"
    }), error => ["invalid-argument", "failed-precondition", "already-exists"].includes(error.code));
    assert.equal((await records(f)).length, 3);
    assert.equal(await auditCount(f, "attendance.manual_correction"), 0);
  }
  const validInput = { userId: f.userId, date, type: "checkOut", time: "17:42", reason: "合成測試：已確認實際離開時間" };
  const [result, concurrent] = await Promise.all([
    invoke("createManualCorrection", adminId, validInput), invoke("createManualCorrection", adminId, validInput)
  ]);
  assert.equal(concurrent.recordId, result.recordId);
  const corrected = await db.doc(`attendance/${result.recordId}`).get();
  assert.equal(corrected.get("timestamp").toMillis(), at("17:42").toMillis());
  assert.equal((await records(f)).length, 4);
  assert.equal(await auditCount(f, "attendance.manual_correction"), 1);
  await assertOriginalsUnchanged(f);
});

test("未登入或無審核權限不能核准及手動補登，也不改原始三筆", async () => {
  const f = await fixture("permission");
  await createPendingCase(f, { requestedTime: "17:42" });
  const caseBefore = (await db.doc(`attendanceExceptions/${f.caseId}`).get()).data();
  await assert.rejects(() => handlers.reviewException.run({ data: { caseId: f.caseId, decision: "approved" } }),
    error => error.code === "unauthenticated");
  await assert.rejects(() => invoke("reviewException", f.userId, { caseId: f.caseId, decision: "approved" }),
    error => error.code === "permission-denied");
  await assert.rejects(() => invoke("createManualCorrection", managerId, {
    userId: f.userId, date, type: "checkOut", time: "17:42", reason: "合成測試：非管理員嘗試補登"
  }), error => error.code === "permission-denied");
  assert.equal((await records(f)).length, 3);
  assert.deepEqual((await db.doc(`attendanceExceptions/${f.caseId}`).get()).data(), caseBefore);
  assert.equal(await auditCount(f, "attendance.manager_correction"), 0);
  assert.equal(await auditCount(f, "attendance.manual_correction"), 0);
  await assertOriginalsUnchanged(f);
});

test("補登固定編號若已有其他紀錄，核准交易完整拒絕且不改案件、guard或原始資料", async () => {
  const f = await fixture("collision");
  await createPendingCase(f, { requestedTime: "17:42" });
  const ref = db.doc(`attendance/exception_${f.caseId}_checkOut`);
  const unrelated = { userId: "unrelated-integration-user", date, type: "checkOut", timestamp: at("16:00"), source: "synthetic_collision" };
  await ref.create(unrelated);
  const caseBefore = (await db.doc(`attendanceExceptions/${f.caseId}`).get()).data();
  await assert.rejects(() => invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" }),
    error => error.code === "failed-precondition");
  assert.equal((await records(f)).length, 3);
  assert.deepEqual((await ref.get()).data(), unrelated);
  assert.deepEqual((await db.doc(`attendanceExceptions/${f.caseId}`).get()).data(), caseBefore);
  assert.equal((await db.doc(`punchGuards/${date}_${f.userId}`).get()).exists, false);
  assert.equal(await auditCount(f, "attendance.manager_correction"), 0);
  assert.equal(await auditCount(f, "attendance_exception.reviewed"), 0);
  await assertOriginalsUnchanged(f);
});

test("舊核准案錯連上午原生簽退時，明確時間補回新增下午簽退且保留原三筆", async () => {
  const f = await fixture("legacy-link");
  const morningOutId = `${f.userId}-morning-out`;
  await createPendingCase(f, { status: "approved", requestedTime: "17:42", manualCorrectionRecordId: morningOutId });
  const result = await invoke("reviewException", managerId, {
    caseId: f.caseId, decision: "approved", correctionTime: "17:42", note: "合成測試：修復舊案錯連紀錄"
  });
  assert.notEqual(result.recordId, morningOutId);
  const added = (await records(f)).filter(row => !f.originals.has(row.id));
  assert.equal(added.length, 1);
  assert.equal(added[0].id, result.recordId);
  assert.equal(added[0].timestamp.toMillis(), at("17:42").toMillis());
  assert.equal(added[0].exceptionId, f.caseId);
  assert.equal((await db.doc(`attendanceExceptions/${f.caseId}`).get()).get("manualCorrectionRecordId"), result.recordId);
  assert.equal(await auditCount(f, "attendance.manager_correction"), 1);
  await assertOriginalsUnchanged(f);
});

test("核准案關聯補登遺失時須明確實際時間才能重建，完成後重審仍不重複", async () => {
  const f = await fixture("missing-linked");
  const missingId = `exception_${f.caseId}_checkOut`;
  await createPendingCase(f, { status: "approved", requestedTime: "17:42", manualCorrectionRecordId: missingId });
  assert.equal((await db.doc(`attendance/${missingId}`).get()).exists, false);
  await assert.rejects(() => invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" }),
    error => error.code === "invalid-argument");
  assert.equal((await records(f)).length, 3);
  const result = await invoke("reviewException", managerId, {
    caseId: f.caseId, decision: "approved", correctionTime: "17:42", note: "合成測試：確認實際時間後補回遺失紀錄"
  });
  assert.equal(result.recordId, missingId);
  const repaired = (await db.doc(`attendance/${missingId}`).get()).data();
  assert.equal(repaired.timestamp.toMillis(), at("17:42").toMillis());
  assert.equal(repaired.exceptionId, f.caseId);
  await invoke("reviewException", managerId, { caseId: f.caseId, decision: "approved" });
  assert.equal((await records(f)).length, 4);
  assert.deepEqual((await db.doc(`attendance/${missingId}`).get()).data(), repaired);
  assert.equal(await auditCount(f, "attendance.manager_correction"), 1);
  await assertOriginalsUnchanged(f);
});

test("重新簽到後的每日彙總保持未完成，不能把上午簽退當作最終下班", async () => {
  const f = await fixture("daily-open", originalPunches.slice(0, 2));
  await invoke("createManualCorrection", adminId, {
    userId: f.userId, date, type: "checkIn", time: "13:28", reason: "合成測試：補回午後簽到"
  });
  const daily = await db.doc(`attendanceDaily/${date}_${f.userId}`).get();
  assert.equal(daily.get("status"), "incomplete");
  assert.equal(daily.get("checkOutTime"), null);
  assert.equal(daily.get("totalWorkHours"), 2.5);
  const candidates = await invoke("getMissingAttendanceCandidates", f.userId);
  assert(candidates.candidates.some(row => row.date === date && row.missingType === "checkOut"));
  await assertOriginalsUnchanged(f);
});
