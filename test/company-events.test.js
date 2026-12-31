import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const adminSource = fs.readFileSync(new URL("../js/admin.js", import.meta.url), "utf8");
const calendarSource = fs.readFileSync(new URL("../js/calendar.js", import.meta.url), "utf8");
const calendarHtml = fs.readFileSync(new URL("../calendar.html", import.meta.url), "utf8");
const settingsHtml = fs.readFileSync(new URL("../admin/settings.html", import.meta.url), "utf8");
const styles = fs.readFileSync(new URL("../css/style.css", import.meta.url), "utf8");
const functionsSource = fs.readFileSync(new URL("../functions/src/index.js", import.meta.url), "utf8");

test("系統設定提供管理員公司活動新增、編輯與刪除功能", () => {
  assert.match(adminSource, /id="companyEventForm"/);
  assert.match(adminSource, /callSecureFunction\("saveCompanyEvent"/);
  assert.match(adminSource, /callSecureFunction\("deleteCompanyEvent"/);
  assert.match(adminSource, /公司活動與公告/);
});

test("公司活動清單可依年度與條件篩選並分頁", () => {
  assert.match(adminSource, /id="companyEventFilterYear"/);
  assert.match(adminSource, /id="companyEventFilterMonth"/);
  assert.match(adminSource, /id="companyEventFilterCategory"/);
  assert.match(adminSource, /id="companyEventFilterStatus"/);
  assert.match(adminSource, /id="companyEventFilterSearch"/);
  assert.match(adminSource, /const pageSize = 10/);
  assert.match(functionsSource, /event\.startDate <= yearEnd && event\.endDate >= yearStart/);
});

test("系統設定以年度分開管理休假日、補班日與提早下班日", () => {
  assert.match(adminSource, /id="annualCalendarYear"/);
  assert.match(adminSource, /id="annualDayType"/);
  assert.match(adminSource, /value="makeup_workday"/);
  assert.match(adminSource, /id="annualClosureTime"/);
  assert.match(adminSource, /callSecureFunction\("getAnnualCalendar"/);
  assert.match(adminSource, /callSecureFunction\("saveAnnualCalendar"/);
  assert.doesNotMatch(adminSource, /id="holidayDates"/);
  assert.doesNotMatch(adminSource, /id="specialClosureDates"/);
  assert.match(functionsSource, /exports\.getAnnualCalendar/);
  assert.match(functionsSource, /exports\.saveAnnualCalendar/);
});

test("公司活動類型在系統設定渲染前完成初始化", () => {
  const labelsIndex = adminSource.indexOf("const COMPANY_EVENT_LABELS");
  const settingsDispatchIndex = adminSource.indexOf('if (mode === "settings") await renderSettings()');
  assert.ok(labelsIndex >= 0);
  assert.ok(settingsDispatchIndex >= 0);
  assert.ok(labelsIndex < settingsDispatchIndex);
});

test("團隊行事曆回傳並顯示公司活動", () => {
  assert.match(functionsSource, /db\.collection\("companyEvents"\)\.get\(\)/);
  assert.match(functionsSource, /companyEvents,/);
  assert.match(calendarSource, /allCompanyEvents/);
  assert.match(calendarSource, /data-company-event-index/);
  assert.match(calendarSource, /openCompanyEventDetail/);
});

test("行事曆頁首保留五個常駐圖例與按需顯示的颱風假", () => {
  const heading = calendarSource.slice(calendarSource.indexOf('class="calendar-month-heading'), calendarSource.indexOf('class="calendar-month-controls'));
  assert.deepEqual(Array.from(heading.matchAll(/<span[^>]*>([^<]+)<\/span>/g), (match) => match[1]),
    ["已核准請假", "公司活動", "公司盤點", "教育訓練", "會議"]);
  assert.match(heading, /id="calendarTyphoonLegend" hidden/);
});

test("公司活動與請假使用不同顏色", () => {
  assert.match(calendarSource, /calendar-company-event-inventory/);
  assert.match(calendarSource, /calendar-company-event-training/);
  assert.match(calendarSource, /calendar-company-event-meeting/);
  assert.match(calendarSource, /calendar-company-event-holiday/);
  assert.match(styles, /\.calendar-legend-company[\s\S]*?background:\s*#fef3c7/);
  assert.match(styles, /\.calendar-legend-inventory[\s\S]*?background:\s*#f3e8ff/);
  assert.match(styles, /\.calendar-legend-training[\s\S]*?background:\s*#dcfce7/);
  assert.match(styles, /\.calendar-legend-meeting[\s\S]*?background:\s*#cffafe/);
  assert.match(styles, /\.calendar-event\.calendar-company-event-holiday,\s*\.calendar-list-event\.calendar-company-event-holiday\s*\{[^}]*background:\s*#ffe4e6/);
  assert.match(calendarSource, /holiday_notice: "假日公告"/);
});

test("行事曆活動卡片只顯示活動名稱，類型由色系區分", () => {
  assert.match(calendarSource, /calendar-event-person"><strong>\$\{title\}<\/strong><\/span>/);
  assert.match(calendarSource, /calendar-list-event-person[\s\S]*?<strong>\$\{escapeHtml\(item\.title\)\}<\/strong>/);
  assert.doesNotMatch(calendarSource, /<strong>\$\{category\}<\/strong>/);
});

test("行事曆以不同色系標示休假日與補班日", () => {
  assert.match(functionsSource, /workCalendar:/);
  assert.match(functionsSource, /days: calendarDays/);
  assert.match(calendarSource, /calendar-day-status-rest/);
  assert.match(calendarSource, /calendar-day-status-makeup/);
  assert.match(calendarSource, /date\.getDay\(\) === 0 \|\| date\.getDay\(\) === 6/);
  assert.match(calendarSource, /configured\?\.name \|\| \(isWeekend \? "週末" : "休假日"\)/);
  assert.match(calendarSource, /isWeekendRest: isWeekend && !isConfiguredRestDay/);
  assert.match(calendarSource, /if \(isWeekendRest\) return ""/);
  assert.match(calendarSource, /calendar-list-work-status-rest/);
  assert.match(calendarSource, /calendar-list-work-status-makeup/);
  assert.match(styles, /\.calendar-cell\.is-rest-day[\s\S]*?background:\s*#fff1f2/);
  assert.match(styles, /\.calendar-cell\.is-makeup-work-day[\s\S]*?background:\s*#f0fdf4/);
  assert.match(styles, /\.calendar-cell\.is-weekend-rest[\s\S]*?background:\s*#f8fafc/);
});

test("管理員可輸入休假原因並在員工行事曆顯示", () => {
  assert.match(adminSource, /名稱／不用上班原因/);
  assert.match(adminSource, /data-annual-day-edit/);
  assert.match(adminSource, /await persistCalendar\(`\$\{item\.date\} 已更新並儲存`\)/);
  assert.doesNotMatch(adminSource, /此文字會顯示在員工休假行事曆/);
  assert.match(calendarSource, /calendar-day-status-rest[\s\S]*?>\$\{escapeHtml\(reason\)\}<\/span>/);
  assert.doesNotMatch(calendarSource, /title="\$\{escapeHtml\(reason\)\}・不用上班"/);
  assert.match(settingsHtml, /admin\.js\?v=20261215-2/);
});

test("行事曆使用同一個新版資源版本避免瀏覽器沿用舊配色", () => {
  const styleVersion = calendarHtml.match(/style\.css\?v=([^"']+)/)?.[1];
  const scriptVersion = calendarHtml.match(/calendar\.js\?v=([^"']+)/)?.[1];
  assert.ok(styleVersion);
  assert.equal(scriptVersion, styleVersion);
  assert.equal(styleVersion, "20261231-1");
});
