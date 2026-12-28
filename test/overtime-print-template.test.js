import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  overtimePrintDocumentHtml,
  overtimePrintFormHtml,
  overtimePrintStyles
} from "../js/overtime-print-template.js";

// Keep the real leave template and date formatter without initializing Firebase.
const leaveTemplate = readFileSync(new URL("../js/leave-print-template.js", import.meta.url), "utf8")
  .replace(/^import \{ leaveTypeLabel \} from "\.\/app\.js";$/m, "const leaveTypeLabel = (type) => type;")
  .replace('"./request-print-date.js"', JSON.stringify(new URL("../js/request-print-date.js", import.meta.url).href));
const { leavePrintFormHtml, leavePrintDocumentHtml } = await import(
  `data:text/javascript,${encodeURIComponent(leaveTemplate)}`
);

const approvedRequest = {
  id: "overtime-1",
  userName: "王小明",
  department: "外銷",
  startTime: new Date("2026-10-17T01:00:00Z"),
  endTime: new Date("2026-10-17T09:30:00Z"),
  hours: 8.5,
  location: "公司",
  reason: "專案支援",
  convertToCompTime: true,
  approvedByName: "主管",
  status: "approved"
};

for (const { label, form, document } of [
  { label: "加班單", form: overtimePrintFormHtml, document: overtimePrintDocumentHtml },
  { label: "請假單", form: leavePrintFormHtml, document: leavePrintDocumentHtml }
]) {
  test(`${label}的管理端與員工端表頭以台灣時間顯示送出日期及星期`, () => {
    const request = {
      ...approvedRequest,
      createdAt: { toDate: () => new Date("2026-10-12T16:30:00Z") },
      startTime: new Date(2026, 9, 17, 9),
      endTime: new Date(2026, 9, 18, 18, 30)
    };

    for (const render of [form, document]) {
      const html = render(request);
      assert.match(html, /date-cell">115 年 10 月 13 日<\/td>\s*<td class="label">星期<\/td>\s*<td class="center">二<\/td>/);
      assert.match(html, />自<\/span><span>民國<\/span><span>115<\/span><span>年<\/span><span>10<\/span><span>月<\/span><span>17<\/span><span>日<\/span><span>09<\/span><span>時<\/span><span>00<\/span>/);
      assert.match(html, />至<\/span><span>民國<\/span><span>115<\/span><span>年<\/span><span>10<\/span><span>月<\/span><span>18<\/span><span>日<\/span><span>18<\/span><span>時<\/span><span>30<\/span>/);
    }
  });

  test(`${label}的申請時間缺少或無效時顯示未記錄`, () => {
    for (const createdAt of [undefined, null, "無效日期"]) {
      const html = form({ ...approvedRequest, createdAt });
      assert.match(html, /date-cell">未記錄<\/td>\s*<td class="label">星期<\/td>\s*<td class="center">—<\/td>/);
    }
  });
}

test("請假單在管理端和員工端都列印核准當下的姓名，並跳脫特殊字元", () => {
  const row = {
    ...approvedRequest,
    approvedBy: "reviewer",
    approvedByName: " 林<核准人> & 王 ",
    managerName: "直屬主管",
    proxyUserName: "職務代理人"
  };
  for (const render of [leavePrintFormHtml, leavePrintDocumentHtml]) {
    const html = render(row, { approver: { id: "reviewer", name: "改名後" } });
    assert.match(html, /核准簽章<\/td>\s*<td [^>]*class="sign">林&lt;核准人&gt; &amp; 王<\/td>/);
    assert.doesNotMatch(html, /<核准人>|改名後/);
  }
});

test("舊假單只用與實際核准帳號相符的姓名補簽章", () => {
  const row = {
    ...approvedRequest,
    approvedBy: "reviewer",
    approvedByName: " ",
    managerId: "manager",
    managerName: "直屬主管"
  };
  for (const render of [leavePrintFormHtml, leavePrintDocumentHtml]) {
    const approver = { id: "reviewer", name: "實際核准人" };
    assert.match(render(row, { approver }), /class="sign">實際核准人<\/td>/);
    const emailOnly = { ...row, approvedByName: "reviewer@example.test" };
    assert.match(render(emailOnly, { approver }), /class="sign">實際核准人<\/td>/);
    assert.match(render(emailOnly), /class="sign"><\/td>/);
    assert.match(render(row), /class="sign"><\/td>/);
    assert.match(render(row, { approver: { id: "manager", name: "直屬主管" } }), /class="sign"><\/td>/);
    assert.match(render({ ...row, approvedBy: "" }, { approver }), /class="sign"><\/td>/);
  }
});

test("待審、駁回及無效假單即使有審核者資料也不印核准簽章", () => {
  for (const status of ["pending", "rejected", "voided"]) {
    const row = { ...approvedRequest, status, approvedBy: "reviewer", approvedByName: "審核者" };
    for (const render of [leavePrintFormHtml, leavePrintDocumentHtml]) {
      const html = render(row, { approver: { id: "reviewer", name: "審核者" } });
      assert.match(html, /class="sign"><\/td>/);
      assert.doesNotMatch(html, /審核者/);
      if (status === "voided") assert.match(html, /本假單已無效/);
    }
  }
});

test("加班單共用 A4 半頁版型保留原核准欄位與時數", () => {
  const html = overtimePrintFormHtml(approvedRequest);

  assert.match(overtimePrintStyles, /@page \{ size: A4 portrait; margin: 9mm 12mm; \}/);
  assert.match(overtimePrintStyles, /min-height: 131mm/);
  assert.match(html, /<div class="title">加班申請單<\/div>/);
  assert.match(html, /計 8 小時 30 分/);
  assert.match(html, /☑ 時數補休/);
  assert.match(html, /核准簽章/);
  assert.match(html, /主管/);
  assert.doesNotMatch(html, /class="void-banner"/);
  assert.match(overtimePrintDocumentHtml(approvedRequest), /列印 \/ 另存 PDF/);
});

test("已無效的加班單清楚顯示並跳脫無效原因", () => {
  const html = overtimePrintFormHtml({
    ...approvedRequest,
    status: "voided",
    voidReason: "取消 <script>alert('x')</script> & 改期"
  });

  assert.match(html, /class="void-banner">已無效/);
  assert.match(html, /取消 &lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt; &amp; 改期/);
  assert.doesNotMatch(html, /<script>/);
});

test("加班列印單保留完整原始單號，無效與員工列印使用相同單號", () => {
  const request = { ...approvedRequest, id: "local-Overtime-Original-ID-20261207" };
  const documentId = '<div class="document-id">單號：local-Overtime-Original-ID-20261207</div>';

  assert.ok(overtimePrintFormHtml(request).includes(documentId));
  assert.ok(overtimePrintDocumentHtml(request).includes(documentId));
  assert.ok(overtimePrintFormHtml({ ...request, status: "voided" }).includes(documentId));
  assert.ok(overtimePrintFormHtml(request, { requestId: "other-id" }).includes(documentId));
});

test("加班單號支援後備值並跳脫 HTML，沒有編號時不產生假單號", () => {
  const withoutId = { ...approvedRequest, id: "" };
  const fallback = overtimePrintFormHtml(withoutId, { requestId: "fallback-id" });
  const escaped = overtimePrintFormHtml({ ...approvedRequest, id: '<img src=x> & "原單"' });

  assert.match(fallback, /單號：fallback-id<\/div>/);
  assert.match(overtimePrintFormHtml(withoutId), /單號：-<\/div>/);
  assert.match(escaped, /單號：&lt;img src=x&gt; &amp; &quot;原單&quot;<\/div>/);
  assert.doesNotMatch(escaped, /<img/);
});

test("員工與管理端共用範本，管理端列印頁限主管／管理員讀取單筆資料", () => {
  const employeeJs = readFileSync(new URL("../js/overtime.js", import.meta.url), "utf8");
  const adminHtml = readFileSync(new URL("../admin/overtime-print.html", import.meta.url), "utf8");
  const adminJs = readFileSync(new URL("../js/admin-overtime-print.js", import.meta.url), "utf8");

  assert.match(employeeJs, /import \{ overtimePrintDocumentHtml \} from "\.\/overtime-print-template\.js"/);
  assert.match(employeeJs, /row\.status === "voided" && row\.voidReason/);
  assert.match(employeeJs, /無效原因：\$\{escapeHtml\(row\.voidReason\)\}/);
  assert.match(adminHtml, /src="\.\.\/js\/admin-overtime-print\.js"/);
  assert.match(adminJs, /await requireAuth\(\{ roles: \["manager", "admin"\] \}\)/);
  assert.match(adminJs, /getDoc\(doc\(db, "overtimeRequests", requestId\)\)/);
  assert.match(adminJs, /overtimePrintFormHtml\(request\)/);
});
