"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { HttpsError } = require("firebase-functions/v2/https");
const { createAdminHandlers } = require("../src/lib/admin-service");

function copy(value) {
  if (Array.isArray(value)) return value.map(copy);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  }
  return value;
}

function fakeFirestore(initial = {}) {
  const documents = new Map(Object.entries(copy(initial)));
  const versions = new Map([...documents.keys()].map((name) => [name, 1]));
  let nextId = 1;
  const db = { documents, writes: [], beforeCommit: null, retries: 0 };
  function snapshot(name) {
    const data = copy(documents.get(name));
    return {
      id: name.split("/").at(-1), exists: documents.has(name),
      updateTime: documents.has(name) ? { seconds: versions.get(name), nanoseconds: 0 } : undefined,
      data: () => copy(data), ref: doc(name)
    };
  }
  function doc(name) { return { path: name, id: name.split("/").at(-1), get: async () => snapshot(name) }; }
  function collectionVersion(name) {
    return JSON.stringify([...versions].filter(([key]) => key.startsWith(`${name}/`)).sort());
  }
  function collection(name) {
    return {
      collectionPath: name,
      doc(id = `auto-${nextId++}`) { return doc(`${name}/${id}`); },
      async get() {
        return { docs: [...documents.keys()].filter((key) => key.startsWith(`${name}/`) && key.split("/").length === 2).map(snapshot) };
      }
    };
  }
  function put(name, data) {
    documents.set(name, copy(data));
    versions.set(name, (versions.get(name) || 0) + 1);
  }
  db.doc = doc;
  db.collection = collection;
  db.put = put;
  db.runTransaction = async (handler) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const reads = new Map();
      const collections = new Map();
      const staged = [];
      const value = await handler({
        async get(ref) {
          if (ref.path) {
            reads.set(ref.path, versions.get(ref.path) || 0);
            return snapshot(ref.path);
          }
          collections.set(ref.collectionPath, collectionVersion(ref.collectionPath));
          return ref.get();
        },
        create(ref, data) {
          if (documents.has(ref.path)) throw new Error("already exists");
          staged.push({ path: ref.path, data: copy(data), mode: "create" });
        },
        update(ref, data) {
          if (!documents.has(ref.path)) throw new Error("not found");
          staged.push({ path: ref.path, data: { ...copy(documents.get(ref.path)), ...copy(data) }, mode: "update" });
        }
      });
      if (staged.length && db.beforeCommit) {
        const hook = db.beforeCommit;
        db.beforeCommit = null;
        await hook(staged);
      }
      if ([...reads].some(([name, version]) => (versions.get(name) || 0) !== version)
        || [...collections].some(([name, version]) => collectionVersion(name) !== version)) {
        db.retries += 1;
        continue;
      }
      for (const write of staged) {
        put(write.path, write.data);
        db.writes.push(write);
      }
      return value;
    }
    throw new Error("transaction retries exhausted");
  };
  return db;
}

const officialDay = (date, name = "國定假日") => ({ date, name, type: "holiday" });
const source = (holidays) => ({ sourceUrl: "https://www.dgpa.gov.tw/FileConversion?filename=2026.csv", holidays });
const call = (data) => ({ auth: { uid: "admin" }, data });

function setup(initial, officialSource, role = "admin") {
  const db = fakeFirestore(initial);
  const loadedYears = [];
  let currentSource = officialSource;
  const handlers = createAdminHandlers({
    db,
    audit: async () => { throw new Error("calendar audit must be inside transaction"); },
    cleanText: (value, max = 500) => String(value || "").trim().slice(0, max),
    profileFor: async () => ({ id: "admin", name: "管理員", role, department: "行政" }),
    requireAdmin: (profile) => { if (profile.role !== "admin") throw new HttpsError("permission-denied", "只有管理員"); },
    requireReviewer: () => {}, rebuildAttendanceDaily: async () => {}, rebuildPunchGuard: async () => {},
    loadTaiwanHolidays: async (year) => {
      assert.equal(typeof year, "number");
      loadedYears.push(year);
      if (currentSource instanceof Error) throw currentSource;
      return copy(currentSource);
    }
  });
  return { db, handlers, loadedYears, replaceSource(value) { currentSource = value; } };
}

test("官方預覽不寫入，保留公司休息、補班、提早下班與異名日期", async () => {
  const { db, handlers, loadedYears } = setup({
    "calendarYears/2026": {
      year: "2026",
      days: [officialDay("2026-01-01", "開國紀念日"), officialDay("2026-02-16", "公司原名稱"),
        { date: "2026-02-17", name: "公司休息", type: "company_rest" },
        { date: "2026-02-18", name: "公司補班", type: "makeup_workday" }],
      specialClosures: [{ date: "2026-02-19", time: "16:00", reason: "公司活動" }]
    }
  }, source([officialDay("2026-01-01", "開國紀念日"), ...[16, 17, 18, 19, 20].map((day) => officialDay(`2026-02-${day}`, "春節"))]));
  const before = copy([...db.documents]);
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: "2026" }));
  assert.deepEqual(preview.additions, [officialDay("2026-02-20", "春節")]);
  assert.equal(preview.unchangedCount, 1);
  assert.equal(preview.conflicts.length, 4);
  assert.equal(preview.conflicts.find((row) => row.date === "2026-02-17").existingDay.type, "company_rest");
  assert.equal(preview.conflicts.find((row) => row.date === "2026-02-19").existingClosure.time, "16:00");
  assert.match(preview.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(loadedYears, [2026]);
  assert.deepEqual([...db.documents], before);
  assert.equal(db.writes.length, 0);
});

test("確認只新增選中日期，年度、目標年投影及稽核原子儲存", async () => {
  const existing = { date: "2026-02-17", name: "公司休息", type: "company_rest", note: "保留備註" };
  const closure = { date: "2026-02-18", time: "16:00", reason: "提早", note: "保留" };
  const otherClosures = [{ date: "2028-12-31", closeTime: "15:00", reason: "其他年度" }];
  const { db, handlers } = setup({
    "calendarYears/2026": { year: "2026", days: [existing], specialClosures: [closure] },
    "workSettings/default": { workStart: "08:30", holidayDates: ["2028-01-01", "2027-01-01", "2027-01-01", "2026-02-17"],
      makeupWorkDates: ["2027-02-06"], specialClosureDates: otherClosures }
  }, source([officialDay("2026-01-01", "開國紀念日"), officialDay("2026-02-17", "春節")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  const saved = await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions }));
  assert.equal(saved.addedCount, 1);
  assert.deepEqual(saved.days.find((row) => row.date === existing.date), existing);
  assert.deepEqual(saved.specialClosures, [closure]);
  assert.match(saved.revision, /^[a-f0-9]{64}$/);
  const settings = db.documents.get("workSettings/default");
  assert.equal(settings.workStart, "08:30");
  assert.deepEqual(settings.holidayDates.filter((date) => !date.startsWith("2026-")), ["2028-01-01", "2027-01-01", "2027-01-01"]);
  assert.deepEqual(settings.makeupWorkDates, ["2027-02-06"]);
  assert.deepEqual(settings.specialClosureDates.filter((row) => !row.date.startsWith("2026-")), otherClosures);
  assert.equal(db.writes.length, 3);
  assert.equal([...db.documents].filter(([name]) => name.startsWith("auditEvents/"))[0][1].action, "annual_calendar.official_holidays_imported");
});

test("空選取不建立年度、投影或稽核", async () => {
  const { db, handlers } = setup({}, source([officialDay("2026-01-01")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  const saved = await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: [] }));
  assert.equal(saved.addedCount, 0);
  assert.equal(db.documents.size, 0);
  assert.equal(db.writes.length, 0);
});

test("不能提交未預覽、改名、跨年度、重複或衝突日期", async () => {
  const { db, handlers } = setup({ "calendarYears/2026": {
    days: [{ date: "2026-02-17", name: "公司休息", type: "company_rest" }], specialClosures: []
  } }, source([officialDay("2026-01-01"), officialDay("2026-02-17")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  for (const additions of [[officialDay("2026-05-01")], [officialDay("2026-01-01", "任意改名")],
    [officialDay("2027-01-01")], [officialDay("2026-02-17")], [officialDay("2026-01-01"), officialDay("2026-01-01")]]) {
    await assert.rejects(() => handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions })));
  }
  assert.equal(db.writes.length, 0);
});

test("官方內容或年度在預覽後改變，要求重新預覽且零額外寫入", async () => {
  const state = setup({}, source([officialDay("2026-01-01")]));
  const preview = await state.handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  state.replaceSource(source([officialDay("2026-01-01", "新公告名稱")]));
  await assert.rejects(() => state.handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions })),
    (error) => error.code === "failed-precondition");
  state.replaceSource(source([officialDay("2026-01-01")]));
  state.db.put("calendarYears/2026", { days: [], specialClosures: [] });
  await assert.rejects(() => state.handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions })),
    (error) => error.code === "failed-precondition");
  assert.equal(state.db.writes.length, 0);
});

test("legacy遷移保留既有日期與有效提早下班，補班去重且預覽不先建立文件", async () => {
  const { db, handlers } = setup({ "workSettings/default": {
    holidayDates: ["2026-02-17", "2027-01-01"], makeupWorkDates: ["2026-02-18", "2026-02-18"],
    specialClosureDates: [{ date: "2026-02-19", closeTime: "16:30", reason: "公司活動" },
      { date: "2026-02-20", closeTime: "26:00", reason: "無效舊資料" }]
  } }, source([officialDay("2026-01-01"), officialDay("2026-02-17"), officialDay("2026-02-18"), officialDay("2026-02-19")]));
  const settingsBefore = copy(db.documents.get("workSettings/default"));
  const legacy = await handlers.getAnnualCalendar(call({ year: 2026 }));
  assert.equal(legacy.migrated, true);
  assert.equal(legacy.days.length, 2);
  assert.equal(legacy.specialClosures.length, 1);
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  assert.equal(preview.conflicts.length, 3);
  assert.equal(db.documents.has("calendarYears/2026"), false);
  const result = await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions }));
  assert.equal(result.days.length, 3);
  assert.equal(result.specialClosures[0].time, "16:30");
  assert.equal(result.specialClosures[0].reason, "公司活動");
  const settingsAfter = db.documents.get("workSettings/default");
  assert.deepEqual(settingsAfter.holidayDates, [...settingsBefore.holidayDates, "2026-01-01"]);
  assert.deepEqual(settingsAfter.makeupWorkDates, settingsBefore.makeupWorkDates);
  assert.deepEqual(settingsAfter.specialClosureDates, settingsBefore.specialClosureDates);
});

test("managed年度缺漏的legacy投影只作衝突依據，確認仍僅追加holidayDates", async () => {
  const settingsBefore = {
    holidayDates: ["2027-01-01", "2026-05-01", "2026-05-01"],
    makeupWorkDates: ["2026-02-17", "2026-02-17"],
    specialClosureDates: [{ date: "2026-02-18", closeTime: "16:30", reason: "原始提早下班", note: "完整保留" }],
    workStart: "08:45"
  };
  const { db, handlers } = setup({
    "calendarYears/2026": { days: [officialDay("2026-01-01", "開國紀念日")], specialClosures: [] },
    "workSettings/default": settingsBefore
  }, source([officialDay("2026-01-01", "開國紀念日"), officialDay("2026-02-17", "春節"),
    officialDay("2026-02-18", "春節"), officialDay("2026-05-01", "勞動節"), officialDay("2026-10-10", "國慶日")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  assert.deepEqual(preview.additions, [officialDay("2026-10-10", "國慶日")]);
  assert.equal(preview.unchangedCount, 1);
  assert.equal(preview.conflicts.length, 3);
  assert.equal(preview.conflicts.find((row) => row.date === "2026-02-17").existingDay.type, "makeup_workday");
  assert.equal(preview.conflicts.find((row) => row.date === "2026-02-18").existingClosure.time, "16:30");
  await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions }));
  const settingsAfter = db.documents.get("workSettings/default");
  assert.deepEqual(settingsAfter.holidayDates, [...settingsBefore.holidayDates, "2026-10-10"]);
  assert.deepEqual(settingsAfter.makeupWorkDates, settingsBefore.makeupWorkDates);
  assert.deepEqual(settingsAfter.specialClosureDates, settingsBefore.specialClosureDates);
  assert.equal(settingsAfter.workStart, settingsBefore.workStart);
  const calendar = db.documents.get("calendarYears/2026");
  assert.deepEqual(calendar.days, [officialDay("2026-01-01", "開國紀念日"), officialDay("2026-10-10", "國慶日")]);
});

test("managed年度的legacy衝突投影變更也必須重新預覽", async () => {
  const { db, handlers } = setup({
    "calendarYears/2026": { days: [], specialClosures: [] },
    "workSettings/default": { holidayDates: [], makeupWorkDates: ["2026-02-17"] }
  }, source([officialDay("2026-01-01"), officialDay("2026-02-17")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  db.put("workSettings/default", { holidayDates: [], makeupWorkDates: ["2026-02-18"] });
  await assert.rejects(() => handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions })),
    (error) => error.code === "failed-precondition");
  assert.equal(db.writes.length, 0);
});

test("同年度並行更新觸發transaction重試與版本拒絕，不蓋掉公司新設定", async () => {
  const { db, handlers } = setup({}, source([officialDay("2026-01-01")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  const addedByOther = { days: [{ date: "2026-06-01", name: "公司新增", type: "company_rest" }], specialClosures: [] };
  db.beforeCommit = async () => { db.put("calendarYears/2026", addedByOther); };
  await assert.rejects(() => handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions })),
    (error) => error.code === "failed-precondition");
  assert.equal(db.retries, 1);
  assert.deepEqual(db.documents.get("calendarYears/2026"), addedByOther);
  assert.equal(db.writes.length, 0);
});

test("另一年度並行更新cache時重試並保留對方資料，不默默重建其他年度", async () => {
  const { db, handlers } = setup({ "workSettings/default": { holidayDates: ["2027-01-01"], workStart: "09:00" },
    "calendarYears/2027": { days: [officialDay("2027-02-01")], specialClosures: [] }
  }, source([officialDay("2026-01-01")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  db.beforeCommit = async () => { db.put("workSettings/default", { holidayDates: ["2027-06-01"], workStart: "08:30" }); };
  await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions }));
  assert.equal(db.retries, 1);
  assert.deepEqual(db.documents.get("workSettings/default").holidayDates, ["2027-06-01", "2026-01-01"]);
  assert.equal(db.documents.get("workSettings/default").workStart, "08:30");
  assert.deepEqual(db.documents.get("calendarYears/2027").days, [officialDay("2027-02-01")]);
});

test("手動儲存仍重建全部managed年份投影，並支援revision防舊畫面覆蓋", async () => {
  const { db, handlers } = setup({
    "calendarYears/2027": { days: [officialDay("2027-01-01")], specialClosures: [{ date: "2027-06-01", time: "16:00", reason: "公司活動" }] },
    "workSettings/default": { holidayDates: ["2027-05-01", "2028-01-01"], workStart: "09:00" }
  }, source([]));
  const before = await handlers.getAnnualCalendar(call({ year: 2026 }));
  const saved = await handlers.saveAnnualCalendar(call({ year: 2026, revision: before.revision, days: [officialDay("2026-01-01")], specialClosures: [] }));
  assert.equal(saved.success, true);
  assert.deepEqual(db.documents.get("workSettings/default").holidayDates, ["2026-01-01", "2027-01-01", "2028-01-01"]);
  assert.equal(db.documents.get("workSettings/default").specialClosureDates[0].closeTime, "16:00");
  const writes = db.writes.length;
  await assert.rejects(() => handlers.saveAnnualCalendar(call({ year: 2026, revision: before.revision, days: [], specialClosures: [] })),
    (error) => error.code === "failed-precondition");
  assert.equal(db.writes.length, writes);
  assert.equal(typeof saved.revision, "string");
});

test("分區颱風假與同日補班、提早下班並存，舊版手動儲存可保留", async () => {
  const date = "2026-07-11";
  const makeup = { date, name: "公司補班", type: "makeup_workday" };
  const closure = { date, time: "16:00", reason: "提早結束" };
  const laterTyphoon = { date: "2027-08-20", name: "次年停班", regions: ["south"] };
  const { db, handlers } = setup({
    "calendarYears/2026": { days: [makeup], specialClosures: [closure] },
    "calendarYears/2027": { days: [], specialClosures: [] },
    "workSettings/default": { typhoonDays: [laterTyphoon] }
  }, source([]));
  const entries = { year: 2026, days: [makeup], specialClosures: [closure] };
  const saved = await handlers.saveAnnualCalendar(call({ ...entries, typhoonDays: [
    { date, name: "分區停班", regions: ["central", "north", "central"] }
  ] }));
  const rule = { date, name: "分區停班", regions: ["north", "central"] };
  assert.deepEqual(saved.days, [makeup]);
  assert.deepEqual(saved.specialClosures, [closure]);
  assert.deepEqual(saved.typhoonDays, [rule]);
  const afterOldClient = await handlers.saveAnnualCalendar(call(entries));
  assert.deepEqual(afterOldClient.typhoonDays, [rule]);
  const settings = db.documents.get("workSettings/default");
  assert.deepEqual(settings.typhoonDays, [rule, laterTyphoon]);
  assert.deepEqual(settings.holidayDates, []);
  assert.deepEqual(settings.makeupWorkDates, [date]);
  await handlers.saveAnnualCalendar(call({ ...entries, typhoonDays: [] }));
  assert.deepEqual(db.documents.get("workSettings/default").typhoonDays, [laterTyphoon]);
  assert.deepEqual(db.documents.get("calendarYears/2026").specialClosures, [closure]);
});

test("颱風假拒絕無地區、非公司地區、跨年度與重複日期", async () => {
  const { db, handlers } = setup({}, source([]));
  const rule = { date: "2026-07-11", name: "分區停班", regions: ["north"] };
  for (const typhoonDays of [null, [{ ...rule, regions: [] }], [{ ...rule, regions: ["east"] }],
    [{ ...rule, date: "2027-07-11" }], [rule, { ...rule, regions: ["central"] }]]) {
    await assert.rejects(() => handlers.saveAnnualCalendar(call({ year: 2026, typhoonDays })),
      (error) => error.code === "invalid-argument");
  }
  assert.equal(db.writes.length, 0);
});

test("官方匯入預覽顯示同日的分區颱風假，確認新增其他日期時仍保留分區設定", async () => {
  const rule = { date: "2026-10-10", name: "分區停班", regions: ["central"] };
  const nextYearRule = { date: "2027-08-20", name: "次年停班", regions: ["south"] };
  const holiday = officialDay("2026-02-28", "和平紀念日");
  const { db, handlers } = setup({
    "calendarYears/2026": { days: [], specialClosures: [], typhoonDays: [rule] },
    "workSettings/default": { typhoonDays: [rule, nextYearRule] }
  }, source([holiday, officialDay(rule.date, "國慶日")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  assert.deepEqual(preview.conflicts, [{ date: rule.date, name: "國慶日", existingTyphoon: rule }]);
  assert.deepEqual(preview.additions, [holiday]);
  const saved = await handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions }));
  assert.deepEqual(saved.days, [holiday]);
  assert.deepEqual(saved.typhoonDays, [rule]);
  assert.deepEqual(db.documents.get("workSettings/default").typhoonDays, [rule, nextYearRule]);
});

test("稽核寫入失敗時年度與投影一起回滾", async () => {
  const { db, handlers } = setup({}, source([officialDay("2026-01-01")]));
  const preview = await handlers.previewTaiwanHolidayImport(call({ year: 2026 }));
  db.beforeCommit = async () => { throw new Error("audit storage failure"); };
  await assert.rejects(() => handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: preview.revision, additions: preview.additions })), /audit storage failure/);
  assert.equal(db.documents.size, 0);
  assert.equal(db.writes.length, 0);
});

test("非管理員不可預覽或確認，來源失敗不寫入，年度驗證先於官方載入", async () => {
  const denied = setup({}, source([]), "manager");
  await assert.rejects(() => denied.handlers.previewTaiwanHolidayImport(call({ year: 2026 })), (error) => error.code === "permission-denied");
  await assert.rejects(() => denied.handlers.saveTaiwanHolidayImport(call({ year: 2026, revision: "x", additions: [] })), (error) => error.code === "permission-denied");
  assert.equal(denied.loadedYears.length, 0);
  const missing = Object.assign(new Error("missing year"), { code: "year-unavailable" });
  const unavailable = setup({}, missing);
  await assert.rejects(() => unavailable.handlers.previewTaiwanHolidayImport(call({ year: 2026 })), (error) => error.code === "failed-precondition");
  await assert.rejects(() => unavailable.handlers.previewTaiwanHolidayImport(call({ year: 1999 })), (error) => error.code === "invalid-argument");
  await assert.rejects(() => unavailable.handlers.previewTaiwanHolidayImport(call({ year: "2026oops" })), (error) => error.code === "invalid-argument");
  assert.deepEqual(unavailable.loadedYears, [2026]);
  assert.equal(unavailable.db.writes.length, 0);
});
