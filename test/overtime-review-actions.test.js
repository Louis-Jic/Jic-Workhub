import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const adminSource = fs.readFileSync(new URL("../js/admin.js", import.meta.url), "utf8");
const printPage = fs.readFileSync(new URL("../admin/overtime-print.html", import.meta.url), "utf8");
const printSource = fs.readFileSync(new URL("../js/admin-overtime-print.js", import.meta.url), "utf8");
const functionExports = fs.readFileSync(new URL("../functions/src/index.js", import.meta.url), "utf8");

test("加班審核的已核准案件提供管理員無效與所有審核者列印操作", () => {
  assert.match(adminSource, /row\.status === "approved"[\s\S]*adminProfile\.role === "admin"[\s\S]*data-void-\$\{isLeave \? "leave" : "overtime"\}/);
  assert.match(adminSource, /href="overtime-print\.html\?id=\$\{encodeURIComponent\(row\.id\)\}"/);
  assert.match(adminSource, /requestSummaryCard\("已無效", statusCounts\.voided \|\| 0, "voided"\)/);
  assert.match(adminSource, /<option value="voided">已無效<\/option>/);
});

test("加班無效須填原因並呼叫管理員限定的後端函式", () => {
  assert.match(adminSource, /id="voidOvertimeReason"[^>]*required/);
  assert.match(adminSource, /if \(!isLeave && adminProfile\.role === "admin"\) bindVoidOvertimeActions\(requests\)/);
  assert.match(adminSource, /callSecureFunction\("voidApprovedOvertime", \{ requestId, reason \}\)/);
  assert.match(functionExports, /exports\.voidApprovedOvertime = callable\(adminHandlers\.voidApprovedOvertime\)/);
});

test("加班列印頁在確認審核權限與單筆載入後才顯示表單", () => {
  assert.match(printPage, /id="overtimePrintHost" hidden/);
  assert.match(printPage, /src="\.\.\/js\/admin-overtime-print\.js"/);
  assert.match(printSource, /requireAuth\(\{ roles: \["manager", "admin"\] \}\)/);
  assert.match(printSource, /getDoc\(doc\(db, "overtimeRequests", requestId\)\)/);
  assert.match(printSource, /printHost\.innerHTML = overtimePrintFormHtml\(request\)/);
});
