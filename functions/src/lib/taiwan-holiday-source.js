"use strict";

const METADATA_URL = "https://data.gov.tw/api/v2/rest/dataset/14718";
const TIMEOUT_MS = 12_000;
const METADATA_MAX_BYTES = 2 * 1024 * 1024;
const CSV_MAX_BYTES = 512 * 1024;
const NATIONAL_NAMES = new Set([
  "開國紀念日", "和平紀念日", "小年夜", "農曆除夕", "除夕", "春節", "兒童節",
  "清明節", "民族掃墓節", "兒童節及民族掃墓節", "勞動節", "端午節", "中秋節", "孔子誕辰紀念日", "教師節",
  "國慶日", "臺灣光復暨金門古寧頭大捷紀念日", "臺灣光復節", "行憲紀念日", "補假"
]);

class TaiwanHolidaySourceError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "TaiwanHolidaySourceError";
    this.code = code;
  }
}

const failure = (code, message, cause) => new TaiwanHolidaySourceError(code, message, cause);

function officialDownloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw failure("resource-invalid", "官方假日下載網址格式無效。"); }
  const keys = [...url.searchParams.keys()];
  const filename = url.searchParams.get("filename") || "";
  if (url.protocol !== "https:" || url.hostname !== "www.dgpa.gov.tw" || url.port
    || url.username || url.password || url.hash || url.pathname !== "/FileConversion"
    || keys.some(key => !["filename", "name", "nfix"].includes(key)) || new Set(keys).size !== keys.length
    || (url.searchParams.get("nfix") || "") !== ""
    || !/^dgpa\/files\/\d{6}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.csv$/i.test(filename)) {
    throw failure("resource-invalid", "官方假日下載網址不在允許的政府資源範圍。");
  }
  return url.href;
}

async function readOfficial(fetchImpl, url, maxBytes, encoding = "utf-8") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let reader;
  try {
    const response = await fetchImpl(url, { redirect: "manual", signal: controller.signal, credentials: "omit" });
    if (response.status >= 300 && response.status < 400) throw failure("redirect", "政府假日來源重新導向，請確認來源後重試。");
    if (!response.ok) throw failure("http", `政府假日來源回應錯誤（HTTP ${response.status}）。`);
    if (response.url && new URL(response.url).href !== new URL(url).href) throw failure("redirect", "政府假日來源發生未允許的重新導向。");
    const advertisedLength = response.headers.get("content-length");
    if (advertisedLength && /^\d+$/.test(advertisedLength) && Number(advertisedLength) > maxBytes) {
      throw failure("size-limit", "政府假日來源檔案超過允許大小。");
    }
    if (!response.body?.getReader) throw failure("encoding-invalid", "政府假日來源沒有可讀取的檔案內容。");
    reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw failure("size-limit", "政府假日來源檔案超過允許大小。");
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/, ""); }
    catch (error) { throw failure("encoding-invalid", `政府假日來源不是有效的 ${encoding.toUpperCase()} 檔案。`, error); }
  } catch (error) {
    if (error instanceof TaiwanHolidaySourceError) throw error;
    if (controller.signal.aborted) throw failure("timeout", "讀取政府假日來源逾時，請稍後再試。", error);
    throw failure("network", "無法連線至政府假日來源，請稍後再試。", error);
  } finally {
    clearTimeout(timer);
    if (reader) {
      try { await reader.cancel(); } catch { /* Request may already be aborted. */ }
      reader.releaseLock();
    }
    controller.abort();
  }
}

function resourceForYear(metadata, year) {
  if (metadata?.success !== true || !Array.isArray(metadata.result?.distribution)) {
    throw failure("metadata-invalid", "政府假日來源資料集格式無效。");
  }
  const title = `${year - 1911}年中華民國政府行政機關辦公日曆表`;
  const resources = metadata.result.distribution.filter(resource => {
    if (!resource || typeof resource !== "object") return false;
    const description = String(resource.resourceDescription || "").trim();
    return (description === title || (description.startsWith(title) && /^[（(].*[）)]$/.test(description.slice(title.length))))
      && !/Google/i.test(description)
      && String(resource.resourceFormat || "").toUpperCase() === "CSV"
      && /^(?:UTF-?8(?:BOM)?|BIG-?5)$/i.test(String(resource.resourceCharacterEncoding || "").replace(/\s/g, ""));
  });
  if (!resources.length) throw failure("year-unavailable", `政府尚未提供 ${year} 年可讀取的官方辦公日曆表。`);
  // Prefer an explicitly revised resource, then the most recently checked official resource.
  resources.sort((a, b) => Number(b.resourceDescription !== title) - Number(a.resourceDescription !== title)
    || String(b.resourceQualityCheckTime || "").localeCompare(String(a.resourceQualityCheckTime || ""))
    || Number(/^BIG/i.test(a.resourceCharacterEncoding)) - Number(/^BIG/i.test(b.resourceCharacterEncoding)));
  return { sourceUrl: officialDownloadUrl(resources[0].resourceDownloadUrl),
    encoding: /^BIG/i.test(resources[0].resourceCharacterEncoding) ? "big5" : "utf-8" };
}

function csvRows(text) {
  const rows = [];
  let row = [], cell = "", quoted = false, closedQuote = false;
  const pushCell = () => { row.push(cell.trim()); cell = ""; closedQuote = false; };
  const pushRow = () => { pushCell(); if (row.some(value => value !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; }
        else { quoted = false; closedQuote = true; }
      } else cell += char;
      continue;
    }
    if (char === '"') {
      if (cell.trim() || closedQuote) throw failure("csv-invalid", "政府假日 CSV 引號格式無效。");
      quoted = true; cell = "";
    } else if (char === ",") pushCell();
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      pushRow();
    } else if (closedQuote && !/\s/.test(char)) throw failure("csv-invalid", "政府假日 CSV 引號後有無效內容。");
    else if (!closedQuote) cell += char;
  }
  if (quoted) throw failure("csv-invalid", "政府假日 CSV 引號未結束。");
  if (cell || row.length || closedQuote) pushRow();
  return rows;
}

function holidaysFromCsv(text, year) {
  const rows = csvRows(text);
  const expected = ["西元日期", "星期", "是否放假", "備註"];
  const header = rows.shift();
  if (!header || header.length !== 4 || !expected.every(name => header.includes(name))) {
    throw failure("csv-invalid", "政府假日 CSV 缺少必要欄位。");
  }
  const index = Object.fromEntries(expected.map(name => [name, header.indexOf(name)]));
  const dates = new Set();
  const holidays = [];
  for (const row of rows) {
    if (row.length !== 4) throw failure("csv-invalid", "政府假日 CSV 資料欄位數量不符。");
    const rawDate = row[index["西元日期"]];
    const match = /^(\d{4})(\d{2})(\d{2})$/.exec(rawDate);
    if (!match) throw failure("csv-invalid", "政府假日 CSV 日期格式無效。");
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    const day = new Date(`${date}T00:00:00Z`);
    if (Number(match[1]) !== year || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date
      || dates.has(date) || row[index["星期"]] !== "日一二三四五六"[day.getUTCDay()]
      || !["0", "2"].includes(row[index["是否放假"]])) {
      throw failure("csv-invalid", "政府假日 CSV 的年度、日期、星期或放假狀態不符。");
    }
    dates.add(date);
    const name = row[index["備註"]].replace(/\s+/g, " ").trim();
    if (name.length > 200) throw failure("csv-invalid", "政府假日 CSV 名稱超過允許長度。");
    // Empty notes include ordinary weekends; never infer a holiday from status 2 alone.
    // A positive national-name list also excludes elections and group-specific holidays.
    const names = name.split(/[\/／,，;；、]/).map(value => value.trim());
    if (row[index["是否放假"]] === "2" && name && names.every(value => NATIONAL_NAMES.has(value))) {
      holidays.push({ date, name, type: "holiday" });
    }
  }
  const expectedDays = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
  if (dates.size !== expectedDays) throw failure("csv-invalid", "政府假日 CSV 不是完整年度，請稍後重新取得。");
  if (!holidays.length) throw failure("csv-invalid", "政府假日 CSV 沒有可確認的全國假日。");
  return holidays.sort((a, b) => a.date.localeCompare(b.date));
}

async function loadTaiwanHolidays(year, { fetchImpl = fetch } = {}) {
  if (!Number.isInteger(year) || year < 1912 || year > 2200) throw failure("invalid-year", "請選擇有效的西元年度。");
  let metadata;
  const metadataText = await readOfficial(fetchImpl, METADATA_URL, METADATA_MAX_BYTES);
  try { metadata = JSON.parse(metadataText); }
  catch (error) { throw failure("metadata-invalid", "政府假日來源資料集無法解析。", error); }
  const { sourceUrl, encoding } = resourceForYear(metadata, year);
  const csv = await readOfficial(fetchImpl, sourceUrl, CSV_MAX_BYTES, encoding);
  return { sourceUrl, holidays: holidaysFromCsv(csv, year) };
}

module.exports = { loadTaiwanHolidays, TaiwanHolidaySourceError };
