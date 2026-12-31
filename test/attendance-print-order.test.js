import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const admin = fs.readFileSync(new URL("../js/admin.js", import.meta.url), "utf8");
const [printView] = admin.match(/^function openCompanyAttendancePrintView\([\s\S]*?^\}/m);

function printCompany(users, correctDailyHours) {
  const result = { opened: 0, warnings: [], pages: [] };
  const print = vm.runInNewContext(`(${printView})`, {
    buildAttendanceSummaryRows: () => [],
    companyAttendancePrintHtml(sheets, settings, period, correction) {
      result.ids = Array.from(sheets, ({ user }) => user.id);
      result.correction = correction;
      return "<html></html>";
    },
    showToast: (message, level) => result.warnings.push({ message, level }),
    window: {
      open() {
        result.opened++;
        return {
          document: { open() {}, write: html => result.pages.push(html), close() {} },
          focus() {}
        };
      }
    }
  });
  print(users, [], [], {}, { year: 2026, month: 12 }, correctDailyHours);
  return result;
}

test("全公司列印依員工序號數值排序，未編號者排最後並依部門、姓名排序", () => {
  const users = [
    { id: "b", department: "B", name: "Amy", employeeNumber: null },
    { id: "ten", department: "C", employeeNumber: 10 },
    { id: "az", department: "A", name: "Zoe" },
    { id: "two", department: "D", employeeNumber: 2 },
    { id: "aa", department: "A", name: "Amy", employeeNumber: null },
    { id: "zero", department: "E", employeeNumber: 0 }
  ];
  const original = structuredClone(users);
  const result = printCompany(users);
  assert.deepEqual(users, original);
  assert.deepEqual(result.ids, ["zero", "two", "ten", "aa", "az", "b"]);
});

const excluded = [
  { id: "exempt", employeeNumber: 0, attendanceRequired: false },
  { id: "inactive", employeeNumber: 1, isActive: false }
];

test("全公司列印排除免打卡及停用員工", () => {
  const result = printCompany([...excluded, { id: "active", isActive: true, attendanceRequired: true }]);
  assert.deepEqual(result.ids, ["active"]);
});

test("全部員工都不需列印時顯示警告且不開啟視窗", () => {
  const result = printCompany(excluded);
  assert.equal(result.opened, 0);
  assert.deepEqual(result.warnings, [{ message: "沒有可列印的啟用員工。", level: "warning" }]);
});

test("全公司列印將每日工時修正選項傳給列印範本，預設關閉", () => {
  for (const option of [undefined, false, true]) {
    const result = printCompany([{ id: "active" }], option);
    assert.equal(result.correction, option ?? false);
    assert.deepEqual(result.pages, ["<html></html>"]);
  }
});
