"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { attendanceState, recentDates, selectMissingAttendanceCandidates, validateCorrectionInsertion, validateReasonOnlyException, validCheckoutCorrectionTime } = require("../src/lib/missing-attendance");
const { isCalendarDate, isBeforeStartDate } = require("../src/lib/employment");
const { calculateWorkHours } = require("../src/core");

const employee = { id: "u1" };
const shift = { name: "日班", workStart: "09:00", workEnd: "18:00" };
const settings = { lateGraceMinutes: 10 };
const leaveCoversShift = (leaves, userId, date) => leaves.some((row) => row.userId === userId && row.date === date);
const punch = (date, type, time) => ({ id: `${type}_${time}`, date, type, timestamp: new Date(`${date}T${time}:00+08:00`) });

test("最近日期依台北日期計算並跨月", () => {
  assert.deepEqual(recentDates(new Date("2026-10-01T01:00:00+08:00"), 3), [
    "2026-10-01", "2026-09-30", "2026-09-29"
  ]);
});

test("未打卡候選只包含到期、工作日且沒有簽到或全日請假的日期", () => {
  const candidates = selectMissingAttendanceCandidates({
    dates: ["2026-10-14", "2026-10-13", "2026-10-12", "2026-10-11", "2026-10-10", "2026-10-09"],
    now: new Date("2026-10-14T09:09:00+08:00"),
    employee, settings, shift,
    attendance: [punch("2026-10-13", "checkIn", "09:00"), punch("2026-10-13", "checkOut", "18:00")],
    leaves: [{ userId: "u1", date: "2026-10-12" }],
    leaveCoversShift
  });
  assert.deepEqual(candidates, [{ date: "2026-10-09", missingType: "checkIn", shiftName: "日班", workStart: "09:00", workEnd: "18:00" }]);
});

test("到期後顯示缺卡候選；排除指定休假日", () => {
  const candidates = selectMissingAttendanceCandidates({
    dates: ["2026-10-14", "2026-10-13"],
    now: new Date("2026-10-14T09:11:00+08:00"),
    employee, settings: { ...settings, holidayDates: ["2026-10-13"] }, shift,
    attendance: [], leaves: [], leaveCoversShift
  });
  assert.deepEqual(candidates, [{ date: "2026-10-14", missingType: "checkIn", shiftName: "日班", workStart: "09:00", workEnd: "18:00" }]);
});

test("到職日期使用有效的曆日，空值與舊資料不會排除日期", () => {
  for (const value of ["2024-02-29", "2026-12-15"]) assert.equal(isCalendarDate(value), true);
  for (const value of [undefined, null, "", "2026-02-29", "2026-4-08", "2026-04-31", "0000-12-15", "2026-12-15T00:00:00Z"]) {
    assert.equal(isCalendarDate(value), false);
    assert.equal(isBeforeStartDate("2026-12-14", value), false);
  }
  assert.equal(isBeforeStartDate("2026-12-14", "2026-12-15"), true);
  assert.equal(isBeforeStartDate("2026-12-15", "2026-12-15"), false);
  assert.equal(isBeforeStartDate("2026-12-16", "2026-12-15"), false);
});

test("月中到職前不建立缺卡候選，到職日與往後照常判定", () => {
  const dates = ["2026-12-16", "2026-12-15", "2026-12-14", "2026-12-11"];
  const checkInBeforeStart = punch("2026-12-14", "checkIn", "09:00");
  const attendance = [checkInBeforeStart];
  const input = { dates, now: new Date("2026-12-16T19:00:00+08:00"), settings, shift, attendance, leaves: [], leaveCoversShift };
  const candidatesForStartDate = (startDate) => selectMissingAttendanceCandidates({
    ...input, employee: { ...employee, startDate }
  }).map(({ date, missingType }) => [date, missingType]);
  assert.deepEqual(candidatesForStartDate("2026-12-15"), [
    ["2026-12-16", "checkIn"], ["2026-12-15", "checkIn"]
  ]);
  assert.deepEqual(candidatesForStartDate("2026-12-17"), []);
  assert.deepEqual(candidatesForStartDate(undefined), [
    ["2026-12-16", "checkIn"], ["2026-12-15", "checkIn"], ["2026-12-14", "checkOut"], ["2026-12-11", "checkIn"]
  ]);
  assert.deepEqual(attendance, [checkInBeforeStart]);
});

test("颱風假不列未簽到，且已有簽到仍能補登實際簽退", () => {
  const date = "2026-10-13";
  const input = {
    dates: [date], now: new Date(`${date}T18:14:00+08:00`), shift,
    settings: { ...settings, typhoonDays: [{ date, name: "颱風假", regions: ["north"] }] },
    attendance: [], leaves: [], leaveCoversShift
  };
  const forRegion = (workRegion, attendance = []) => selectMissingAttendanceCandidates({
    ...input, attendance, employee: { id: "u1", workRegion }
  }).map((item) => item.missingType);
  const actualCheckIn = punch(date, "checkIn", "10:00");
  assert.deepEqual(forRegion("north"), []);
  assert.deepEqual(forRegion("central"), ["checkIn"]);
  assert.deepEqual(forRegion(""), ["checkIn"]);
  assert.deepEqual(forRegion("north", [actualCheckIn]), ["checkOut"]);
  assert.deepEqual(forRegion("north", [actualCheckIn, punch(date, "checkOut", "11:00")]), []);
  assert.equal(actualCheckIn.timestamp.toISOString(), "2026-10-13T02:00:00.000Z");
});

test("已有簽到但漏簽退，於下班打卡時段結束後提供獨立申請", () => {
  const input = {
    dates: ["2026-10-02"], employee, settings: { ...settings, punchWindowMinutes: 13 }, shift,
    attendance: [punch("2026-10-02", "checkIn", "09:00")], leaves: [], leaveCoversShift
  };
  assert.deepEqual(selectMissingAttendanceCandidates({ ...input, now: new Date("2026-10-02T18:12:00+08:00") }), []);
  assert.deepEqual(selectMissingAttendanceCandidates({ ...input, now: new Date("2026-10-02T18:14:00+08:00") }), [
    { date: "2026-10-02", missingType: "checkOut", shiftName: "日班", workStart: "09:00", workEnd: "18:00" }
  ]);
});

test("已有簽退或公司提早下班時正確判斷漏簽退", () => {
  const base = {
    dates: ["2026-10-13"], now: new Date("2026-10-13T17:14:00+08:00"), employee,
    settings: { ...settings, specialClosureDates: [{ date: "2026-10-13", time: "17:00" }] },
    shift, leaves: [], leaveCoversShift
  };
  assert.deepEqual(selectMissingAttendanceCandidates({ ...base, attendance: [
    punch("2026-10-13", "checkIn", "09:00")
  ] }), [{ date: "2026-10-13", missingType: "checkOut", shiftName: "日班", workStart: "09:00", workEnd: "17:00" }]);
  assert.deepEqual(selectMissingAttendanceCandidates({ ...base, attendance: [
    punch("2026-10-13", "checkIn", "09:00"), punch("2026-10-13", "checkOut", "17:00")
  ] }), []);
});

test("補登簽退時間必須晚於已存在的最後一次簽到", () => {
  const rows = [
    { type: "checkIn", timestamp: new Date("2026-10-02T09:00:00+08:00") },
    { type: "checkIn", timestamp: new Date("2026-10-02T13:00:00+08:00") }
  ];
  assert.equal(validCheckoutCorrectionTime([], "2026-10-02", "18:00"), false);
  assert.equal(validCheckoutCorrectionTime(rows, "2026-10-02", "12:00"), false);
  assert.equal(validCheckoutCorrectionTime(rows, "2026-10-02", "13:00"), false);
  assert.equal(validCheckoutCorrectionTime(rows, "2026-10-02", "18:00"), true);
});

test("缺卡案件不再由排程預先建立", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
  assert.doesNotMatch(source, /exports\.createMissingAttendanceCases\s*=/);
  assert.match(source, /exports\.getMissingAttendanceCandidates\s*=/);
  assert.match(source, /exports\.submitExceptionReason\s*=/);
});

test("上午已簽退但下午再次簽到未簽退，仍是漏簽退候選", () => {
  const date = "2026-10-13";
  const rows = [punch(date, "checkIn", "13:28"), punch(date, "checkOut", "11:30"), punch(date, "checkIn", "09:00")];
  const original = rows.map((row) => ({ ...row }));
  assert.deepEqual(selectMissingAttendanceCandidates({
    dates: [date], now: new Date(`${date}T18:14:00+08:00`), employee,
    settings, shift, attendance: rows, leaves: [], leaveCoversShift
  }), [{ date, missingType: "checkOut", shiftName: "日班", workStart: "09:00", workEnd: "18:00" }]);
  assert.equal(attendanceState(rows).openCheckIn.id, "checkIn_13:28");
  assert.equal(validCheckoutCorrectionTime(rows, date, "11:30"), false);
  assert.equal(validCheckoutCorrectionTime(rows, date, "13:28"), false);
  assert.equal(validCheckoutCorrectionTime(rows, date, "18:00"), true);
  assert.deepEqual(rows, original);
});

test("補最後簽退保留上午完整工時，不把缺卡區間自動填滿", () => {
  const date = "2026-10-13";
  const rows = [punch(date, "checkIn", "09:00"), punch(date, "checkOut", "11:30"), punch(date, "checkIn", "13:28")];
  assert.equal(calculateWorkHours(rows, date), 2.5);
  const fixed = [...rows, punch(date, "checkOut", "18:00")];
  assert.equal(calculateWorkHours(fixed, date), 7.03);
  assert.equal(attendanceState(fixed).openCheckIn, null);
  assert.equal(validCheckoutCorrectionTime(fixed, date, "18:30"), false);
});

test("人工補登只准插入有效的簽到簽退缺口", () => {
  const date = "2026-10-13";
  const rows = [punch(date, "checkIn", "09:00"), punch(date, "checkOut", "11:30"), punch(date, "checkIn", "13:28")];
  const validate = (type, time) => validateCorrectionInsertion(rows, { date, type, time, now: new Date(`${date}T19:00:00+08:00`) });
  assert.equal(validate("checkOut", "10:00").valid, false);
  assert.equal(validate("checkOut", "13:28").valid, false);
  assert.equal(validate("checkIn", "12:00").valid, false);
  assert.equal(validate("checkOut", "18:00").valid, true);
  const gap = [punch(date, "checkIn", "09:00"), punch(date, "checkIn", "13:28")];
  assert.equal(validateCorrectionInsertion(gap, { date, type: "checkOut", time: "11:30" }).valid, true);
});

test("實際時間必填，拒絕無效日期、時間與未來補登", () => {
  const now = new Date("2026-10-13T19:00:00+08:00");
  const validate = (date, time) => validateCorrectionInsertion([], { date, time, type: "checkIn", now });
  for (const time of ["", "25:00", "12:99", "18:001", "9:00"]) {
    assert.equal(validate("2026-10-13", time).valid, false);
  }
  assert.equal(validate("2026-02-30", "09:00").valid, false);
  assert.equal(validate("2026-10-13", "19:01").valid, false);
  assert.equal(validate("2026-10-13", "09:00").valid, true);
});

test("請假尚待核准可以不填實際時間，仍須有對應的未打卡狀態", () => {
  const date = "2026-10-13";
  const now = new Date(`${date}T19:00:00+08:00`);
  const checkIn = punch(date, "checkIn", "09:00");
  const checkOut = punch(date, "checkOut", "18:00");
  const validate = (rows, type) => validateReasonOnlyException(rows, { date, type, now });
  assert.equal(validate([], "checkIn").valid, true);
  assert.equal(validate([checkIn], "checkIn").valid, false);
  assert.equal(validate([], "checkOut").valid, false);
  assert.equal(validate([checkIn], "checkOut").openCheckIn.id, checkIn.id);
  assert.equal(validate([checkIn, checkOut], "checkOut").valid, false);
  for (const invalidDate of ["2026-02-30", "2026-10-14"]) {
    assert.equal(validateReasonOnlyException([], { date: invalidDate, type: "checkIn", now }).code, "invalid-argument");
  }
});

test("Firestore Timestamp 排序可識別最後簽到，無效原始時間不能靜默補登", () => {
  const date = "2026-10-13";
  const rows = [punch(date, "checkOut", "11:30"), punch(date, "checkIn", "09:00"), punch(date, "checkIn", "13:28")]
    .map((row) => ({ ...row, timestamp: { toDate: () => row.timestamp } }));
  assert.equal(attendanceState(rows).openCheckIn.id, "checkIn_13:28");
  assert.equal(validateCorrectionInsertion(rows, { date, type: "checkOut", time: "18:00" }).valid, true);
  const invalid = [...rows, { type: "checkOut", timestamp: "invalid" }];
  assert.equal(validateCorrectionInsertion(invalid, { date, type: "checkOut", time: "18:00" }).valid, false);
});
