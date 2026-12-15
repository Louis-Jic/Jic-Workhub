import { normalizeStartDate } from "./employment.js";
import { workRegionLabel } from "./work-regions.js";

export const EMPLOYEE_IMPORT_FIELDS = Object.freeze({
  name: "姓名",
  department: "部門",
  workRegion: "地區",
  startDate: "到職日期",
  annualLeaveHours: "特休餘額（小時）",
  compensatoryLeaveHours: "補休餘額（小時）"
});

const COLUMNS = Object.freeze({ email: "Email", userId: "員工識別碼", ...EMPLOYEE_IMPORT_FIELDS });
const MAX_IMPORT_ROWS = 200;
const FORMULA_PREFIX = /^\s*[=+\-@＝＋－＠]|\p{Cf}|\r|\n|\t/u;

export function spreadsheetSafeText(value) {
  const text = String(value ?? "");
  return FORMULA_PREFIX.test(text) ? "'" + text : text;
}

function csvCell(value) {
  const text = String(value ?? "");
  const safeText = text.startsWith("'") ? "'" + text : spreadsheetSafeText(text);
  return '"' + safeText.replaceAll('"', '""') + '"';
}

function importedCell(text) {
  if (!text.startsWith("'")) return text;
  const rest = text.slice(1);
  return rest.startsWith("'") || FORMULA_PREFIX.test(rest) ? rest : text;
}

export function employeeExportCsv(users) {
  const rows = users.map((user) => [
    user.email,
    user.id,
    user.name,
    user.department,
    workRegionLabel(user.workRegion),
    normalizeStartDate(user.startDate) || "未設定",
    user.annualLeaveHours ?? "",
    user.compensatoryLeaveHours ?? ""
  ]);
  return "\uFEFF" + [Object.values(COLUMNS), ...rows]
    .map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function readRecords(text) {
  const cellPattern = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y;
  const records = [];
  let cells = [];
  let line = 1;
  let recordLine = line;
  let delimiter;

  do {
    const match = cellPattern.exec(text);
    if (!match) throw new Error("第 " + recordLine + " 列的 CSV 引號格式不正確。");
    delimiter = match[3];
    cells.push(match[1]?.replaceAll('""', '"') ?? match[2]);
    line += (match[0].match(/\r\n|\r|\n/g) || []).length;
    if (delimiter !== ",") {
      if (cells.some((cell) => cell.trim())) records.push({ line: recordLine, cells });
      cells = [];
      recordLine = line;
    }
  } while (cellPattern.lastIndex < text.length || delimiter === ",");

  return records;
}

function normalizeHeader(label) {
  return label.normalize("NFKC").trim().toLowerCase();
}

export function parseEmployeeImportCsv(source) {
  const text = source.replace(/^\uFEFF/, "");
  if (text.includes("\0")) throw new Error("無法讀取 CSV，請另存為 CSV UTF-8 後再試。");
  const [header, ...records] = readRecords(text);
  if (!header || !records.length) throw new Error("CSV 沒有可匯入的員工資料。");
  if (records.length > MAX_IMPORT_ROWS) throw new Error("每次最多匯入 200 列，請將檔案分開後再試。");

  const fieldForHeader = new Map(Object.entries(COLUMNS).map(([field, label]) => [normalizeHeader(label), field]));
  const columns = header.cells.map((label) => {
    const field = fieldForHeader.get(normalizeHeader(label));
    if (!field) throw new Error("CSV 包含無法匯入的欄位「" + label.trim() + "」。");
    return field;
  });
  if (new Set(columns).size !== columns.length) throw new Error("CSV 有重複的欄位名稱。");
  if (!columns.includes("email")) throw new Error("CSV 需要 Email 欄位才能比對員工。");
  if (!columns.some((field) => Object.hasOwn(EMPLOYEE_IMPORT_FIELDS, field))) {
    throw new Error("CSV 至少需要一個可更新的欄位。");
  }

  return records.map(({ line, cells }) => {
    if (cells.length !== columns.length) throw new Error("第 " + line + " 列的欄位數與標題列不同。");
    const values = cells.map((cell) => importedCell(cell).trim());
    const { email, userId, ...fields } = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
    return {
      line,
      email,
      ...(userId && { userId }),
      fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""))
    };
  });
}
