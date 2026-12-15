"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadTaiwanHolidays, TaiwanHolidaySourceError } = require("../src/lib/taiwan-holiday-source");

const METADATA_URL = "https://data.gov.tw/api/v2/rest/dataset/14718";
const CSV_URL = "https://www.dgpa.gov.tw/FileConversion?filename=dgpa/files/202506/a52331bd-a189-466b-b0f0-cae3062bbf74.csv&nfix=&name=calendar.csv";
const resource = (year = 2026, overrides = {}) => ({
  resourceDescription: `${year - 1911}年中華民國政府行政機關辦公日曆表`,
  resourceFormat: "CSV", resourceCharacterEncoding: "UTF-8", resourceDownloadUrl: CSV_URL, ...overrides
});
const metadata = resources => JSON.stringify({ success: true, result: { distribution: resources } });
function quote(value) { return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value; }
function calendar(year = 2026, changes = {}) {
  const rows = ["西元日期,星期,是否放假,備註"];
  for (let day = new Date(Date.UTC(year, 0, 1)); day.getUTCFullYear() === year; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10).replace(/-/g, "");
    const changed = changes[date];
    const status = changed?.status ?? ([0, 6].includes(day.getUTCDay()) ? "2" : "0");
    const name = changed?.name ?? (date.endsWith("0101") ? "開國紀念日" : "");
    rows.push([date, "日一二三四五六"[day.getUTCDay()], date.endsWith("0101") && !changed ? "2" : status, name].map(quote).join(","));
  }
  return `\uFEFF${rows.join("\r\n")}\r\n`;
}
function fakeSource({ resources = [resource()], csv = calendar(), metadataBody, responses } = {}) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (responses) return responses(url, calls.length);
      return new Response(url === METADATA_URL ? (metadataBody ?? metadata(resources)) : csv);
    }
  };
}
const errorCode = code => error => error instanceof TaiwanHolidaySourceError && error.code === code;

test("官方四欄 UTF-8 BOM：只匯全國具名2，包含週末國定日與補假，保留日期排序", async () => {
  const source = fakeSource({ csv: calendar(2026, {
    "20260220": { status: "2", name: "補假" }, "20260228": { status: "2", name: "和平紀念日" },
    "20260501": { status: "2", name: "勞動節" }, "20260928": { status: "2", name: "孔子誕辰紀念日/教師節" },
    "20261225": { status: "2", name: "行憲紀念日" }, "20260105": { status: "2", name: "" },
    "20260106": { status: "2", name: "原住民族歲時祭儀" }, "20260107": { status: "2", name: "選舉投票日" },
    "20260108": { status: "0", name: "國慶日" }
  }) });
  const result = await loadTaiwanHolidays(2026, source);
  assert.equal(result.sourceUrl, CSV_URL);
  assert.deepEqual(result.holidays, [
    ["2026-01-01", "開國紀念日"], ["2026-02-20", "補假"], ["2026-02-28", "和平紀念日"],
    ["2026-05-01", "勞動節"], ["2026-09-28", "孔子誕辰紀念日/教師節"], ["2026-12-25", "行憲紀念日"]
  ].map(([date, name]) => ({ date, name, type: "holiday" })));
  assert.equal(source.calls.length, 2);
  for (const { options } of source.calls) {
    assert.equal(options.redirect, "manual"); assert.equal(options.credentials, "omit");
    assert(options.signal instanceof AbortSignal);
  }
});

test("2027來源依年度選取，同版優先UTF-8並排除Google；支援quote與中英分號名稱", async () => {
  const source = fakeSource({ resources: [resource(), resource(2027, { resourceCharacterEncoding: "BIG5" }),
    resource(2027, { resourceDescription: "116年中華民國政府行政機關辦公日曆表_Google行事曆專用" }), resource(2027)],
  csv: calendar(2027, { "20270928": { status: "2", name: "孔子誕辰紀念日,教師節；孔子誕辰紀念日;教師節" },
    "20270501": { status: "2", name: "勞動節" }, "20271231": { status: "2", name: "補假" },
    "20270105": { status: "2", name: '選舉"投票",特例' } }) });
  assert.deepEqual((await loadTaiwanHolidays(2027, source)).holidays.map(row => row.date), ["2027-01-01", "2027-05-01", "2027-09-28", "2027-12-31"]);
});

test("同年度有修正版時優先選官方修正版；資源編碼與網址仍須通過驗證", async () => {
  const revised = CSV_URL.replace("202506", "202607");
  const source = fakeSource({ resources: [resource(), resource(2026, {
    resourceDescription: "115年中華民國政府行政機關辦公日曆表(修正版)", resourceDownloadUrl: revised
  })] });
  assert.equal((await loadTaiwanHolidays(2026, source)).sourceUrl, revised);
});

test("缺年度、無效年度與壞metadata使用可辨識錯誤，沒有抓任意下載網址", async () => {
  const source = fakeSource();
  await assert.rejects(() => loadTaiwanHolidays(2027, source), errorCode("year-unavailable"));
  assert.equal(source.calls.length, 1);
  for (const year of ["2026", 2026.5, 1911, 2201]) {
    await assert.rejects(() => loadTaiwanHolidays(year, source), errorCode("invalid-year"));
  }
  for (const body of ["not json", "{}", JSON.stringify({ success: false, result: { distribution: [] } })]) {
    await assert.rejects(() => loadTaiwanHolidays(2026, fakeSource({ metadataBody: body })), errorCode("metadata-invalid"));
  }
});

test("下載網址只能官方HTTPS固定路徑與CSV filename，拒絕任意host、port、query與目錄逃逸", async () => {
  for (const url of [CSV_URL.replace("https:", "http:"), CSV_URL.replace("www.dgpa.gov.tw", "example.com"),
    CSV_URL.replace("www.dgpa.gov.tw", "www.dgpa.gov.tw.evil.example"), CSV_URL.replace("www.dgpa.gov.tw", "www.dgpa.gov.tw:8443"),
    CSV_URL.replace("www.dgpa.gov.tw", "user:pass@www.dgpa.gov.tw"), CSV_URL.replace("FileConversion", "Other"),
    CSV_URL.replace("dgpa/files/202506", "dgpa/files/../../secret"), CSV_URL + "&url=https://example.com",
    CSV_URL + "&filename=evil.csv", CSV_URL + "#fragment", CSV_URL.replace("nfix=", "nfix=php")]) {
    const source = fakeSource({ resources: [resource(2026, { resourceDownloadUrl: url })] });
    await assert.rejects(() => loadTaiwanHolidays(2026, source), errorCode("resource-invalid"));
    assert.equal(source.calls.length, 1);
  }
});

test("網路錯誤、HTTP錯誤與redirect可辨識，且redirect不會被繼續跟隨", async () => {
  await assert.rejects(() => loadTaiwanHolidays(2026, { fetchImpl: async () => { throw new TypeError("offline"); } }), errorCode("network"));
  for (const status of [301, 302, 307]) {
    const source = fakeSource({ responses: () => new Response(null, { status, headers: { location: "https://example.com" } }) });
    await assert.rejects(() => loadTaiwanHolidays(2026, source), errorCode("redirect"));
    assert.equal(source.calls.length, 1);
  }
  await assert.rejects(() => loadTaiwanHolidays(2026, fakeSource({ responses: () => new Response(null, { status: 503 }) })), errorCode("http"));
});

test("依content-length與實際串流大小限制檔案，拒絕非UTF-8內容", async () => {
  const fetchCsv = response => fakeSource({ responses: (url, count) => count === 1 ? new Response(metadata([resource()])) : response });
  await assert.rejects(() => loadTaiwanHolidays(2026, fetchCsv(new Response("tiny", { headers: { "content-length": "524289" } }))), errorCode("size-limit"));
  await assert.rejects(() => loadTaiwanHolidays(2026, fetchCsv(new Response("x".repeat(524289)))), errorCode("size-limit"));
  await assert.rejects(() => loadTaiwanHolidays(2026, fetchCsv(new Response(Uint8Array.from([0xff, 0xfe, 0x80])))), errorCode("encoding-invalid"));
});

test("CSV資料不完整、日期/星期/狀態錯誤、重複日期與不閉合引號都拒絕整次匯入", async () => {
  const csv = calendar();
  for (const invalid of [csv.replace("西元日期", "日期"), csv.replace("20260102,五,0,\r\n", ""),
    csv.replace("20260102,五,0,", "20260101,四,0,"), csv.replace("20260102,五,0,", "20260102,四,0,"),
    csv.replace("20260102,五,0,", "20260102,五,1,"), csv.replace("20260102,五,0,", '20260102,五,0,"未結束'),
    csv.replace("20260102,五,0,", '20260102,五,0,"補假"junk'), csv.replace("20260102,五,0,", "20260230,一,0,"),
    csv.replace("20260102,五,0,", "20270102,六,0,")]) {
    await assert.rejects(() => loadTaiwanHolidays(2026, fakeSource({ csv: invalid })), errorCode("csv-invalid"));
  }
});

test("閏年接受完整366天；空白備註的平日2不自行猜成全國假日", async () => {
  const source = fakeSource({ resources: [resource(2028)], csv: calendar(2028, { "20280103": { status: "2", name: "" } }) });
  assert.deepEqual((await loadTaiwanHolidays(2028, source)).holidays, [{ date: "2028-01-01", name: "開國紀念日", type: "holiday" }]);
});

test("2024官方複合國定名稱不漏匯，補行上班狀態0仍排除", async () => {
  const source = fakeSource({ resources: [resource(2024)], csv: calendar(2024, {
    "20240404": { status: "2", name: "兒童節及民族掃墓節" }, "20240217": { status: "0", name: "補行上班" }
  }) });
  assert.deepEqual((await loadTaiwanHolidays(2024, source)).holidays.map(row => row.date), ["2024-01-01", "2024-04-04"]);
});

test("2025優先BIG5官方修正版而非舊UTF8；以官方header與國定日位元組確認解碼", async () => {
  // These short Big5 constants are the published header, weekdays and 開國紀念日;
  // all dates and rows are generated synthetic fixtures rather than a downloaded calendar copy.
  const header = Buffer.from("a6e8a4b8a4e9b4c12cac50b4c12cac4fa75fa9f1b0b22cb3c6b5f90d0a", "hex");
  const weekday = ["a4e9", "a440", "a447", "a454", "a57c", "a4ad", "a4bb"];
  const chunks = [header];
  for (let day = new Date("2025-01-01T00:00:00Z"); day.getUTCFullYear() === 2025; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10).replace(/-/g, "");
    const first = date === "20250101";
    chunks.push(Buffer.from(`${date},`), Buffer.from(weekday[day.getUTCDay()], "hex"),
      Buffer.from(`,${first || [0, 6].includes(day.getUTCDay()) ? "2" : "0"},`),
      first ? Buffer.from("b67db0eaacf6a9c0a4e9", "hex") : Buffer.alloc(0), Buffer.from("\r\n"));
  }
  const revised = CSV_URL.replace("202506", "202510");
  const source = fakeSource({ resources: [resource(2025), resource(2025, {
    resourceDescription: "114年中華民國政府行政機關辦公日曆表(1141020更新)",
    resourceCharacterEncoding: "BIG5", resourceDownloadUrl: revised
  })], csv: Buffer.concat(chunks) });
  const result = await loadTaiwanHolidays(2025, source);
  assert.equal(result.sourceUrl, revised);
  assert.deepEqual(result.holidays, [{ date: "2025-01-01", name: "開國紀念日", type: "holiday" }]);
});

test("讀取政府來源逾時使用可辨識錯誤並中止請求", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const promise = loadTaiwanHolidays(2026, { fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }) });
  context.mock.timers.tick(15_000);
  await assert.rejects(() => promise, errorCode("timeout"));
});

test("即使fetch實作擅自follow redirect，改變最終URL仍拒絕", async () => {
  const response = new Response(metadata([resource()]));
  Object.defineProperty(response, "url", { value: "https://example.com/metadata" });
  await assert.rejects(() => loadTaiwanHolidays(2026, fakeSource({ responses: () => response })), errorCode("redirect"));
});
