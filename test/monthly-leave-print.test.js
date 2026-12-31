import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// 保留正式的假單範本和日期邏輯，避免測試載入 Firebase 或開啟真實的瀏覽器視窗。
const source = (name) => readFileSync(new URL("../js/" + name, import.meta.url), "utf8");
const moduleUrl = (code) => "data:text/javascript," + encodeURIComponent(code);
const app = moduleUrl("export const leaveTypeLabel = type => type;");
const template = moduleUrl(source("leave-print-template.js")
  .replace('"./app.js"', JSON.stringify(app))
  .replace('"./request-print-date.js"', JSON.stringify(new URL("../js/request-print-date.js", import.meta.url).href)));
const monthly = source("monthly-leave-print.js").replace('"./leave-print-template.js"', JSON.stringify(template));
const { leavePrintFormHtml } = await import(template);
const { orderedLeaveEntries, monthlyApprovers, openMonthlyLeavePrint } = await import(
  moduleUrl("const window = { open: () => null };\n" + monthly)
);

const request = {
  id: "sample", userId: "employee", status: "approved", leaveType: "personal", hours: 8,
  startTime: new Date("2026-12-03T09:00:00+08:00"), endTime: new Date("2026-12-03T18:00:00+08:00")
};
const viewer = { id: "viewer", name: "本人核准" };

test("整批列印只取所選年月開始的已核准假單，全部月份回到當月，沒有可印資料時不開窗", () => {
  const script = source("admin.js");
  const functions = ["bindMonthlyLeavePrint", "requestMonthLabel", "timestampToDate", "dateKeyFromTimestamp"];
  const code = functions.map((name) => {
    const start = script.indexOf("function " + name + "(");
    return script.slice(start, script.indexOf("\n}", start) + 2);
  }).join("\n");
  const previews = [], notices = [];
  const month = { value: "all" };
  const button = { addEventListener(event, handler) { this[event] = handler; } };
  const bind = runInNewContext(code + "\nbindMonthlyLeavePrint", {
    adminProfile: viewer, todayKey: () => "2026-12-31",
    qs: (selector) => selector === "#printMonthlyLeave" ? button : month,
    openMonthlyLeavePrint: async (options) => previews.push(options),
    showToast: (text) => notices.push(text)
  });
  const next = { ...request, id: "next", startTime: new Date(2027, 0, 2, 9) };
  const cross = { ...request, id: "cross", startTime: new Date(2026, 11, 31, 9), endTime: next.startTime };
  bind([
    cross, next, { ...request, id: "last-year", startTime: new Date(2025, 11, 1, 9) },
    ...["pending", "rejected", "voided"].map((status) => ({ ...request, status }))
  ], {}, { standardHours: 7 });
  button.click();
  assert.deepEqual(previews[0].requests, [cross]);
  assert.equal(previews[0].standardHours, 7);
  month.value = "2027-01";
  button.click();
  assert.deepEqual(previews[1].requests, [next]);
  assert.equal(previews[1].monthLabel, "2027 年 1 月");
  month.value = "2027-02";
  button.click();
  assert.equal(previews.length, 2);
  assert.match(notices[0], /2027 年 2 月.*沒有已核准/);
});

test("整批預覽拒絕混入未核准或已無效的假單，預覽頁沒有狀態選單", async () => {
  assert.doesNotMatch(monthly, /<select\b/);
  for (const status of ["pending", "rejected", "voided", undefined]) {
    await assert.rejects(openMonthlyLeavePrint({
      requests: [request, { ...request, status }]
    }), /僅限已核准/);
  }
});

test("整月假單按數值排序，保留零號、停用及免打卡員工，未編號與舊資料排最後", () => {
  const users = {
    zero: { employeeNumber: 0 }, two: { employeeNumber: 2, isActive: false },
    ten: { employeeNumber: 10, attendanceRequired: false }, empty: { employeeNumber: null },
    invalid: { employeeNumber: -1 }
  };
  const rows = Object.freeze(["ten", "unknown", "empty", "two", "invalid", "zero"]
    .map((userId) => ({ ...request, id: userId, userId })));
  const entries = orderedLeaveEntries(rows, users);
  assert.deepEqual(entries.map((entry) => entry.employeeNumber), [0, 2, 10, null, null, null]);
  assert.deepEqual(entries.slice(0, 3).map(({ row }) => row.userId), ["zero", "two", "ten"]);
  assert.deepEqual(entries.slice(3).map(({ row }) => row.userId).sort(), ["empty", "invalid", "unknown"]);
});

test("序號重新使用時依員工分組，同人按請假起始時間及單號排序", () => {
  const users = { old: { employeeNumber: 3, isActive: false }, new: { employeeNumber: 3 } };
  const rows = [
    { ...request, userId: "old", id: "old-b" },
    { ...request, userId: "new", id: "new-a", startTime: new Date("2026-12-02T09:00:00+08:00") },
    { ...request, userId: "old", id: "old-a" },
    { ...request, userId: "old", id: "old-first", startTime: { toDate: () => new Date("2026-12-01T09:00:00+08:00") } }
  ];
  const ids = orderedLeaveEntries(rows, users).map(({ row }) => row.id);
  const first = ids.indexOf("old-first");
  assert.deepEqual(ids.slice(first, first + 3), ["old-first", "old-a", "old-b"]);
  assert.ok(ids.includes("new-a"));
});

test("舊假單依實際核准帳號補簽，同一人只讀取一次，優先使用核准當下姓名", async () => {
  const rows = [
    { ...request, approvedBy: "legacy", approvedByName: "原核准人" },
    { ...request, approvedBy: "legacy", approvedByName: "old@example.test" },
    { ...request, approvedBy: "legacy" },
    { ...request, approvedBy: viewer.id },
    { ...request, approvedBy: "known" },
    { ...request, approvedBy: "recorded", approvedByName: "已留名" }
  ];
  const reads = [];
  const approvers = await monthlyApprovers(rows, { known: { id: "known", name: "已載入" } }, viewer, async (id) => {
    reads.push(id);
    return { id, name: "補讀姓名" };
  });
  assert.deepEqual(reads, ["legacy"]);
  const names = rows.map((row) => {
    const html = leavePrintFormHtml(row, { approver: approvers.get(row.approvedBy) });
    return html.match(/class="sign">([^<]*)<\/td>/)[1];
  });
  assert.deepEqual(names, ["原核准人", "補讀姓名", "補讀姓名", "本人核准", "已載入", "已留名"]);
});

test("未核准、非法路徑、無權查閱或核准帳號不符時不代簽", async () => {
  const rows = [
    ...["pending", "rejected", "voided"].map((status) => ({ ...request, status, approvedBy: "reviewer" })),
    { ...request, approvedBy: "users/other" }, { ...request, approvedBy: "denied" },
    { ...request, approvedBy: "mismatch", managerName: "直屬主管" }
  ];
  const reads = [];
  const approvers = await monthlyApprovers(rows, {}, viewer, async (id) => {
    reads.push(id);
    if (id === "denied") throw new Error("permission-denied");
    return { id: "other", name: "無關人員" };
  });
  assert.deepEqual(reads.sort(), ["denied", "mismatch"]);
  for (const row of rows) {
    assert.match(leavePrintFormHtml(row, { approver: approvers.get(row.approvedBy) }), /class="sign"><\/td>/);
  }
});

test("列印視窗被封鎖時立即提示且不補讀核准人", async () => {
  let reads = 0;
  await assert.rejects(openMonthlyLeavePrint({
    monthLabel: "2026 年 12 月", requests: [{ ...request, approvedBy: "legacy" }],
    usersById: {}, viewer, loadApprover: async () => { reads++; }
  }), /封鎖|允許彈出/);
  assert.equal(reads, 0);
});

test("整批假單長事由移到備註並保留全文，序號零、狀態、代理人及簽章安全顯示", () => {
  const reason = "長事由".repeat(60) + "<script>&";
  const html = leavePrintFormHtml({
    ...request, id: "A<&", reason, proxyUserName: "<代理人>", approvedByName: "甲&乙"
  }, { batch: { employeeNumber: 0 } });
  assert.match(html, /序號 0/);
  assert.match(html, /已核准/);
  assert.match(html, /單號：A&lt;&amp;/);
  assert.match(html, /詳見備註/);
  assert.match(html, /class="sign">甲&amp;乙<\/td>/);
  assert.match(html, /class="note">職務代理人：&lt;代理人&gt;/);
  assert.ok(html.includes("事由：" + "長事由".repeat(60) + "&lt;script&gt;&amp;"));
  assert.doesNotMatch(html, /<script>|<測試>|<代理人>/);
});

test("單張假單原位保留長事由與無效橫幅，未編號提示限整批列印", () => {
  const row = { ...request, reason: "需保留在原欄位的長事由", status: "voided", voidReason: "<已取消>" };
  const single = leavePrintFormHtml(row);
  assert.match(single, /class="void-banner">已無效/);
  assert.match(single, /class="center">需保留在原欄位的長事由<\/td>/);
  assert.doesNotMatch(single, /batch-meta|未編號|詳見備註|<已取消>/);
  const batch = leavePrintFormHtml(request, { batch: { employeeNumber: null } });
  assert.match(batch, /未編號/);
  assert.match(single, /本假單已無效：&lt;已取消&gt;/);
});
