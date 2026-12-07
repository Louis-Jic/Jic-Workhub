import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  overtimePrintDocumentHtml,
  overtimePrintFormHtml,
  overtimePrintStyles
} from "../js/overtime-print-template.js";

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
