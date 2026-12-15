import test from "node:test";
import assert from "node:assert/strict";
import { employeeExportCsv, parseEmployeeImportCsv } from "../js/employee-transfer-csv.js";

test("員工匯出可回傳姓名、地區、到職日及零時數，並保留員工識別碼", () => {
  const csv = employeeExportCsv([{
    email: "north@example.test",
    id: "employee-sample",
    name: '示範員工 "北部"',
    department: "測試,業務",
    workRegion: "north",
    startDate: "2024-02-29",
    annualLeaveHours: 24,
    compensatoryLeaveHours: 0
  }]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.deepEqual(parseEmployeeImportCsv(csv), [{
    line: 2,
    email: "north@example.test",
    userId: "employee-sample",
    fields: {
      name: '示範員工 "北部"',
      department: "測試,業務",
      workRegion: "北部",
      startDate: "2024-02-29",
      annualLeaveHours: "24",
      compensatoryLeaveHours: "0"
    }
  }]);
});

test("試算表輸出將可被誤判為公式的文字轉成文字，匯入時保留原值", () => {
  const csv = employeeExportCsv([{
    email: "example@example.test",
    id: "employee-sample",
    name: "=測試",
    department: "'=示範"
  }]);
  assert.match(csv, /"'=測試","''=示範"/);
  assert.equal(parseEmployeeImportCsv(csv)[0].fields.name, "=測試");
  assert.equal(parseEmployeeImportCsv(csv)[0].fields.department, "'=示範");
});

test("CSV 只傳實際填寫的欄位，並回報含換行內容後的實體列號", () => {
  const csv = '姓名,Email,地區,到職日期,特休餘額(小時),補休餘額(小時)\r\n'
    + '"測試\n員工",first@example.test,,未設定,0,\r\n'
    + '\r\n,second@example.test,中部,,,12.5\r\n';
  assert.deepEqual(parseEmployeeImportCsv(csv), [
    { line: 2, email: "first@example.test", fields: { name: "測試\n員工", startDate: "未設定", annualLeaveHours: "0" } },
    { line: 5, email: "second@example.test", fields: { workRegion: "中部", compensatoryLeaveHours: "12.5" } }
  ]);
});

test("CSV 拒絕密碼等未開放欄位、重複標題與格式錯誤", () => {
  assert.throws(() => parseEmployeeImportCsv("Email,密碼\r\nexample@example.test,sample"), /無法匯入的欄位/);
  assert.throws(() => parseEmployeeImportCsv("Email,email,姓名\r\nexample@example.test,,測試"), /重複/);
  assert.throws(() => parseEmployeeImportCsv("姓名\r\n測試"), /Email/);
  assert.throws(() => parseEmployeeImportCsv('Email,姓名\r\nexample@example.test,"尚未結束'), /第 2 列/);
  assert.throws(() => parseEmployeeImportCsv("Email,姓名\r\nexample@example.test"), /第 2 列的欄位數/);
  const tooMany = "Email,姓名\r\n" + "example@example.test,示範\r\n".repeat(201);
  assert.throws(() => parseEmployeeImportCsv(tooMany), /200 列/);
});
