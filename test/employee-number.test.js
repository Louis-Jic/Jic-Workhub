import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../js/admin.js", import.meta.url), "utf8");
const helpers = source.slice(source.indexOf("function parseEmployeeNumber("), source.indexOf("function bindEmployeeTransfer("))
  + source.slice(source.indexOf("function bindCreateEmployeeForm("), source.indexOf("function openAttendancePrintView("));

// 隔離頁面初始化，透過員工卡片實際綁定的事件檢查送出的資料。
function editor(initial = "", respond = (data) => ({ employeeNumber: data.employeeNumber })) {
  const writes = [];
  const messages = [];
  const fields = {
    employeeNumber: { value: initial, defaultValue: initial },
    startDate: { value: "", defaultValue: "" },
    workRegion: { value: "central" },
    name: { value: "測試員工" },
    isActive: { type: "checkbox", checked: true },
    annualLeaveHours: { type: "number", value: "8" },
    defaultShiftId: { value: "__attendance_exempt__", fallbackShiftId: "day" }
  };
  for (const [field, input] of Object.entries(fields)) {
    input.dataset = { field, fallbackShiftId: input.fallbackShiftId };
    input.reportValidity = () => true;
  }
  const status = {};
  const card = {
    dataset: { id: "sample", workRegion: "central" },
    querySelector: (selector) => selector === "[data-account-status]" ? status : fields[selector.split('"')[1]],
    querySelectorAll: () => Object.values(fields)
  };
  const button = { closest: () => card, addEventListener: (event, handler) => { button[event] = handler; } };
  const form = { addEventListener: (event, handler) => { form[event] = handler; }, reset() {} };
  const { bindEmployeeSave, bindCreateEmployeeForm, parseEmployeeNumber } = vm.runInNewContext(
    helpers + "\n({ bindEmployeeSave, bindCreateEmployeeForm, parseEmployeeNumber })",
    {
      normalizeWorkRegion: (value) => value,
      renderEmployees: async () => {},
      qs: (selector) => selector === "#createEmployeeForm" ? form
        : selector === "#createEmployeeNumber" ? fields.employeeNumber : { value: "sample" },
      showToast: (message, level) => messages.push({ message, level }),
      callSecureFunction: async (action, data) => {
        writes.push({ action, ...data });
        return respond(data);
      }
    }
  );
  bindEmployeeSave(button, () => {});
  bindCreateEmployeeForm();
  return { fields, status, writes, messages, save: button.click, create: () => form.submit({ preventDefault() {} }), parseEmployeeNumber };
}

test("序號區分未編號和零，拒絕負數、小數、指數及超出安全範圍的整數", () => {
  const { parseEmployeeNumber } = editor();
  assert.equal(parseEmployeeNumber(""), null);
  assert.equal(parseEmployeeNumber("00"), 0);
  assert.equal(parseEmployeeNumber("010"), 10);
  for (const value of ["-1", "1.5", "1e3", "9007199254740992"]) {
    assert.throws(() => parseEmployeeNumber(value), /序號/);
  }
});

test("只調整或清空序號時不送出權限、班別或假額，重複儲存不覆寫", async () => {
  const { fields, writes, save } = editor();
  fields.employeeNumber.value = "00";
  await save();
  assert.equal(fields.employeeNumber.value, "0");
  await save();
  fields.employeeNumber.value = "";
  await save();
  assert.deepEqual(writes, [
    { action: "updateEmployee", userId: "sample", employeeNumber: 0 },
    { action: "updateEmployee", userId: "sample", employeeNumber: null }
  ]);
});

test("同時調整序號及其他欄位時保留免打卡設定，後續修改不重送序號", async () => {
  const { fields, status, writes, save } = editor("0");
  fields.employeeNumber.value = "10";
  fields.isActive.checked = false;
  await save();
  assert.equal(status.textContent, "停用");
  assert.deepEqual(writes[0], {
    action: "updateEmployee", userId: "sample", employeeNumber: 10, isActive: false,
    name: "測試員工", annualLeaveHours: 8, attendanceRequired: false, defaultShiftId: "day"
  });
  fields.name.value = "測試";
  await save();
  assert.equal(Object.hasOwn(writes[1], "employeeNumber"), false);
});

test("未收到序號回覆時保留原值並提示，允許再次儲存", async () => {
  const { fields, writes, messages, save } = editor("7", () => ({ success: true }));
  fields.employeeNumber.value = "0";
  await save();
  assert.equal(messages[0].level, "danger");
  assert.equal(fields.employeeNumber.defaultValue, "7");
  await save();
  assert.equal(writes[1].employeeNumber, 0);
});

test("建立員工支援零號，空白時不傳序號", async () => {
  const zero = editor("0");
  await zero.create();
  assert.equal(zero.writes[0].action, "createEmployeeAccount");
  assert.equal(zero.writes[0].employeeNumber, 0);
  const blank = editor();
  await blank.create();
  assert.equal(Object.hasOwn(blank.writes[0], "employeeNumber"), false);
});
