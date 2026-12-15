import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { analyzeAttendanceSequence } from "../js/attendance-sequence.js";
import { validManualAttendanceInput } from "../js/manual-attendance-dialog.js";
import { findTyphoonDay } from "../js/work-schedule.js";
import { normalizeWorkRegion } from "../js/work-regions.js";
import { isBeforeStartDate, normalizeStartDate } from "../js/employment.js";
import { spreadsheetSafeText } from "../js/employee-transfer-csv.js";

const date = "2026-11-19";
const at = (time, day = date) => new Date(`${day}T${time}:00+08:00`);
const punch = (type, time, day = date) => Object.freeze({ date: day, type, timestamp: at(time, day) });
const openRows = Object.freeze([
  punch("checkIn", "09:00"), punch("checkOut", "11:30"), punch("checkIn", "13:28")
]);
const leave = { status: "approved", leaveType: "personal", startTime: at("11:30"), endTime: at("13:30") };
const settings = {
  workStart: "09:00", workEnd: "18:00", lunchStart: "12:00", lunchEnd: "13:00",
  standardHours: 8, lateGraceMinutes: 0,
  workShifts: [{ id: "day", name: "日班", workStart: "09:00", workEnd: "18:00" }]
};
const user = { id: "synthetic-user", name: "測試員工", defaultShiftId: "day" };

// The page module initializes Firebase on import. Evaluate its existing pure report
// functions with local dependencies so these tests cannot connect to Firebase.
const source = readFileSync(new URL("../js/admin.js", import.meta.url), "utf8");
let downloadedCsv = "";
const manualState = { answers: [], prompts: [], writes: [], toasts: [], fail: false };
const report = vm.runInNewContext(
  source.slice(source.indexOf("function buildTodayMissingClockInUsers"), source.indexOf("function renderAttendanceUserOptions"))
    + source.slice(source.indexOf("function buildMonthlyAttendanceStats"), source.indexOf("function bindCreateEmployeeForm"))
    + source.slice(source.indexOf("function buildAttendancePrintRows"))
    + `\n({ buildAttendanceSummaryRows, buildMonthlyAttendanceStats, monthlyStatsHtml,
      buildAttendancePrintRows, attendanceRecordStatusForReport, summaryStatusText,
      summaryStatusBadge, manualPunchActionHtml, downloadAttendanceCsv,
      companyAttendanceWorkbookXml, createManualAttendanceRecord, buildTodayMissingClockInUsers })`,
  {
    analyzeAttendanceSequence,
    Date,
    hoursBetween: (start, end) => Math.max(0, (end - start) / 36e5),
    timeToDate: (day, time) => at(time, day),
    fmtTime: (value) => {
      const shifted = new Date(new Date(value).getTime() + 8 * 3600000);
      return shifted.toISOString().slice(11, 16);
    },
    findSpecialClosure: () => null,
    findTyphoonDay,
    normalizeWorkRegion,
    isBeforeStartDate,
    spreadsheetSafeText,
    todayKey: () => date,
    leaveTypeLabel: (type) => type,
    adminProfile: { role: "admin" },
    validManualAttendanceInput,
    requestManualAttendanceCorrection: async (options) => {
      manualState.prompts.push(options);
      return manualState.answers.shift() ?? null;
    },
    showToast: (message, variant) => manualState.toasts.push({ message, variant }),
    callSecureFunction: async (name, data) => {
      manualState.writes.push({ name, data });
      if (manualState.fail) throw new Error("簽退時間必須晚於最後一次簽到");
    },
    refreshAttendancePage: async () => {},
    Blob: class { constructor(parts) { downloadedCsv = parts.join(""); } },
    URL: { createObjectURL: () => "local-test", revokeObjectURL: () => {} },
    document: { createElement: () => ({ click() {} }) }
  }
);

function summary(rows = openRows, leaves = [leave]) {
  return report.buildAttendanceSummaryRows(rows, user, settings, leaves)[0];
}

test("月中到職從到職當天計算，原始的到職前打卡不認列也不匯出成出勤", () => {
  const period = { year: 2026, month: 11 };
  const recruit = { ...user, startDate: "2026-11-18" };
  const priorRows = [punch("checkIn", "08:37", "2026-11-17"), punch("checkOut", "17:42", "2026-11-17")];
  const rows = report.buildAttendanceSummaryRows(priorRows, recruit, settings, [], period);
  assert.deepEqual(Array.from(rows, (item) => item.date), ["2026-11-19", "2026-11-18"]);
  assert.equal(report.buildMonthlyAttendanceStats(rows).expectedHours, 16);
  assert.equal(report.buildMonthlyAttendanceStats(rows).workHours, 0);
  assert.equal(priorRows.length, 2);
  report.downloadAttendanceCsv(rows, recruit, period);
  assert.doesNotMatch(downloadedCsv, /2026-11-17|08:37/);
  const printed = report.buildAttendancePrintRows(recruit, rows, priorRows, [], settings, period);
  assert.equal(printed[16].note, "到職前");
  assert.equal(printed[16].morningIn1, undefined);
  assert.match(report.companyAttendanceWorkbookXml([{ user: recruit, summaryRows: rows, printRows: printed }], settings, period), /到職前/);
  assert.ok(report.buildAttendanceSummaryRows(priorRows, user, settings, [], period).some((item) => item.date === "2026-11-17"));
});

test("今日未打卡名單包含今天到職的人員，排除未來才到職的人員", () => {
  const firstDay = { ...user, id: "first-day", startDate: date };
  const future = { ...user, id: "future", startDate: "2026-11-20" };
  const lateDate = { ...user, id: "malformed", startDate: "2026-02-31" };
  const result = report.buildTodayMissingClockInUsers([firstDay, future, lateDate], [], settings, date);
  assert.deepEqual(Array.from(result.missingUsers, (employee) => employee.id), [firstDay.id, lateDate.id]);
  assert.equal(normalizeStartDate("2028-02-29"), "2028-02-29");
  assert.equal(normalizeStartDate("2027-02-29"), "");
  assert.equal(normalizeStartDate("2026-11-18T00:00:00Z"), "");
});

test("出勤月報與匯出保留颱風日的實際打卡，應出勤與核准請假認列皆為零", () => {
  const regionUser = { ...user, workRegion: "north" };
  const regionalSettings = { ...settings, typhoonDays: [{ date, regions: ["north"] }] };
  const period = { year: 2026, month: 11 };
  const punches = [punch("checkIn", "10:00"), punch("checkOut", "16:00")];
  const [row] = report.buildAttendanceSummaryRows(punches, regionUser, regionalSettings, [leave]);
  assert.equal(row.workHours, 5);
  assert.equal(row.expectedHours, 0);
  assert.equal(row.creditedLeaveHours, 0);
  assert.equal(row.lateMinutes, 0);
  assert.equal(row.earlyLeaveMinutes, 0);
  assert.equal(row.status, "typhoon");
  assert.equal(report.buildMonthlyAttendanceStats([row, { expectedHours: 8, workHours: 5, status: "workTimeNotEnough" }]).shortageHours, 3);
  const day = report.buildAttendancePrintRows(regionUser, [row], punches, [leave], regionalSettings, period, true)[18];
  assert.equal(day.workHours, "5");
  assert.equal(day.leaveHours, "");
  assert.equal(day.note, "分區颱風假");
  report.downloadAttendanceCsv([row], regionUser, period);
  assert.match(downloadedCsv, /分區颱風假/);
  const [open] = report.buildAttendanceSummaryRows([punches[0]], regionUser, regionalSettings);
  assert.equal(open.status, "incomplete");
  assert.equal(open.missingType, "checkOut");
  assert.match(report.manualPunchActionHtml(open), /補簽退/);
});

test("颱風日受影響員工不列為未簽到，缺少地區則列為個別確認", () => {
  const north = { ...user, id: "north", workRegion: "north" };
  const central = { ...user, id: "central", workRegion: "central" };
  const regionalSettings = { ...settings, typhoonDays: [{ date, regions: ["north"] }] };
  const period = { year: 2026, month: 11 };
  const { missingUsers, regionReviewUsers } = report.buildTodayMissingClockInUsers([north, central, user], [], regionalSettings, date);
  assert.deepEqual([...missingUsers.map((employee) => employee.id)], ["central"]);
  assert.deepEqual([...regionReviewUsers.map((employee) => employee.id)], [user.id]);
  const getRow = (employee) => report.buildAttendanceSummaryRows([], employee, regionalSettings, [leave], period)
    .find((row) => row.date === date);
  assert.equal(getRow(north).status, "typhoon");
  assert.equal(getRow(north).missingType, "");
  assert.equal(getRow(central).status, "missing");
  const unresolved = getRow(user);
  assert.equal(unresolved.status, "regionReview");
  assert.equal(unresolved.expectedHours, 0);
  assert.equal(unresolved.creditedLeaveHours, 0);
  assert.match(report.summaryStatusBadge(unresolved), /需個別確認/);
});

test("多段出勤最後未配對簽到仍屬漏簽退，保留原始紀錄與已完成工時", () => {
  const result = analyzeAttendanceSequence([openRows[2], openRows[0], openRows[1]]);
  assert.equal(result.firstCheckIn, openRows[0]);
  assert.equal(result.lastCheckOut, openRows[1]);
  assert.equal(result.finalCheckOut, null);
  assert.equal(result.unmatchedCheckIn, openRows[2]);
  assert.equal(result.hasOpenCheckIn, true);
  assert.equal(result.workRanges.length, 1);
  assert.equal((result.workRanges[0].end - result.workRanges[0].start) / 36e5, 2.5);
  assert.equal(openRows.length, 3);
});

test("有效最終簽退關閉最後一段，時間可為 Date、Firestore Timestamp 或序列化 Timestamp", () => {
  const finalOut = { date, type: "checkOut", timestamp: { toDate: () => at("18:00") } };
  const earlier = { date, type: "checkIn", timestamp: { seconds: at("09:00").getTime() / 1000 } };
  const result = analyzeAttendanceSequence([finalOut, earlier, { type: "checkOut", timestamp: "invalid" }]);
  assert.equal(result.finalCheckOut, finalOut);
  assert.equal(result.hasOpenCheckIn, false);
  assert.equal(result.workRanges.length, 1);
  assert.equal(analyzeAttendanceSequence([]).hasOpenCheckIn, false);
});

test("漏簽退月報不把中途簽退當成最終下班或早退，提供管理員補簽退", () => {
  const row = summary();
  assert.equal(row.status, "incomplete");
  assert.equal(row.missingType, "checkOut");
  assert.equal(row.pendingCorrection, true);
  assert.equal(row.checkOutText, "-");
  assert.equal(row.earlyLeaveMinutes, 0);
  assert.equal(row.workHours, 2.5);
  assert.equal(row.creditedLeaveHours, 1);
  assert.match(report.summaryStatusBadge(row), /漏簽退（待補登）/);
  assert.match(report.manualPunchActionHtml(row), /補簽退/);
  assert.equal(report.attendanceRecordStatusForReport(openRows[1], user, settings, [leave], analyzeAttendanceSequence(openRows)), "normal");
});

test("月統計保留已確認工時，待補登日不列為已確認不足或早退", () => {
  const result = report.buildMonthlyAttendanceStats([summary(), {
    expectedHours: 8, workHours: 6, creditedLeaveHours: 1,
    earlyLeaveMinutes: 60, lateMinutes: 0, status: "earlyLeave"
  }]);
  assert.equal(result.workHours, 8.5);
  assert.equal(result.pendingCorrectionCount, 1);
  assert.equal(result.shortageHours, 1);
  assert.equal(result.earlyLeaveCount, 1);
  assert.equal(result.earlyLeaveMinutes, 60);
  assert.match(report.monthlyStatsHtml(result), /已確認不足 1 小時；1 天待補登/);
});

test("填入真正下班時間後正常計算工時，真實早退仍保留", () => {
  const complete = summary([...openRows, punch("checkOut", "18:00")]);
  assert.equal(complete.status, "normal");
  assert.equal(complete.workHours, 7);
  assert.equal(complete.creditedLeaveHours, 1);
  assert.equal(complete.pendingCorrection, false);
  const early = summary([...openRows, punch("checkOut", "17:00")]);
  assert.equal(early.status, "earlyLeave");
  assert.equal(early.earlyLeaveMinutes, 60);
});

test("CSV、一般列印、改正列印及公司 Excel 保留漏簽退狀態與空白最終簽退", () => {
  const row = summary();
  report.downloadAttendanceCsv([row], user, { year: 2026, month: 11 });
  assert.match(downloadedCsv, /漏簽退（待補登）/);
  assert.match(downloadedCsv, /"09:00","-","2\.5","0","0"/);
  for (const corrected of [false, true]) {
    const printRows = report.buildAttendancePrintRows(user, [row], openRows, [leave], settings, { year: 2026, month: 11 }, corrected);
    const printed = printRows.find((item) => item.day === 19);
    assert.equal(printed.morningOut1, "11:30");
    assert.equal(printed.afternoonIn1, "13:28");
    assert.equal(printed.afternoonOut2, "");
    assert.equal(Number(printed.workHours), 2.5);
    assert.match(printed.note, /漏簽退（待補登）/);
    const workbook = report.companyAttendanceWorkbookXml([{ user, summaryRows: [row], printRows }], settings, { year: 2026, month: 11 });
    assert.match(workbook, /漏簽退（待補登）/);
  }
});

test("下午中途簽退留在中途欄，漏簽退的外勤改正列印不調整任何實際時間", () => {
  const rows = [punch("checkIn", "06:00"), punch("checkOut", "12:00"), punch("checkIn", "13:00"), punch("checkOut", "14:00"), punch("checkIn", "15:00")];
  const row = summary(rows, []);
  const printed = report.buildAttendancePrintRows({ ...user, workMode: "field" }, [row], rows, [], settings, { year: 2026, month: 11 }, true).find((item) => item.day === 19);
  assert.equal(printed.morningIn1, "06:00");
  assert.equal(printed.afternoonOut1, "14:00");
  assert.equal(printed.afternoonOut2, "");
  assert.match(printed.afternoonIn1, /13:00/);
  assert.match(printed.afternoonIn1, /15:00/);
  assert.match(printed.note, /漏簽退/);
});

test("管理員補簽退初始時間留空，取消或未填實際時間／原因不送出，後端拒絕時顯示原因", async () => {
  const dataset = { userId: user.id, date, type: "checkOut" };
  for (const correction of [null, {time:"",reason:"忘記打卡"}, {time:"18:00",reason:""}, {time:"25:00",reason:"忘記打卡"}]) {
    manualState.answers = [correction];
    manualState.prompts = [];
    manualState.writes = [];
    await report.createManualAttendanceRecord(dataset, { [user.id]: user }, settings);
    assert.equal(manualState.prompts[0].defaultTime, "");
    assert.equal(manualState.writes.length, 0);
  }
  manualState.answers = [{time:"17:42",reason:"本人確認實際離開時間"}];
  manualState.fail = true;
  await report.createManualAttendanceRecord(dataset, { [user.id]: user }, settings);
  assert.equal(manualState.toasts.at(-1).variant, "danger");
  assert.match(manualState.toasts.at(-1).message, /簽退時間必須晚於最後一次簽到/);
});
