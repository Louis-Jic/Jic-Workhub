"use strict";

const { createHash } = require("node:crypto");
const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { isCalendarDate } = require("./employment");
const { WORK_REGION_LABELS, normalizeWorkRegion } = require("./work-regions");

const MAX_ROWS = 200;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const REGION_BY_LABEL = new Map(Object.entries(WORK_REGION_LABELS).map(([code, label]) => [label, code]));
const FIELD_LABELS = Object.freeze({
  name: "姓名",
  department: "部門",
  workRegion: "地區",
  startDate: "到職日期",
  annualLeaveHours: "特休時數",
  compensatoryLeaveHours: "補休時數"
});

function invalid(message) {
  return new HttpsError("invalid-argument", message);
}

function emailKey(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function parseField(field, value) {
  const label = FIELD_LABELS[field];
  switch (field) {
    case "name":
    case "department":
      if (value.length > 120) throw invalid(label + "最多 120 個字元。");
      return value;
    case "workRegion": {
      if (value === "未設定") return "";
      const region = REGION_BY_LABEL.get(value) || normalizeWorkRegion(value.toLowerCase());
      if (!region) throw invalid("地區請填北部、中部、南部或未設定。");
      return region;
    }
    case "startDate": {
      if (value === "未設定") return "";
      const parts = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(value);
      const date = parts ? [parts[1], parts[3].padStart(2, "0"), parts[4].padStart(2, "0")].join("-") : "";
      if (!isCalendarDate(date)) throw invalid("到職日期請填有效的西元年/月/日或未設定。");
      return date;
    }
    default: {
      const hours = Number(value);
      if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(hours) || hours > 10000) {
        throw invalid(label + "請填 0 至 10000 之間的數字。");
      }
      return hours;
    }
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRow(row) {
  const email = emailKey(row?.email);
  if (!email || email.length > 320 || !EMAIL_PATTERN.test(email)) throw invalid("請提供有效的員工 Email。");
  if (row.userId !== undefined && (typeof row.userId !== "string" || row.userId.length > 128 || row.userId.includes("/"))) {
    throw invalid("員工識別碼格式不正確。");
  }
  if (!Number.isSafeInteger(row.line) || row.line < 2 || !isRecord(row.fields)) throw invalid("資料列格式不正確。");
  for (const field of Object.keys(row.fields)) {
    if (!Object.hasOwn(FIELD_LABELS, field)) throw invalid("檔案包含不可匯入的欄位。");
  }
  const fields = {};
  for (const [field, label] of Object.entries(FIELD_LABELS)) {
    if (!Object.hasOwn(row.fields, field)) continue;
    const raw = row.fields[field];
    if (typeof raw !== "string") throw invalid(label + "格式不正確。");
    const value = raw.trim();
    if (value !== "") fields[field] = parseField(field, value);
  }
  return { line: row.line, email, userId: row.userId?.trim() || "", fields };
}

function currentFieldValue(value, field) {
  if (field === "annualLeaveHours" || field === "compensatoryLeaveHours") {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
    return value === undefined || value === null ? 0 : (typeof value === "string" ? value : "");
  }
  return typeof value === "string" ? value : "";
}

function importPlan(input, snapshots, actorId) {
  const byEmail = new Map();
  for (const snapshot of snapshots) {
    const email = emailKey(snapshot.data().email);
    if (email) byEmail.set(email, byEmail.has(email) ? null : snapshot);
  }
  const seenEmails = new Set();
  const seenUserIds = new Set();
  const targets = [];
  const changes = [];
  const problems = [];
  let unchanged = 0;

  input.forEach((row, index) => {
    try {
      const parsed = parseRow(row);
      if (seenEmails.has(parsed.email)) throw invalid("檔案有重複的員工 Email。");
      seenEmails.add(parsed.email);
      const snapshot = byEmail.get(parsed.email);
      if (snapshot === null) throw invalid("系統有多位員工使用這個 Email，請先確認員工資料。");
      if (!snapshot) throw invalid("找不到這個 Email 對應的既有員工。");
      if (parsed.userId && parsed.userId !== snapshot.id) throw invalid("員工識別碼和 Email 不符。");
      if (seenUserIds.has(snapshot.id)) throw invalid("同一員工不可在檔案中重複出現。");
      seenUserIds.add(snapshot.id);

      const employee = snapshot.data();
      const fields = Object.entries(parsed.fields)
        .map(([field, after]) => ({ field, before: currentFieldValue(employee[field], field), after }))
        .filter(({ before, after }) => before !== after);
      targets.push([parsed, snapshot.id, snapshot.updateTime?.seconds, snapshot.updateTime?.nanoseconds, fields]);
      if (fields.length) {
        const preview = { line: parsed.line, email: employee.email, name: employee.name || "", fields };
        changes.push({ snapshot, preview });
      } else {
        unchanged++;
      }
    } catch (error) {
      if (!(error instanceof HttpsError)) throw error;
      problems.push({ line: Number.isSafeInteger(row?.line) && row.line >= 2 ? row.line : index + 2, message: error.message });
    }
  });

  const version = !problems.length && changes.length
    ? createHash("sha256").update(JSON.stringify([actorId, targets])).digest("hex")
    : null;
  return { changes, problems, unchanged, version };
}

function createEmployeeImportHandlers({ db, profileFor, requireAdmin }) {
  async function prepareRequest(request) {
    const actorId = request.auth.uid;
    requireAdmin(await profileFor(actorId));
    const rows = request.data?.rows;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS) {
      throw invalid("每次請匯入 1 至 " + MAX_ROWS + " 筆員工資料。");
    }
    return { rows, actorId };
  }

  async function readPlan(transaction, rows, actorId) {
    const snapshot = await transaction.get(db.collection("users"));
    const actor = snapshot.docs.find((item) => item.id === actorId)?.data();
    if (!actor || actor.isActive === false) throw new HttpsError("permission-denied", "帳號不存在或已停用。");
    requireAdmin(actor);
    return { ...importPlan(rows, snapshot.docs, actorId), actor };
  }

  async function previewEmployeeImport(request) {
    const { rows, actorId } = await prepareRequest(request);
    const { changes, problems, unchanged, version } = await db.runTransaction(
      (transaction) => readPlan(transaction, rows, actorId), { readOnly: true }
    );
    return { changes: changes.map(({ preview }) => preview), problems, unchanged, version };
  }

  async function saveEmployeeImport(request) {
    const { rows, actorId } = await prepareRequest(request);
    const expectedVersion = request.data.version;
    if (typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion)) {
      throw invalid("請先預覽並確認匯入內容。");
    }
    return db.runTransaction(async (transaction) => {
      const plan = await readPlan(transaction, rows, actorId);
      if (plan.version !== expectedVersion) {
        throw new HttpsError("failed-precondition", "員工資料或匯入內容已變更，請重新預覽後再儲存。");
      }
      for (const { snapshot, preview } of plan.changes) {
        const fields = Object.fromEntries(preview.fields.map(({ field, after }) => [field, after]));
        transaction.update(snapshot.ref, { ...fields, updatedBy: actorId, updatedAt: FieldValue.serverTimestamp() });
        transaction.create(db.collection("auditEvents").doc(), {
          action: "employee.imported",
          actorId,
          actorName: plan.actor.name || plan.actor.email || "",
          department: fields.department ?? snapshot.data().department ?? "",
          targetUserId: snapshot.id,
          details: { changes: preview.fields, batchVersion: plan.version },
          createdAt: FieldValue.serverTimestamp()
        });
      }
      return { updated: plan.changes.length };
    });
  }

  return { previewEmployeeImport, saveEmployeeImport };
}

module.exports = { createEmployeeImportHandlers };
