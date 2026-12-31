import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  query,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  db,
  requireAuth,
  bindLogout,
  mountPageShell,
  qs,
  badge,
  fmtDateTime,
  fmtTime,
  getWorkSettings,
  hoursBetween,
  showToast,
  timeToDate,
  todayKey,
  roleLabels,
  leaveTypeLabel,
  refreshAdminPendingBadges,
  bootstrap
} from "./app.js";
import { callSecureFunction } from "./app.js";
import { renderSecurityAdmin } from "./security-admin.js?v=20261215-3";
import { correctionDisplayTime } from "./attendance-correction.js";
import { findSpecialClosure, findTyphoonDay } from "./work-schedule.js";
import { calculateDailyOvertimeHours } from "./overtime-hours.js";
import { analyzeAttendanceSequence } from "./attendance-sequence.js";
import { requestManualAttendanceCorrection, validManualAttendanceInput } from "./manual-attendance-dialog.js";
import { createTaiwanHolidayImportDialog } from "./taiwan-holiday-import-dialog.js";
import { createTyphoonLeaveRefundDialog } from "./typhoon-leave-refund-dialog.js";
import { createEmployeeImportDialog } from "./employee-import-dialog.js";
import { employeeExportCsv, spreadsheetSafeText } from "./employee-transfer-csv.js";
import { WORK_REGION_LABELS, normalizeWorkRegion, workRegionLabel } from "./work-regions.js";
import { isBeforeStartDate, normalizeStartDate } from "./employment.js";
import { openMonthlyRequestPrint } from "./monthly-request-print.js";

const mode = document.body.dataset.adminMode;
const titleMap = {
  home: ["管理首頁", "管理員與主管審核工作台"],
  employees: ["員工管理", "維護員工角色、部門、地區與假別餘額"],
  attendance: ["出勤報表", "查詢每日工時與異常狀態"],
  leave: ["請假審核", "核准或駁回員工請假申請"],
  overtime: ["加班審核", "核准或駁回加班申請"],
  settings: ["系統設定", "設定上下班、午休與遲到寬限"]
};
const COMPANY_EVENT_LABELS = Object.freeze({
  company_activity: "公司活動",
  inventory: "公司盤點",
  training: "教育訓練",
  meeting: "會議",
  holiday_notice: "假日公告",
  other: "其他"
});
const [title, subtitle] = titleMap[mode] || titleMap.home;
mountPageShell(title, subtitle);
const adminProfile = await requireAuth({ roles: ["manager", "admin"] });
bindLogout();

const content = qs("#pageContent");
const ATTENDANCE_VIEW_STATE_KEY = "jic-workhub:admin-attendance-view";
let attendanceScrollPersistenceBound = false;
let attendanceRefreshPromise = null;

function readAttendanceViewState() {
  try {
    return JSON.parse(sessionStorage.getItem(ATTENDANCE_VIEW_STATE_KEY) || "null") || {};
  } catch {
    return {};
  }
}

function persistAttendanceViewState() {
  if (mode !== "attendance") return;
  const previous = readAttendanceViewState();
  const valueOf = (selector, fallback = "") => qs(selector)?.value ?? fallback;
  const openOf = (selector, fallback = false) => qs(selector)?.open ?? fallback;
  const next = {
    ...previous,
    year: valueOf("#attendanceYearFilter", previous.year),
    month: valueOf("#attendanceMonthFilter", previous.month),
    department: valueOf("#attendanceDepartmentFilter", previous.department),
    userId: valueOf("#attendanceUserFilter", previous.userId),
    todayMissingOpen: openOf("#attendanceTodayMissingDetails", previous.todayMissingOpen),
    rawDetailOpen: openOf("#attendanceRawDetails", previous.rawDetailOpen),
    scrollY: Math.max(0, Math.round(window.scrollY || previous.scrollY || 0))
  };
  try {
    sessionStorage.setItem(ATTENDANCE_VIEW_STATE_KEY, JSON.stringify(next));
  } catch {
    // Session storage may be unavailable in privacy-restricted browsers.
  }
}

function selectStoredOption(select, value) {
  if (!select || value === undefined || value === null || value === "") return false;
  const normalized = String(value);
  if (![...select.options].some((option) => option.value === normalized)) return false;
  select.value = normalized;
  return true;
}

function restoreAttendanceViewState(users, renderCurrentSelection) {
  const state = readAttendanceViewState();
  selectStoredOption(qs("#attendanceYearFilter"), state.year);
  selectStoredOption(qs("#attendanceMonthFilter"), state.month);
  if (selectStoredOption(qs("#attendanceDepartmentFilter"), state.department)) {
    renderAttendanceUserOptions(String(state.department), users);
    selectStoredOption(qs("#attendanceUserFilter"), state.userId);
  }
  renderCurrentSelection();

  const todayMissing = qs("#attendanceTodayMissingDetails");
  if (todayMissing) todayMissing.open = Boolean(state.todayMissingOpen);
  const rawDetail = qs("#attendanceRawDetails");
  if (rawDetail) rawDetail.open = Boolean(state.rawDetailOpen);

  restoreAttendanceScrollPosition();
}

function restoreAttendanceScrollPosition() {
  const state = readAttendanceViewState();
  requestAnimationFrame(() => {
    window.scrollTo({ top: Number(state.scrollY) || 0, behavior: "auto" });
    persistAttendanceViewState();
  });
}

function bindAttendanceViewPersistence() {
  ["#attendanceTodayMissingDetails", "#attendanceRawDetails"].forEach((selector) => {
    qs(selector)?.addEventListener("toggle", persistAttendanceViewState);
  });
  if (attendanceScrollPersistenceBound) return;
  attendanceScrollPersistenceBound = true;
  window.addEventListener("scroll", persistAttendanceViewState, { passive: true });
}

async function refreshAttendancePage() {
  if (attendanceRefreshPromise) return attendanceRefreshPromise;
  persistAttendanceViewState();
  attendanceRefreshPromise = (async () => {
    await renderAttendanceReport();
    try {
      await renderSecurityAdmin("attendance", adminProfile, content);
      restoreAttendanceScrollPosition();
    } catch (error) {
      console.error("Security admin module failed to refresh", error);
    }
  })();
  try {
    await attendanceRefreshPromise;
  } finally {
    attendanceRefreshPromise = null;
  }
}

if (mode === "attendance") {
  document.addEventListener("attendance-data-updated", () => {
    refreshAttendancePage().catch((error) => {
      console.error("Attendance page failed to refresh", error);
      showToast(`出勤資料已更新，但重新載入失敗：${error.message}`, "warning");
    });
  });
}

let managedUsersPromise;

function managedUsersSnapshot() {
  if (!managedUsersPromise) {
    managedUsersPromise = getDocs(query(
      collection(db, "users"),
      where("managerId", "==", adminProfile.id)
    ));
  }
  return managedUsersPromise;
}

async function getReviewerDocs(collectionName, ...adminConstraints) {
  if (adminProfile.role === "admin") {
    const source = adminConstraints.length
      ? query(collection(db, collectionName), ...adminConstraints)
      : collection(db, collectionName);
    return getDocs(source);
  }
  if (collectionName === "users") return managedUsersSnapshot();
  if (["leaveRequests", "overtimeRequests"].includes(collectionName)) {
    return getDocs(query(collection(db, collectionName), where("managerId", "==", adminProfile.id)));
  }
  if (["attendance", "attendanceDaily"].includes(collectionName)) {
    const managedUsers = await managedUsersSnapshot();
    const snapshots = await Promise.all(managedUsers.docs.map((user) => (
      getDocs(query(collection(db, collectionName), where("userId", "==", user.id)))
    )));
    const docs = snapshots.flatMap((snapshot) => snapshot.docs);
    return { docs, size: docs.length };
  }
  return getDocs(query(collection(db, collectionName), where("department", "==", adminProfile.department || "")));
}

try {
  if (mode === "home") await renderHome();
  if (mode === "employees") await renderEmployees();
  if (mode === "attendance") await renderAttendanceReport();
  if (mode === "leave") await renderRequests("leaveRequests");
  if (mode === "overtime") await renderRequests("overtimeRequests");
  if (mode === "settings") await renderSettings();
} catch (error) {
  console.error("Admin page failed to load", error);
  content.innerHTML = `
    <div class="alert alert-danger" role="alert">
      <h2 class="h5">管理資料載入失敗</h2>
      <p class="mb-2">${escapeHtml(error?.message || "無法連線 Firebase，請稍後再試。")}</p>
      <button class="btn btn-outline-danger btn-sm" type="button" data-reload-page>重新載入</button>
    </div>`;
  content.querySelector("[data-reload-page]")?.addEventListener("click", () => location.reload());
}

try {
  await renderSecurityAdmin(mode, adminProfile, content);
  if (mode === "attendance") restoreAttendanceScrollPosition();
} catch (error) {
  console.error("Security admin module failed to load", error);
}

async function renderHome() {
  const [users, leavePending, overtimePending, attendance] = await Promise.all([
    getReviewerDocs("users"),
    getReviewerDocs("leaveRequests", where("status", "==", "pending")),
    getReviewerDocs("overtimeRequests", where("status", "==", "pending")),
    getReviewerDocs("attendanceDaily")
  ]);
  const userRows = users.docs.map((item) => ({ id: item.id, ...item.data() }));
  const usersById = Object.fromEntries(userRows.map((user) => [user.id, user]));
  const attendanceCount = attendance.docs.filter((doc) => {
    const record = doc.data();
    return !isBeforeStartDate(record.date, usersById[record.userId]?.startDate);
  }).length;
  const visibleLeavePending = leavePending.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .filter((item) => item.status === "pending")
    .filter((item) => requestVisibleToReviewer(item, usersById));
  const visibleOvertimePending = overtimePending.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .filter((item) => item.status === "pending")
    .filter((item) => requestVisibleToReviewer(item, usersById));
  content.innerHTML = `
    <div class="row g-3 mb-4">
      <div class="col-md-3"><div class="panel p-3"><div class="muted">員工數</div><div class="stat-value">${userRows.length}</div></div></div>
      <div class="col-md-3"><div class="panel p-3"><div class="muted">請假待審</div><div class="stat-value">${visibleLeavePending.length}</div></div></div>
      <div class="col-md-3"><div class="panel p-3"><div class="muted">加班待審</div><div class="stat-value">${visibleOvertimePending.length}</div></div></div>
      <div class="col-md-3"><div class="panel p-3"><div class="muted">出勤彙總</div><div class="stat-value">${attendanceCount}</div></div></div>
    </div>
    <div class="panel p-3 mb-4">
      <h2 class="h5 mb-3">快速操作</h2>
      <div class="d-flex gap-2 flex-wrap">
        <a class="btn btn-primary" href="leave.html">請假審核</a>
        <a class="btn btn-outline-primary" href="overtime.html">加班審核</a>
        <a class="btn btn-outline-secondary" href="attendance.html">出勤報表</a>
        ${adminProfile.role === "admin" ? `<a class="btn btn-outline-secondary" href="settings.html">系統設定</a>` : ""}
      </div>
    </div>
    <div class="panel p-3" id="adminLateStatistics">
      <div class="d-flex justify-content-between align-items-start gap-3 flex-wrap mb-3">
        <div>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <h2 class="h5 mb-0">遲到統計</h2>
            <span class="badge text-bg-warning">最多顯示 30 人</span>
          </div>
          <div class="muted small mt-1" id="lateStatisticsScope">${adminProfile.role === "admin" ? "全公司員工" : "管理範圍內員工"}</div>
        </div>
        <div class="d-flex align-items-center gap-2 flex-wrap">
          <button class="btn btn-outline-secondary btn-sm" id="latePrevMonthBtn" type="button">上個月</button>
          <button class="btn btn-outline-primary btn-sm" id="lateCurrentMonthBtn" type="button">這個月</button>
          <button class="btn btn-outline-secondary btn-sm" id="lateNextMonthBtn" type="button">下個月</button>
        </div>
      </div>
      <div class="d-flex justify-content-between align-items-center gap-2 flex-wrap mb-3">
        <h3 class="h6 mb-0" id="lateStatisticsMonthTitle"></h3>
        <span class="muted small" id="lateStatisticsCount"></span>
      </div>
      <div class="row g-3">
        <div class="col-xl-6">
          <h3 class="h6 mb-2">今日</h3>
          <div id="adminTodayLateRanking"><div class="muted border rounded p-3">載入中…</div></div>
        </div>
        <div class="col-xl-6">
          <h3 class="h6 mb-2">所選月份</h3>
          <div id="adminMonthLateRanking"><div class="muted border rounded p-3">載入中…</div></div>
        </div>
      </div>
    </div>`;

  await setupAdminLateStatistics(userRows);
}

async function setupAdminLateStatistics(userRows) {
  let visibleMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const visibleUsers = new Map(userRows.map((user) => [user.id, user]));
  let calendarData = { leaves: [], lateRecords: [], attendanceSettings: {} };
  let workSettings;

  try {
    [calendarData, workSettings] = await Promise.all([callSecureFunction("getTeamCalendar"), getWorkSettings()]);
  } catch (error) {
    console.error("遲到統計載入失敗", error);
    const message = escapeHtml(error?.message || "無法取得遲到統計，請稍後再試。");
    qs("#adminTodayLateRanking").innerHTML = `<div class="alert alert-danger mb-0">${message}</div>`;
    qs("#adminMonthLateRanking").innerHTML = `<div class="alert alert-danger mb-0">${message}</div>`;
    return;
  }

  const allLeaves = Array.isArray(calendarData?.leaves)
    ? calendarData.leaves.filter((item) => visibleUsers.has(item.userId))
    : [];
  const allLateRecords = Array.isArray(calendarData?.lateRecords)
    ? calendarData.lateRecords.filter((item) => {
      const user = visibleUsers.get(item.userId);
      if (!user || isBeforeStartDate(item.date, user.startDate)) return false;
      if (!normalizeWorkRegion(user.workRegion) && workSettings.typhoonDays?.some((day) => day.date === item.date)) return false;
      return !findTyphoonDay(item.date, workSettings.typhoonDays, user.workRegion);
    })
    : [];
  const settings = calendarData?.attendanceSettings || {
    lateGraceMinutes: 0,
    lunchStart: "12:00",
    lunchEnd: "13:00"
  };

  const render = () => renderAdminLateStatisticsMonth(
    visibleMonth,
    allLeaves,
    allLateRecords,
    settings
  );
  qs("#latePrevMonthBtn").addEventListener("click", () => {
    visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1);
    render();
  });
  qs("#lateCurrentMonthBtn").addEventListener("click", () => {
    visibleMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    render();
  });
  qs("#lateNextMonthBtn").addEventListener("click", () => {
    visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1);
    render();
  });
  render();
}

function renderAdminLateStatisticsMonth(visibleMonth, allLeaves, allLateRecords, settings) {
  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  const monthStart = new Date(year, month, 1);
  const monthEnd = new Date(year, month + 1, 0, 23, 59, 59);
  const leaveEvents = allLeaves.filter((item) => {
    const start = timestampToDate(item.startTime);
    const end = timestampToDate(item.endTime);
    return start <= monthEnd && end >= monthStart;
  });
  const lateRecords = allLateRecords
    .filter((item) => {
      const date = timestampToDate(item.timestamp);
      return date >= monthStart && date <= monthEnd;
    })
    .map((item) => ({ ...item, ...calculateAdminLateEvidence(item, leaveEvents, settings) }))
    .filter((item) => item.lateMinutes > 0);

  const today = todayKey();
  const todayInVisibleMonth = today.slice(0, 7) === `${year}-${String(month + 1).padStart(2, "0")}`;
  const todayRows = todayInVisibleMonth
    ? lateRecords
      .filter((item) => item.date === today)
      .sort((a, b) => b.lateMinutes - a.lateMinutes)
      .slice(0, 30)
    : [];
  const monthly = new Map();
  lateRecords.forEach((item) => {
    const key = item.userId || item.userName || "unknown";
    const current = monthly.get(key) || {
      userName: item.userName || "未命名",
      department: item.department || "-",
      lateCount: 0,
      lateMinutes: 0,
      records: []
    };
    current.lateCount += 1;
    current.lateMinutes += item.lateMinutes;
    current.records.push(item);
    monthly.set(key, current);
  });
  const monthRows = Array.from(monthly.values())
    .sort((a, b) => b.lateCount - a.lateCount || b.lateMinutes - a.lateMinutes)
    .slice(0, 30);

  qs("#lateStatisticsMonthTitle").textContent = `${year} 年 ${month + 1} 月`;
  qs("#lateStatisticsCount").textContent = `本月 ${monthly.size} 位遲到人員，顯示 ${monthRows.length} 位`;
  qs("#adminTodayLateRanking").innerHTML = todayInVisibleMonth
    ? adminLateRankingTable(todayRows, "today", year, month)
    : `<div class="muted border rounded p-3">目前顯示的月份不是本月，今日統計不適用。</div>`;
  qs("#adminMonthLateRanking").innerHTML = adminLateRankingTable(monthRows, "month", year, month);
}

function adminLateRankingTable(rows, type, year, month) {
  if (!rows.length) return `<div class="muted border rounded p-3">目前沒有遲到紀錄。</div>`;
  const headers = type === "today"
    ? `<th>#</th><th>員工</th><th>部門</th><th>遲到</th><th></th>`
    : `<th>#</th><th>員工</th><th>部門</th><th>次數</th><th>總分鐘</th><th></th>`;
  const body = rows.map((row, index) => {
    const records = type === "today" ? [row] : row.records;
    const detailId = `adminLateEvidence_${year}_${month + 1}_${type}_${index}`;
    const summary = type === "today"
      ? `<tr><td>${index + 1}</td><td>${escapeHtml(row.userName)}</td><td>${escapeHtml(row.department || "-")}</td><td><span class="badge text-bg-danger">${row.lateMinutes} 分鐘</span></td>`
      : `<tr><td>${index + 1}</td><td>${escapeHtml(row.userName)}</td><td>${escapeHtml(row.department || "-")}</td><td>${row.lateCount}</td><td><span class="badge text-bg-danger">${row.lateMinutes}</span></td>`;
    return `${summary}<td><button class="btn btn-link btn-sm p-0 text-nowrap" type="button"
      data-bs-toggle="collapse" data-bs-target="#${detailId}" aria-expanded="false"
      aria-controls="${detailId}">查看依據</button></td></tr>
      <tr class="collapse late-evidence-row" id="${detailId}"><td colspan="${type === "today" ? 5 : 6}">
        ${adminLateEvidenceHtml(records)}
      </td></tr>`;
  }).join("");
  return `<div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function calculateAdminLateEvidence(record, leaveEvents, settings) {
  const actual = timestampToDate(record.timestamp);
  const date = record.date || todayKey(actual);
  const expected = timeToDate(date, record.workStart || "09:00");
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const rawLateMinutes = workMinutesInRange(expected, actual, expected, actual, lunchStart, lunchEnd);
  const graceMinutes = Math.max(0, Number(record.lateGraceMinutes ?? settings.lateGraceMinutes ?? 0));
  const coveredLeaveMinutes = leaveEvents
    .filter((item) => item.userId === record.userId)
    .reduce((sum, item) => sum + workMinutesInRange(
      expected,
      actual,
      timestampToDate(item.startTime),
      timestampToDate(item.endTime),
      lunchStart,
      lunchEnd
    ), 0);
  return {
    lateMinutes: Math.max(0, rawLateMinutes - graceMinutes - coveredLeaveMinutes),
    rawLateMinutes,
    graceMinutes,
    coveredLeaveMinutes,
    actualAt: actual
  };
}

function adminLateEvidenceHtml(records) {
  return `<div class="late-evidence-list">${[...records]
    .sort((a, b) => timestampToDate(b.timestamp) - timestampToDate(a.timestamp))
    .map((record) => `<article class="late-evidence-card">
      <div class="late-evidence-head">
        <strong>${escapeHtml(record.date || "-")}</strong>
        <span>${escapeHtml(record.shiftName || "班別")} · 上班 ${escapeHtml(record.workStart || "09:00")}</span>
        <span class="badge text-bg-danger">${record.lateMinutes} 分鐘</span>
      </div>
      <div class="late-evidence-grid">
        <div><span>實際簽到</span><strong>${formatAdminLateTime(record.actualAt)}</strong></div>
        <div><span>原始差額</span><strong>${record.rawLateMinutes} 分鐘</strong></div>
        <div><span>寬限扣除</span><strong>${record.graceMinutes} 分鐘</strong></div>
        <div><span>請假扣除</span><strong>${record.coveredLeaveMinutes} 分鐘</strong></div>
      </div>
      <div class="late-evidence-formula">${record.rawLateMinutes} − ${record.graceMinutes} − ${record.coveredLeaveMinutes} = <strong>${record.lateMinutes} 分鐘</strong></div>
      <div class="late-evidence-meta">
        <span>來源：${adminLateSourceLabel(record.source)}</span>
        ${record.correctionReason ? `<span>補登原因：${escapeHtml(record.correctionReason)}</span>` : ""}
        ${record.correctedByName ? `<span>補登人：${escapeHtml(record.correctedByName)}</span>` : ""}
        <span>紀錄編號：${escapeHtml(record.id || "-")}</span>
        ${record.graceSource === "current_settings" ? `<span>註：舊紀錄使用目前系統寬限設定</span>` : ""}
      </div>
    </article>`).join("")}</div>`;
}

function adminLateSourceLabel(source) {
  return ({
    authenticated_gps_web: "帳號驗證＋GPS 打卡",
    passkey_web: "舊版 Passkey 打卡",
    admin_manual_correction: "管理員補登",
    manager_approved_exception: "主管核准補登"
  })[source] || escapeHtml(source || "系統打卡紀錄");
}

function formatAdminLateTime(value) {
  const date = timestampToDate(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("zh-TW", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

async function renderEmployees({ fromServer = false } = {}) {
  if (adminProfile.role !== "admin") {
    content.innerHTML = `<div class="alert alert-warning">只有管理員可以維護員工資料。</div>`;
    return;
  }
  const [snap, settings] = await Promise.all([
    fromServer ? getDocsFromServer(collection(db, "users")) : getReviewerDocs("users"),
    getWorkSettings()
  ]);
  const shifts = normalizeWorkShifts(settings);
  const users = snap.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant"));
  const departments = buildDepartmentOptions(users);
  content.innerHTML = `
    <div class="panel p-3 mb-3">
      <div class="d-flex align-items-center justify-content-between gap-2 flex-wrap mb-3">
        <div>
          <h2 class="h5 mb-1">員工資料維護</h2>
          <div class="muted small">匯出所有員工的基本資料和假別餘額，編輯 CSV 後即可預覽並批次更新。</div>
        </div>
        <div class="d-flex flex-wrap gap-2">
          <button class="btn btn-outline-secondary" id="employeeExport" type="button">匯出員工資料（CSV）</button>
          <button class="btn btn-outline-primary" id="employeeImportOpen" type="button">匯入員工資料（CSV）</button>
          <button class="btn btn-primary" type="button" data-bs-toggle="collapse" data-bs-target="#createEmployeePanel" aria-expanded="false" aria-controls="createEmployeePanel">新增員工</button>
        </div>
      </div>
      <div class="collapse" id="createEmployeePanel">
        <form id="createEmployeeForm" class="row g-3">
          <p class="col-12 muted small mb-0">新帳號預設為一般員工。</p>
          <div class="col-4 col-md-2">
            <label class="form-label" for="createEmployeeNumber">序號</label>
            <input class="form-control" id="createEmployeeNumber" inputmode="numeric" pattern="[0-9]+" title="出勤表列印順序，從 0 開始，未填排最後">
          </div>
          <div class="col-8 col-md-4">
            <label class="form-label" for="createEmployeeName">姓名</label>
            <input class="form-control" id="createEmployeeName" autocomplete="name" required>
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeeDepartment">部門</label>
            <input class="form-control" id="createEmployeeDepartment" list="departmentOptions">
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeeWorkRegion">地區</label>
            <select class="form-select" id="createEmployeeWorkRegion">
              ${employeeRegionOptions()}
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeeStartDate">到職日期</label>
            <input class="form-control" id="createEmployeeStartDate" type="date" min="0001-01-01" max="9999-12-31">
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeeWorkMode">工作型態</label>
            <select class="form-select" id="createEmployeeWorkMode">
              <option value="office" selected>內勤（限公司打卡據點）</option>
              <option value="field">外勤（不限打卡據點與時段）</option>
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeeEmail">Email</label>
            <input class="form-control" id="createEmployeeEmail" type="email" autocomplete="off" required>
          </div>
          <div class="col-md-6">
            <label class="form-label" for="createEmployeePassword">初始密碼</label>
            <input class="form-control" id="createEmployeePassword" type="password" autocomplete="new-password" minlength="8" required>
          </div>
          <div class="col-12 d-flex justify-content-end">
            <button class="btn btn-primary" type="submit" data-create-employee>建立帳號</button>
          </div>
        </form>
      </div>
      <dialog id="employeeImportDialog" class="border-0 rounded-3 p-0 shadow" style="width: min(46rem, calc(100% - 2rem)); max-height: calc(100dvh - 2rem);"></dialog>
    </div>
    <div class="panel p-3">
      <datalist id="departmentOptions">
        ${departments.map((department) => `<option value="${escapeHtml(department)}"></option>`).join("")}
      </datalist>
      <div class="employee-filter-bar mb-3">
        <div>
          <label class="form-label" for="employeeSearch">搜尋</label>
          <input class="form-control form-control-sm" id="employeeSearch" placeholder="姓名或 Email">
        </div>
        <div>
          <label class="form-label" for="employeeDepartmentFilter">部門</label>
          <select class="form-select form-select-sm" id="employeeDepartmentFilter">
            <option value="">全部部門</option>
            ${departments.map((department) => `<option value="${escapeHtml(department)}">${escapeHtml(department)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="form-label" for="employeeRegionFilter">地區</label>
          <select class="form-select form-select-sm" id="employeeRegionFilter">
            <option value="">全部地區</option>
            ${Object.entries(WORK_REGION_LABELS).map(([region, label]) => `<option value="${region}">${label}</option>`).join("")}
            <option value="unassigned">${workRegionLabel("")}</option>
          </select>
        </div>
        <div>
          <label class="form-label" for="employeeRoleFilter">角色</label>
          <select class="form-select form-select-sm" id="employeeRoleFilter">
            <option value="">全部角色</option>
            ${["employee", "manager", "admin"].map((role) => `<option value="${role}">${roleLabels[role]}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="form-label" for="employeeActiveFilter">狀態</label>
          <select class="form-select form-select-sm" id="employeeActiveFilter">
            <option value="">全部狀態</option>
            <option value="active">啟用</option>
            <option value="inactive">停用</option>
          </select>
        </div>
        <div class="employee-filter-count" id="employeeFilterCount">${users.length} 人</div>
      </div>
      <div class="employee-editor-list">
        ${users.map((row) => employeeEditorCard(row, users, shifts)).join("")}
      </div>
    </div>`;

  bindCreateEmployeeForm();
  bindEmployeeTransfer();
  const applyEmployeeFilters = bindEmployeeFilters(users.length);

  content.querySelectorAll("[data-save-user]").forEach((button) => {
    bindEmployeeSave(button, applyEmployeeFilters);
  });
  collapseEmployeeDetailsOnMobile();
}

function parseEmployeeNumber(value) {
  const text = value.trim();
  if (!text) return null;
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error("序號請填 0 或正整數，不編號請留空。");
  }
  return Number(text);
}

function employeeCardValues(card) {
  const values = {};
  card.querySelectorAll("[data-field]").forEach((input) => {
    const field = input.dataset.field;
    if (field === "employeeNumber") return;
    if (input.type === "checkbox") values[field] = input.checked;
    else if (input.type === "number") values[field] = Number(input.value || 0);
    else if (field === "defaultShiftId") {
      values.attendanceRequired = input.value !== "__attendance_exempt__";
      values.defaultShiftId = values.attendanceRequired ? input.value.trim() : input.dataset.fallbackShiftId;
    } else values[field] = input.value.trim();
  });
  return values;
}

function bindEmployeeSave(button, applyEmployeeFilters) {
  const tr = button.closest("[data-id]");
  const startDateInput = tr.querySelector('[data-field="startDate"]');
  const numberInput = tr.querySelector('[data-field="employeeNumber"]');
  let saved = employeeCardValues(tr);
  button.addEventListener("click", async () => {
    if (!startDateInput.reportValidity() || !numberInput.reportValidity()) return;
    button.disabled = true;
    try {
      const values = employeeCardValues(tr);
      const enteredNumber = numberInput.value;
      const employeeNumber = parseEmployeeNumber(enteredNumber);
      const numberChanged = employeeNumber !== parseEmployeeNumber(numberInput.defaultValue);
      const otherChanges = Object.keys(values).some((field) => values[field] !== saved[field]);
      if (!numberChanged && !otherChanges) {
        numberInput.value = numberInput.defaultValue;
        showToast("員工資料沒有變更", "info");
        return;
      }
      // 只調整列印順序時，不回寫畫面上的權限、班別或假額。
      const payload = otherChanges ? { ...values } : {};
      if (numberChanged) payload.employeeNumber = employeeNumber;
      if (payload.workRegion === tr.dataset.workRegion) delete payload.workRegion;
      if (payload.startDate === startDateInput.defaultValue) delete payload.startDate;
      const result = await callSecureFunction("updateEmployee", { userId: tr.dataset.id, ...payload });
      if (numberChanged && result?.employeeNumber !== employeeNumber) {
        throw new Error("未確認序號已儲存，請重新整理後確認。");
      }
      saved = values;
      numberInput.defaultValue = String(employeeNumber ?? "");
      if (numberInput.value === enteredNumber) numberInput.value = numberInput.defaultValue;
      tr.dataset.workRegion = normalizeWorkRegion(payload.workRegion ?? tr.dataset.workRegion);
      if (Object.hasOwn(payload, "startDate")) startDateInput.defaultValue = payload.startDate;
      if (Object.hasOwn(payload, "isActive")) {
        tr.dataset.active = payload.isActive ? "active" : "inactive";
        const status = tr.querySelector("[data-account-status]");
        status.textContent = payload.isActive ? "啟用" : "停用";
        status.className = payload.isActive ? "badge text-bg-success" : "badge text-bg-secondary";
      }
      applyEmployeeFilters();
      showToast("員工資料已更新", "success");
    } catch (error) {
      showToast(`更新失敗：${error.message}`, "danger");
    } finally {
      button.disabled = false;
    }
  });
}

function bindEmployeeTransfer() {
  const exportButton = qs("#employeeExport");
  const importButton = qs("#employeeImportOpen");
  const openImport = createEmployeeImportDialog({
    dialog: qs("#employeeImportDialog"),
    previewImport: (rows) => callSecureFunction("previewEmployeeImport", { rows }),
    saveImport: (rows, version) => callSecureFunction("saveEmployeeImport", { rows, version }),
    onSaved: async ({ updated }) => {
      content.querySelectorAll("[data-save-user]").forEach((button) => { button.disabled = true; });
      await renderEmployees({ fromServer: true });
      qs("#employeeImportOpen").focus();
      showToast(`已更新 ${updated} 位員工的資料`, "success");
    }
  });
  importButton.addEventListener("click", openImport);
  exportButton.addEventListener("click", async () => {
    exportButton.disabled = true;
    try {
      const snap = await getDocsFromServer(collection(db, "users"));
      const users = snap.docs
        .map((item) => ({ ...item.data(), id: item.id }))
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant"));
      if (!users.length) {
        showToast("沒有可匯出的員工資料。", "warning");
        return;
      }
      const blob = new Blob([employeeExportCsv(users)], { type: "text/csv;charset=utf-8" });
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = `員工資料_${todayKey()}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      showToast(`匯出失敗：${error.message || "無法讀取最新員工資料。"}`, "danger");
    } finally {
      exportButton.disabled = false;
    }
  });
}

function employeeRegionOptions(value = "") {
  const current = normalizeWorkRegion(value);
  return [
    `<option value="">${workRegionLabel("")}</option>`,
    ...Object.entries(WORK_REGION_LABELS).map(([region, label]) => (
      `<option value="${region}" ${current === region ? "selected" : ""}>${label}</option>`
    ))
  ].join("");
}

function employeeEditorCard(row, users, shifts) {
  const role = roleLabels[row.role] || row.role || "未設定";
  const enabled = row.isActive !== false;
  const searchText = `${row.name || ""} ${row.email || ""}`.toLowerCase();
  const workRegion = normalizeWorkRegion(row.workRegion);
  return `<section class="employee-editor-card" data-id="${row.id}" data-search="${escapeHtml(searchText)}" data-department="${escapeHtml(row.department || "")}" data-work-region="${workRegion}" data-role="${row.role || ""}" data-active="${enabled ? "active" : "inactive"}">
    <div class="employee-editor-head">
      <div>
        <div class="employee-editor-name">${escapeHtml(row.name || "未命名員工")}</div>
        <div class="employee-editor-email">${escapeHtml(row.email || "")}</div>
      </div>
      <div class="employee-editor-actions">
        <span class="badge text-bg-${enabled ? "success" : "secondary"}" data-account-status>${enabled ? "啟用" : "停用"}</span>
        <span class="badge text-bg-light text-dark">${escapeHtml(role)}</span>
        <span class="badge text-bg-light text-dark">${row.workMode === "field" ? "外勤" : "內勤"}</span>
        ${row.attendanceRequired === false ? `<span class="badge text-bg-light text-dark">免打卡</span>` : ""}
        <button class="btn btn-sm btn-primary" data-save-user>儲存</button>
      </div>
    </div>
      <div class="employee-editor-grid">
      <div class="employee-editor-section employee-editor-basic">
        <div class="employee-editor-section-title">基本資料</div>
        <div class="employee-editor-identity">
          <label class="employee-field">
            <span class="form-label d-block">序號</span>
            <input class="form-control form-control-sm" data-field="employeeNumber" inputmode="numeric" pattern="[0-9]+" title="出勤表列印順序，從 0 開始，未填排最後" value="${escapeHtml(String(row.employeeNumber ?? ""))}">
          </label>
          <label class="employee-field">
            <span class="form-label d-block">姓名</span>
            <input class="form-control form-control-sm" data-field="name" value="${escapeHtml(row.name || "")}">
          </label>
        </div>
        <div class="employee-field">
          <label class="form-label">部門</label>
          <input class="form-control form-control-sm" data-field="department" list="departmentOptions" value="${escapeHtml(row.department || "")}" placeholder="選擇或輸入部門">
        </div>
        <label class="employee-field">
          <span class="form-label d-block">地區</span>
          <select class="form-select form-select-sm" data-field="workRegion">
            ${employeeRegionOptions(workRegion)}
          </select>
        </label>
        <label class="employee-field">
          <span class="form-label d-block">到職日期</span>
          <input class="form-control form-control-sm" type="date" data-field="startDate" min="0001-01-01" max="9999-12-31" value="${normalizeStartDate(row.startDate)}">
        </label>
      </div>
      <details class="employee-editor-more" open>
        <summary>主管、代理人與假別</summary>
        <div class="employee-editor-more-grid">
      <div class="employee-editor-section employee-editor-relations">
        <div class="employee-editor-section-title">權限與歸屬</div>
        <div class="employee-field">
          <label class="form-label">角色</label>
          <select class="form-select form-select-sm" data-field="role">
            ${["employee", "manager", "admin"].map((item) => `<option value="${item}" ${row.role === item ? "selected" : ""}>${roleLabels[item]}</option>`).join("")}
          </select>
        </div>
        <div class="employee-field">
          <label class="form-label">直屬主管</label>
          <select class="form-select form-select-sm" data-field="managerId">${managerOptions(users, row)}</select>
        </div>
        <div class="employee-field">
          <label class="form-label">職務代理人</label>
          <select class="form-select form-select-sm" data-field="proxyUserId">${proxyOptions(users, row)}</select>
        </div>
        <div class="employee-field">
          <label class="form-label">工作型態</label>
          <select class="form-select form-select-sm" data-field="workMode">
            <option value="office" ${row.workMode !== "field" ? "selected" : ""}>內勤（限公司打卡據點）</option>
            <option value="field" ${row.workMode === "field" ? "selected" : ""}>外勤（不限打卡據點與時段）</option>
          </select>
        </div>
      </div>
      <div class="employee-editor-section employee-editor-work">
        <div class="employee-editor-section-title">班別與假別</div>
        <div class="employee-field">
          <label class="form-label">預設班別</label>
          <select class="form-select form-select-sm" data-field="defaultShiftId" data-fallback-shift-id="${row.defaultShiftId || shifts[0].id}">
            <option value="__attendance_exempt__" ${row.attendanceRequired === false ? "selected" : ""}>免打卡</option>
            ${shifts.map((shift) => `<option value="${shift.id}" ${row.attendanceRequired !== false && (row.defaultShiftId || shifts[0].id) === shift.id ? "selected" : ""}>${shift.name}</option>`).join("")}
          </select>
        </div>
        <div class="employee-editor-inline">
          <div class="employee-field">
            <label class="form-label">特休</label>
            <input class="form-control form-control-sm" type="number" data-field="annualLeaveHours" value="${row.annualLeaveHours ?? 0}">
          </div>
          <div class="employee-field">
            <label class="form-label">補休</label>
            <input class="form-control form-control-sm" type="number" data-field="compensatoryLeaveHours" value="${row.compensatoryLeaveHours ?? 0}">
          </div>
        </div>
        <label class="form-check employee-enabled">
          <input class="form-check-input" type="checkbox" data-field="isActive" ${enabled ? "checked" : ""}>
          <span class="form-check-label">帳號啟用</span>
        </label>
      </div>
        </div>
      </details>
    </div>
  </section>`;
}

function collapseEmployeeDetailsOnMobile() {
  if (!window.matchMedia("(max-width: 900px)").matches) return;
  content.querySelectorAll(".employee-editor-more").forEach((item) => {
    item.removeAttribute("open");
  });
}

function bindEmployeeFilters(total) {
  const search = qs("#employeeSearch");
  const department = qs("#employeeDepartmentFilter");
  const region = qs("#employeeRegionFilter");
  const role = qs("#employeeRoleFilter");
  const active = qs("#employeeActiveFilter");
  const count = qs("#employeeFilterCount");
  const cards = Array.from(content.querySelectorAll(".employee-editor-card"));
  const applyFilters = () => {
    const keyword = search.value.trim().toLowerCase();
    const departmentValue = department.value;
    const regionValue = region.value;
    const roleValue = role.value;
    const activeValue = active.value;
    let visible = 0;
    cards.forEach((card) => {
      const matched = (!keyword || card.dataset.search.includes(keyword))
        && (!departmentValue || card.dataset.department === departmentValue)
        && (!regionValue || (card.dataset.workRegion || "unassigned") === regionValue)
        && (!roleValue || card.dataset.role === roleValue)
        && (!activeValue || card.dataset.active === activeValue);
      card.hidden = !matched;
      if (matched) visible += 1;
    });
    count.textContent = `${visible} / ${total} 人`;
  };
  search.addEventListener("input", applyFilters);
  [department, region, role, active].forEach((input) => input.addEventListener("change", applyFilters));
  return applyFilters;
}

function managerOptions(users, row) {
  const managers = users.filter((user) => user.id !== row.id && ["manager", "admin"].includes(user.role));
  return [
    `<option value="">未指定</option>`,
    ...managers.map((user) => `<option value="${user.id}" ${row.managerId === user.id ? "selected" : ""}>${escapeHtml(user.name || user.email || user.id)}</option>`)
  ].join("");
}

function proxyOptions(users, row) {
  const candidates = users.filter((user) => user.id !== row.id && user.isActive !== false);
  return [
    `<option value="">未指定</option>`,
    ...candidates.map((user) => `<option value="${user.id}" ${row.proxyUserId === user.id ? "selected" : ""}>${escapeHtml(user.name || user.email || user.id)}</option>`)
  ].join("");
}

function buildDepartmentOptions(users) {
  const existing = users
    .map((user) => String(user.department || "").trim())
    .filter(Boolean);
  return Array.from(new Set(existing)).sort((a, b) => a.localeCompare(b, "zh-Hant"));
}

async function renderAttendanceReport() {
  persistAttendanceViewState();
  const [usersSnap, attendanceSnap, leaveSnap, settings] = await Promise.all([
    getReviewerDocs("users"),
    getReviewerDocs("attendance"),
    getReviewerDocs("leaveRequests"),
    getWorkSettings()
  ]);
  const users = usersSnap.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .sort((a, b) => String(a.name || a.email || "").localeCompare(String(b.name || b.email || ""), "zh-Hant"));
  const usersById = Object.fromEntries(users.map((item) => [item.id, item]));
  const departments = Array.from(new Set(users.map((user) => user.department || "未分部門"))).sort((a, b) => a.localeCompare(b, "zh-Hant"));
  const allAttendanceRows = attendanceSnap.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp));
  const allLeaveRows = leaveSnap.docs
    .map((item) => item.data())
    .sort((a, b) => toMillis(b.startTime) - toMillis(a.startTime));
  const approvedLeaveRows = allLeaveRows.filter((item) => item.status === "approved");
  const now = new Date();
  const today = todayKey(now);
  const years = buildAttendanceYears(allAttendanceRows, now.getFullYear());
  const todayMissingUsers = buildTodayMissingClockInUsers(users, allAttendanceRows, settings, today, allLeaveRows, now);

  content.innerHTML = `
    <div class="panel p-3 mb-3">
      <div class="row g-3">
        <div class="col-md-3">
          <label class="form-label" for="attendanceYearFilter">年度</label>
          <select class="form-select" id="attendanceYearFilter">
            ${years.map((year) => `<option value="${year}" ${year === now.getFullYear() ? "selected" : ""}>${year} 年</option>`).join("")}
          </select>
        </div>
        <div class="col-md-3">
          <label class="form-label" for="attendanceMonthFilter">月份</label>
          <select class="form-select" id="attendanceMonthFilter">
            ${Array.from({ length: 12 }, (_, index) => {
              const month = index + 1;
              return `<option value="${month}" ${month === now.getMonth() + 1 ? "selected" : ""}>${month} 月</option>`;
            }).join("")}
          </select>
        </div>
        <div class="col-md-3">
          <label class="form-label" for="attendanceDepartmentFilter">先選部門</label>
          <select class="form-select" id="attendanceDepartmentFilter">
            <option value="">請選擇部門</option>
            ${departments.map((department) => `<option value="${escapeHtml(department)}">${escapeHtml(department)}</option>`).join("")}
          </select>
        </div>
        <div class="col-md-3">
          <label class="form-label" for="attendanceUserFilter">再選人員</label>
          <select class="form-select" id="attendanceUserFilter" disabled>
            <option value="">請先選擇部門</option>
          </select>
        </div>
      </div>
      <div class="form-text">人事月報以月份為單位；切換 1 到 12 月後，彙總與原始明細都只顯示該月資料。</div>
      <div class="d-flex justify-content-end gap-2 flex-wrap mt-3">
        <button class="btn btn-outline-primary" id="attendanceCompanyExportCsv" type="button">${adminProfile.role === "admin" ? "全公司" : escapeHtml(adminProfile.department || "所屬部門")}出勤紀錄 EXCEL</button>
        <button class="btn btn-outline-primary" id="attendanceCompanyExportCorrection" type="button">${adminProfile.role === "admin" ? "全公司" : escapeHtml(adminProfile.department || "所屬部門")}出勤紀錄改</button>
      </div>
    </div>
    ${todayMissingAttendanceHtml(todayMissingUsers, today, settings)}
    <div class="panel p-3 mb-3">
      <div class="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h2 class="h5 mb-1">出缺勤月報</h2>
          <div class="small muted" id="attendancePeriodLabel">請選擇員工</div>
        </div>
        <div class="d-flex align-items-center gap-2">
          <span class="badge text-bg-secondary" id="attendanceSummaryBadge">尚未選擇員工</span>
          <button class="btn btn-sm btn-outline-secondary" id="attendancePrintSheet" disabled>列印出勤表</button>
          <button class="btn btn-sm btn-outline-secondary" id="attendancePrintCorrectionSheet" disabled>出勤表改正</button>
          <button class="btn btn-sm btn-outline-primary" id="attendanceExportCsv" disabled>下載 CSV</button>
        </div>
      </div>
      <div class="row g-2 mb-3" id="attendanceMonthlyStats">
        <div class="col-md-3"><div class="border rounded p-2"><div class="small muted">出勤日數</div><div class="fw-bold">-</div></div></div>
        <div class="col-md-3"><div class="border rounded p-2"><div class="small muted">總工時</div><div class="fw-bold">-</div></div></div>
        <div class="col-md-3"><div class="border rounded p-2"><div class="small muted">遲到</div><div class="fw-bold">-</div></div></div>
        <div class="col-md-3"><div class="border rounded p-2"><div class="small muted">早退 / 異常</div><div class="fw-bold">-</div></div></div>
      </div>
      <div class="table-responsive"><table class="table align-middle mb-0">
        <thead><tr><th>日期</th><th>員工</th><th>部門</th><th>班別</th><th>簽到</th><th>簽退</th><th>工時</th><th>遲到</th><th>早退</th><th>狀態</th><th>處理</th></tr></thead>
        <tbody id="attendanceSummaryRows"><tr><td colspan="11" class="muted">請先選擇員工</td></tr></tbody>
      </table></div>
    </div>
    <div class="panel p-3 mb-3">
      <div class="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h2 class="h5 mb-1">當月請假紀錄</h2>
          <div class="small muted" id="attendanceLeavePeriodLabel">請選擇員工</div>
        </div>
        <span class="badge text-bg-secondary" id="attendanceLeaveBadge">尚未選擇員工</span>
      </div>
      <div class="table-responsive"><table class="table align-middle mb-0">
        <thead><tr><th>假別</th><th>時間</th><th>時數</th><th>狀態</th><th>原因</th></tr></thead>
        <tbody id="attendanceLeaveRows"><tr><td colspan="5" class="muted">請先選擇員工</td></tr></tbody>
      </table></div>
    </div>
    <details class="panel p-3" id="attendanceRawDetails">
      <summary class="d-flex justify-content-between align-items-center">
        <span class="h5 mb-0">原始打卡明細（查核用）</span>
        <span class="badge text-bg-secondary" id="attendanceDetailBadge">尚未選擇員工</span>
      </summary>
      <div class="table-responsive mt-3"><table class="table align-middle mb-0">
        <thead><tr><th>時間</th><th>員工</th><th>角色</th><th>部門</th><th>班別</th><th>類型</th><th>狀態</th><th>GPS</th>${adminProfile.role === "admin" ? "<th>操作</th>" : ""}</tr></thead>
        <tbody id="attendanceDetailRows"><tr><td colspan="${adminProfile.role === "admin" ? 9 : 8}" class="muted">請先選擇員工</td></tr></tbody>
      </table></div>
    </details>
    ${adminProfile.role === "admin" ? `
      <div class="modal fade" id="deleteAttendanceModal" tabindex="-1" aria-labelledby="deleteAttendanceModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-dialog-centered"><div class="modal-content">
          <form id="deleteAttendanceForm">
            <div class="modal-header">
              <h2 class="modal-title fs-5" id="deleteAttendanceModalLabel">永久刪除打卡紀錄</h2>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="關閉"></button>
            </div>
            <div class="modal-body">
              <div class="alert alert-danger">刪除後無法復原，系統會重新計算當日出勤並留下稽核紀錄。</div>
              <p class="mb-3" id="deleteAttendanceSummary"></p>
              <input type="hidden" id="deleteAttendanceRecordId">
              <label class="form-label" for="deleteAttendanceReason">刪除原因</label>
              <textarea class="form-control" id="deleteAttendanceReason" rows="3" minlength="4" maxlength="1000" required placeholder="例如：測試打卡、重複紀錄或管理員誤補登"></textarea>
              <div class="form-text">至少 4 個字元，原因會寫入稽核紀錄。</div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
              <button type="submit" class="btn btn-danger" data-confirm-delete-attendance>確認永久刪除</button>
            </div>
          </form>
        </div></div>
      </div>` : ""}`;

  const renderCurrentSelection = () => {
    const userId = qs("#attendanceUserFilter").value;
    renderSelectedAttendance(userId, usersById, allAttendanceRows, allLeaveRows, approvedLeaveRows, settings, selectedAttendancePeriod());
  };

  qs("#attendanceDepartmentFilter").addEventListener("change", (event) => {
    renderAttendanceUserOptions(event.target.value, users);
    renderSelectedAttendance("", usersById, allAttendanceRows, allLeaveRows, approvedLeaveRows, settings, selectedAttendancePeriod());
    persistAttendanceViewState();
  });
  qs("#attendanceUserFilter").addEventListener("change", () => {
    renderCurrentSelection();
    persistAttendanceViewState();
  });
  qs("#attendanceYearFilter").addEventListener("change", () => {
    renderCurrentSelection();
    persistAttendanceViewState();
  });
  qs("#attendanceMonthFilter").addEventListener("change", () => {
    renderCurrentSelection();
    persistAttendanceViewState();
  });
  qs("#attendanceCompanyExportCsv").addEventListener("click", () => {
    downloadCompanyAttendanceWorkbook(users, allAttendanceRows, approvedLeaveRows, settings, selectedAttendancePeriod());
  });
  qs("#attendanceCompanyExportCorrection").addEventListener("click", () => {
    openCompanyAttendancePrintView(users, allAttendanceRows, approvedLeaveRows, settings, selectedAttendancePeriod(), true);
  });
  if (adminProfile.role === "admin") bindAttendanceDeleteForm();
  qs("#refreshTodayMissing")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await refreshAttendancePage();
    } catch (error) {
      showToast(`無法更新出勤名單，請稍後再試。${error.message}`, "warning");
    } finally {
      button.disabled = false;
    }
  });
  bindAttendanceViewPersistence();
  restoreAttendanceViewState(users, renderCurrentSelection);
}

function buildTodayMissingClockInUsers(users, attendanceRows, settings, today, leaveRows = [], now = new Date()) {
  const result = { missingUsers: [], pendingLeaveUsers: [], regionReviewUsers: [], asOf: now };
  if (isCompanyRestDay(today, settings)) return result;
  const checkedInUserIds = new Set(
    attendanceRows
      .filter((row) => (row.date || dateKeyFromTimestamp(row.timestamp)) === today && row.type === "checkIn")
      .map((row) => row.userId)
      .filter(Boolean)
  );
  const leaveByUser = new Map();
  const dayStart = timeToDate(today, "00:00");
  const dayEnd = timeToDate(today, "24:00");
  for (const leave of leaveRows) {
    if (!leave.userId || !["pending", "approved"].includes(leave.status)) continue;
    const start = timestampToDate(leave.startTime);
    const end = timestampToDate(leave.endTime);
    if (!start || !end || !(start < end && start < dayEnd && end > dayStart)) continue;
    if (!leaveByUser.has(leave.userId)) leaveByUser.set(leave.userId, []);
    leaveByUser.get(leave.userId).push({ start, end, pending: leave.status === "pending" });
  }
  const lunch = {
    start: timeToDate(today, settings.lunchStart || "12:00"),
    end: timeToDate(today, settings.lunchEnd || "13:00")
  };
  const graceMs = Math.max(0, Number(settings.lateGraceMinutes) || 0) * 60000;
  const shifts = normalizeWorkShifts(settings);
  for (const user of users) {
    if (user.isActive === false || user.attendanceRequired === false || isBeforeStartDate(today, user.startDate)
      || checkedInUserIds.has(user.id)) continue;
    const typhoonStatus = attendanceTyphoonStatus(today, user, settings);
    if (typhoonStatus === "typhoon") continue;
    const shift = shifts.find((item) => item.id === user.defaultShiftId) || shifts[0];
    const workStart = timeToDate(today, shift.workStart || settings.workStart || "09:00");
    const workEnd = timeToDate(today, effectiveWorkEndTime(today, shift, settings));
    const breaks = [...(leaveByUser.get(user.id) || []), lunch].sort((a, b) => a.start - b.start);
    const approvedDue = firstAttendanceDue(workStart, breaks, false);
    if (approvedDue >= workEnd || now.getTime() < approvedDue.getTime() + graceMs) continue;
    const dueAt = firstAttendanceDue(workStart, breaks, true);
    const entry = { ...user, shiftName: shift.name || "未設定班別", dueAt };
    if (typhoonStatus === "regionReview") {
      result.regionReviewUsers.push(entry);
    } else if (dueAt >= workEnd || now.getTime() < dueAt.getTime() + graceMs) {
      result.pendingLeaveUsers.push({ ...entry, fullDay: dueAt >= workEnd });
    } else {
      result.missingUsers.push({ ...entry, afterLeave: dueAt > workStart });
    }
  }
  const byDueTime = (a, b) => a.dueAt - b.dueAt
    || String(a.department || "").localeCompare(String(b.department || ""), "zh-Hant")
    || String(a.name || a.email || "").localeCompare(String(b.name || b.email || ""), "zh-Hant");
  result.missingUsers.sort(byDueTime);
  result.pendingLeaveUsers.sort(byDueTime);
  return result;
}

function firstAttendanceDue(workStart, breaks, includePending) {
  // 只順延連續涵蓋上班時間的假段和午休，保留兩段假之間的出勤義務。
  let due = workStart;
  for (const { start, end, pending } of breaks) {
    if (start > due) break;
    if (pending && !includePending) continue;
    if (end > due) due = end;
  }
  return due;
}

function todayMissingAttendanceHtml({ missingUsers, pendingLeaveUsers, regionReviewUsers, asOf }, today, settings) {
  if (isCompanyRestDay(today, settings)) {
    return `
      <div class="panel p-3 mb-3">
        <div class="d-flex justify-content-between align-items-center">
          <div>
            <h2 class="h5 mb-1">今日尚未打卡人員</h2>
            <div class="small muted">${today}</div>
          </div>
          <span class="badge text-bg-secondary">今日為休息日</span>
        </div>
      </div>`;
  }
  return `
    <div class="panel p-3 mb-3">
      <details id="attendanceTodayMissingDetails">
        <summary class="d-flex justify-content-between align-items-center flex-wrap gap-2" style="cursor:pointer">
          <div>
            <h2 class="h5 mb-1">今日尚未打卡人員</h2>
            <div class="small muted">${today} · 截至 ${fmtTime(asOf)}，已依班別、請假時段及午休調整應到時間。</div>
          </div>
          <span class="d-flex align-items-center flex-wrap gap-2">
            <span class="badge ${missingUsers.length ? "text-bg-warning" : "text-bg-success"}">優先聯絡 ${missingUsers.length} 人</span>
            ${pendingLeaveUsers.length ? `<span class="badge text-bg-secondary">請假待審 ${pendingLeaveUsers.length} 人</span>` : ""}
            ${regionReviewUsers.length ? `<span class="badge text-bg-secondary">地區待確認 ${regionReviewUsers.length} 人</span>` : ""}
            <span class="small text-primary">查看名單</span>
          </span>
        </summary>
        <div class="d-flex align-items-center justify-content-between gap-2 mt-3">
          <h3 class="h6 mb-0">優先聯絡</h3>
          <button id="refreshTodayMissing" class="btn btn-sm btn-outline-secondary" type="button">更新名單</button>
        </div>
        ${missingUsers.length ? todayContactTable(missingUsers) : `<p class="muted mt-2 mb-0">目前沒有人需要優先聯絡。</p>`}
        ${pendingLeaveUsers.length ? `<section class="mt-3 border-top pt-3">
          <h3 class="h6 mb-1">請假待審</h3>
          <div class="small muted">以下人員已送出假單，不計入優先聯絡人數。<a href="leave.html">前往請假審核</a></div>
          ${todayContactTable(pendingLeaveUsers, true)}
        </section>` : ""}
        ${regionReviewUsers.length ? `<div class="mt-3"><h3 class="h6">地區未設定，需個別確認</h3>
          <ul class="mb-0">${regionReviewUsers.map((user) => `<li>${escapeHtml(user.name || user.email || "未命名")} · ${escapeHtml(user.department || "未分部門")}</li>`).join("")}</ul></div>` : ""}
      </details>
    </div>`;
}

function todayContactTable(users, pending = false) {
  return `<div class="table-responsive mt-2"><table class="table align-middle text-nowrap mb-0">
    <thead><tr><th>姓名</th><th>部門</th>${pending ? "" : "<th>狀況</th>"}<th>${pending ? "預計到班" : "應到時間"}</th><th>班別</th><th>角色</th><th>Email</th></tr></thead>
    <tbody>${users.map((user) => `<tr>
      <td>${escapeHtml(user.name || "-")}</td>
      <td>${escapeHtml(user.department || "未分部門")}</td>
      ${pending ? "" : `<td><span class="badge ${user.afterLeave ? "text-bg-info" : "text-bg-warning"}">${user.afterLeave ? "假後未簽到" : "應到時未請假"}</span></td>`}
      <td>${pending && user.fullDay ? "全天請假" : fmtTime(user.dueAt)}</td>
      <td>${escapeHtml(user.shiftName)}</td>
      <td>${escapeHtml(roleLabels[user.role] || user.role || "-")}</td>
      <td>${user.email ? `<a href="mailto:${encodeURIComponent(user.email).replace("%40", "@")}">${escapeHtml(user.email)}</a>` : "-"}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function isCompanyRestDay(dateKey, settings) {
  const makeupWorkDates = new Set(Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : []);
  if (makeupWorkDates.has(dateKey)) return false;
  const date = new Date(`${dateKey}T00:00:00`);
  const day = date.getDay();
  const holidayDates = new Set(Array.isArray(settings.holidayDates) ? settings.holidayDates : []);
  return day === 0 || day === 6 || holidayDates.has(dateKey);
}

function renderAttendanceUserOptions(department, users) {
  const userSelect = qs("#attendanceUserFilter");
  if (!department) {
    userSelect.disabled = true;
    userSelect.innerHTML = `<option value="">請先選擇部門</option>`;
    return;
  }
  const filteredUsers = users.filter((user) => (user.department || "未分部門") === department);
  userSelect.disabled = false;
  userSelect.innerHTML = `
    <option value="">請選擇人員</option>
    ${filteredUsers.map((user) => `<option value="${escapeHtml(user.id)}">${escapeHtml(user.name || user.email || user.id)} - ${roleLabels[user.role] || user.role || "-"}</option>`).join("")}
  `;
}

function renderSelectedAttendance(userId, usersById, allAttendanceRows, allLeaveRows, approvedLeaveRows, settings, period) {
  const summaryBody = qs("#attendanceSummaryRows");
  const summaryBadge = qs("#attendanceSummaryBadge");
  const leaveBody = qs("#attendanceLeaveRows");
  const leaveBadge = qs("#attendanceLeaveBadge");
  const leavePeriodLabel = qs("#attendanceLeavePeriodLabel");
  const detailBody = qs("#attendanceDetailRows");
  const detailBadge = qs("#attendanceDetailBadge");
  const periodLabel = qs("#attendancePeriodLabel");
  const statsHost = qs("#attendanceMonthlyStats");
  const exportButton = qs("#attendanceExportCsv");
  const printButton = qs("#attendancePrintSheet");
  const correctionPrintButton = qs("#attendancePrintCorrectionSheet");

  if (!userId) {
    summaryBadge.className = "badge text-bg-secondary";
    summaryBadge.textContent = "尚未選擇員工";
    leaveBadge.className = "badge text-bg-secondary";
    leaveBadge.textContent = "尚未選擇員工";
    detailBadge.className = "badge text-bg-secondary";
    detailBadge.textContent = "尚未選擇員工";
    periodLabel.textContent = `${period.year} 年 ${period.month} 月`;
    leavePeriodLabel.textContent = `${period.year} 年 ${period.month} 月`;
    statsHost.innerHTML = monthlyStatsHtml(null);
    exportButton.disabled = true;
    exportButton.onclick = null;
    printButton.disabled = true;
    printButton.onclick = null;
    correctionPrintButton.disabled = true;
    correctionPrintButton.onclick = null;
    summaryBody.innerHTML = `<tr><td colspan="11" class="muted">請先選擇員工</td></tr>`;
    leaveBody.innerHTML = `<tr><td colspan="5" class="muted">請先選擇員工</td></tr>`;
    detailBody.innerHTML = `<tr><td colspan="${adminProfile.role === "admin" ? 9 : 8}" class="muted">請先選擇員工</td></tr>`;
    return;
  }

  const user = usersById[userId] || {};
  const startDate = normalizeStartDate(user.startDate);
  const periodEnd = localDateKey(new Date(period.year, period.month, 0));
  const reportThrough = periodEnd < todayKey() ? periodEnd : todayKey();
  const attendanceRows = allAttendanceRows.filter((row) => row.userId === userId && isRowInPeriod(row, period));
  const leaveRows = allLeaveRows.filter((row) => row.userId === userId && isLeaveInPeriod(row, period));
  const userApprovedLeaves = approvedLeaveRows.filter((row) => row.userId === userId);
  const summaryRows = buildAttendanceSummaryRows(attendanceRows, user, settings, userApprovedLeaves, period);
  const monthlyStats = buildMonthlyAttendanceStats(summaryRows);
  const recordsByDate = new Map();
  attendanceRows.forEach((row) => {
    const date = row.date || dateKeyFromTimestamp(row.timestamp);
    if (!recordsByDate.has(date)) recordsByDate.set(date, []);
    recordsByDate.get(date).push(row);
  });
  const sequencesByDate = new Map([...recordsByDate].map(([date, rows]) => [date, analyzeAttendanceSequence(rows)]));

  periodLabel.textContent = `${period.year} 年 ${period.month} 月 - ${user.name || user.email || "已選員工"}${startDate ? ` · 到職日期 ${startDate}` : ""}`;
  leavePeriodLabel.textContent = `${period.year} 年 ${period.month} 月 - ${user.name || user.email || "已選員工"}`;
  summaryBadge.className = "badge text-bg-primary";
  summaryBadge.textContent = `${user.name || user.email || "已選員工"}，${summaryRows.length} 天`;
  leaveBadge.className = leaveRows.length ? "badge text-bg-primary" : "badge text-bg-secondary";
  leaveBadge.textContent = `${leaveRows.length} 筆`;
  detailBadge.className = "badge text-bg-primary";
  detailBadge.textContent = `${user.name || user.email || "已選員工"}，${attendanceRows.length} 筆`;
  statsHost.innerHTML = monthlyStatsHtml(monthlyStats);
  exportButton.disabled = !summaryRows.length;
  exportButton.onclick = () => downloadAttendanceCsv(summaryRows, user, period);
  printButton.disabled = !summaryRows.length;
  printButton.onclick = () => openAttendancePrintView(user, summaryRows, attendanceRows, userApprovedLeaves, settings, period);
  correctionPrintButton.disabled = !summaryRows.length;
  correctionPrintButton.onclick = () => openAttendancePrintView(user, summaryRows, attendanceRows, userApprovedLeaves, settings, period, true);

  summaryBody.innerHTML = summaryRows.length ? summaryRows.map((row) => {
    return `<tr>
      <td>${row.date}</td>
      <td>${escapeHtml(row.userName)}</td>
      <td>${escapeHtml(row.department)}</td>
      <td>${row.shiftName}</td>
      <td>${row.checkInText}</td>
      <td>${row.checkOutText}</td>
      <td>${row.workHours}</td>
      <td>${row.lateMinutes ? `${row.lateMinutes} 分` : "-"}</td>
      <td>${row.earlyLeaveMinutes ? `${row.earlyLeaveMinutes} 分` : "-"}</td>
      <td>${summaryStatusBadge(row)}${row.typhoonStatus && row.typhoonStatus !== row.status ? `<div class="small muted mt-1">${summaryStatusText(row.typhoonStatus)}</div>` : ""}</td>
      <td>${manualPunchActionHtml(row)}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="11" class="muted">${isBeforeStartDate(reportThrough, startDate) ? "所選期間尚無到職後的出勤日期。" : "此員工尚無出勤資料"}</td></tr>`;

  summaryBody.querySelectorAll("[data-manual-punch]").forEach((button) => {
    button.addEventListener("click", async () => {
      await createManualAttendanceRecord(button.dataset, usersById, settings);
    });
  });

  leaveBody.innerHTML = leaveRows.length ? leaveRows.map((row) => {
    return `<tr>
      <td>${leaveTypeLabel(row.leaveType)}</td>
      <td>${fmtDateTime(row.startTime)}<br><span class="muted">${fmtDateTime(row.endTime)}</span></td>
      <td>${row.hours ?? "-"}</td>
      <td>${badge(row.status)}</td>
      <td>${row.reason || "-"}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="5" class="muted">此員工本月尚無請假紀錄</td></tr>`;

  detailBody.innerHTML = attendanceRows.length ? attendanceRows.map((row) => {
    const date = row.date || dateKeyFromTimestamp(row.timestamp);
    const statusHtml = isBeforeStartDate(date, startDate) ? '<span class="badge text-bg-secondary">到職前紀錄</span>'
      : badge(attendanceRecordStatusForReport(row, user, settings, userApprovedLeaves, sequencesByDate.get(date)));
    return `<tr>
      <td>${fmtDateTime(row.timestamp)}</td>
      <td>${escapeHtml(row.userName || user.name || "-")}</td>
      <td>${roleLabels[user.role] || user.role || "-"}</td>
      <td>${escapeHtml(row.department || user.department || "-")}</td>
      <td>${row.shiftName || "-"}</td>
      <td>${row.type === "checkIn" ? "簽到" : "簽退"}</td>
      <td>${statusHtml}</td>
      <td>${mapLink(row.latitude, row.longitude)}</td>
      ${adminProfile.role === "admin" ? `<td><button class="btn btn-sm btn-outline-danger" type="button" data-delete-attendance="${escapeHtml(row.id)}">刪除</button></td>` : ""}
    </tr>`;
  }).join("") : `<tr><td colspan="${adminProfile.role === "admin" ? 9 : 8}" class="muted">此員工尚無打卡明細</td></tr>`;

  if (adminProfile.role === "admin") {
    const rowsById = new Map(attendanceRows.map((row) => [row.id, row]));
    detailBody.querySelectorAll("[data-delete-attendance]").forEach((button) => {
      button.addEventListener("click", () => openAttendanceDeleteModal(rowsById.get(button.dataset.deleteAttendance)));
    });
  }
}

function openAttendanceDeleteModal(row) {
  if (!row || adminProfile.role !== "admin") return;
  qs("#deleteAttendanceRecordId").value = row.id;
  qs("#deleteAttendanceReason").value = "";
  qs("#deleteAttendanceSummary").textContent = [
    row.userName || row.userId || "未知員工",
    row.date || dateKeyFromTimestamp(row.timestamp),
    fmtDateTime(row.timestamp),
    row.type === "checkIn" ? "簽到" : "簽退"
  ].join("｜");
  bootstrap.Modal.getOrCreateInstance(qs("#deleteAttendanceModal")).show();
  qs("#deleteAttendanceReason").focus();
}

function bindAttendanceDeleteForm() {
  const form = qs("#deleteAttendanceForm");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const recordId = qs("#deleteAttendanceRecordId").value;
    const reason = qs("#deleteAttendanceReason").value.trim();
    const submitButton = qs("[data-confirm-delete-attendance]", form);
    if (reason.length < 4) {
      showToast("刪除原因至少需要 4 個字元。", "warning");
      qs("#deleteAttendanceReason").focus();
      return;
    }
    submitButton.disabled = true;
    try {
      await callSecureFunction("deleteAttendanceRecord", { recordId, reason });
      bootstrap.Modal.getOrCreateInstance(qs("#deleteAttendanceModal")).hide();
      showToast("打卡紀錄已永久刪除，當日出勤已重新計算。", "success");
      await refreshAttendancePage();
    } catch (error) {
      showToast(`無法刪除打卡紀錄：${error.message}`, "danger");
      submitButton.disabled = false;
    }
  });
}

function selectedAttendancePeriod() {
  return {
    year: Number(qs("#attendanceYearFilter").value),
    month: Number(qs("#attendanceMonthFilter").value)
  };
}

function buildAttendanceYears(attendanceRows, currentYear) {
  const years = attendanceRows
    .map((row) => row.date || dateKeyFromTimestamp(row.timestamp))
    .filter(Boolean)
    .map((date) => Number(date.slice(0, 4)))
    .filter(Boolean);
  return Array.from(new Set([currentYear - 1, currentYear, currentYear + 1, ...years])).sort((a, b) => b - a);
}

function isRowInPeriod(row, period) {
  const date = row.date || dateKeyFromTimestamp(row.timestamp);
  if (!date) return false;
  return date.slice(0, 7) === `${period.year}-${String(period.month).padStart(2, "0")}`;
}

function isLeaveInPeriod(row, period) {
  const monthStart = new Date(period.year, period.month - 1, 1);
  const monthEnd = new Date(period.year, period.month, 0, 23, 59, 59);
  const start = timestampToDate(row.startTime);
  const end = timestampToDate(row.endTime);
  return start <= monthEnd && end >= monthStart;
}

function buildMonthlyAttendanceStats(summaryRows) {
  const workHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2));
  const leaveHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.creditedLeaveHours || 0), 0).toFixed(2));
  const expectedHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.expectedHours || 0), 0).toFixed(2));
  const creditedHours = Number((workHours + leaveHours).toFixed(2));
  const confirmedRows = summaryRows.filter((row) => !row.pendingCorrection && !row.typhoonStatus);
  const confirmedExpectedHours = confirmedRows.reduce((sum, row) => sum + Number(row.expectedHours || 0), 0);
  const confirmedCreditedHours = confirmedRows.reduce((sum, row) => sum + Number(row.workHours || 0) + Number(row.creditedLeaveHours || 0), 0);
  return {
    days: summaryRows.filter((row) => !row.typhoonStatus).length,
    expectedHours,
    workHours,
    leaveHours,
    creditedHours,
    shortageHours: Number(Math.max(0, confirmedExpectedHours - confirmedCreditedHours).toFixed(2)),
    pendingCorrectionCount: summaryRows.filter((row) => row.pendingCorrection).length,
    lateCount: summaryRows.filter((row) => row.lateMinutes > 0).length,
    lateMinutes: summaryRows.reduce((sum, row) => sum + Number(row.lateMinutes || 0), 0),
    earlyLeaveCount: summaryRows.filter((row) => row.earlyLeaveMinutes > 0).length,
    earlyLeaveMinutes: summaryRows.reduce((sum, row) => sum + Number(row.earlyLeaveMinutes || 0), 0),
    abnormalCount: summaryRows.filter((row) => !["normal", "typhoon", "regionReview"].includes(row.status)).length
  };
}

function monthlyStatsHtml(stats) {
  if (!stats) {
    return `
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">出勤日數</div><div class="fw-bold">-</div></div></div>
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">應出勤</div><div class="fw-bold">-</div></div></div>
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">實際出勤</div><div class="fw-bold">-</div></div></div>
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">核准請假</div><div class="fw-bold">-</div></div></div>
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">認列合計</div><div class="fw-bold">-</div></div></div>
      <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">異常</div><div class="fw-bold">-</div></div></div>`;
  }
  return `
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">出勤日數</div><div class="fw-bold">${stats.days} 天</div></div></div>
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">應出勤</div><div class="fw-bold">${stats.expectedHours} 小時</div></div></div>
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">${stats.pendingCorrectionCount ? "已確認出勤" : "實際出勤"}</div><div class="fw-bold">${stats.workHours} 小時</div></div></div>
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">核准請假</div><div class="fw-bold">${stats.leaveHours} 小時</div></div></div>
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">認列合計</div><div class="fw-bold">${stats.creditedHours} 小時</div><div class="small muted">${stats.pendingCorrectionCount ? "已確認" : ""}不足 ${stats.shortageHours} 小時${stats.pendingCorrectionCount ? `；${stats.pendingCorrectionCount} 天待補登` : ""}</div></div></div>
    <div class="col-md-2"><div class="border rounded p-2"><div class="small muted">異常</div><div class="fw-bold">${stats.abnormalCount} 天</div><div class="small muted">遲到 ${stats.lateCount} 次 / 早退 ${stats.earlyLeaveCount} 次</div></div></div>`;
}

function bindCreateEmployeeForm() {
  const form = qs("#createEmployeeForm");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submitButton = qs("[data-create-employee]", form);
    const name = qs("#createEmployeeName").value.trim();
    const department = qs("#createEmployeeDepartment").value.trim();
    const email = qs("#createEmployeeEmail").value.trim();
    const password = qs("#createEmployeePassword").value;
    const workMode = qs("#createEmployeeWorkMode").value;
    const workRegion = qs("#createEmployeeWorkRegion").value;
    const startDate = qs("#createEmployeeStartDate").value;
    submitButton.disabled = true;

    try {
      const employeeNumber = parseEmployeeNumber(qs("#createEmployeeNumber").value);
      const account = { name, department, email, password, workMode, workRegion, startDate };
      if (employeeNumber !== null) account.employeeNumber = employeeNumber;
      const result = await callSecureFunction("createEmployeeAccount", account);
      if (employeeNumber !== null && result?.employeeNumber !== employeeNumber) {
        showToast(`已建立 ${name} 的員工帳號，請確認序號是否已儲存。`, "warning");
      } else {
        showToast(`已建立 ${name} 的員工帳號`, "success");
      }
      form.reset();
      await renderEmployees({ fromServer: true }).catch(() => {
        showToast("帳號已建立，請重新整理以載入最新員工清單。", "warning");
      });
    } catch (error) {
      showToast(`建立帳號失敗：${authErrorMessage(error)}`, "danger");
      submitButton.disabled = false;
    }
  });
}

function authErrorMessage(error) {
  const messages = {
    "auth/email-already-in-use": "這個 Email 已經有人使用。",
    "auth/invalid-email": "Email 格式不正確。",
    "auth/weak-password": "密碼強度不足，請至少輸入 8 個字元。",
    "functions/already-exists": "這個 Email 已經有人使用。"
  };
  return messages[error?.code] || error?.message || "請稍後再試。";
}

function openAttendancePrintView(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours = false) {
  const popup = window.open("", "_blank", "width=1200,height=820");
  if (!popup) {
    showToast("瀏覽器封鎖列印視窗，請允許彈出視窗後再試一次。", "warning");
    return;
  }
  popup.document.open();
  popup.document.write(attendancePrintHtml(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours));
  popup.document.close();
  popup.focus();
}

function openCompanyAttendancePrintView(users, allAttendanceRows, approvedLeaveRows, settings, period, correctDailyHours = false) {
  const printOrder = ({ employeeNumber }) =>
    Number.isSafeInteger(employeeNumber) && employeeNumber >= 0 ? employeeNumber : Infinity;
  const activeUsers = users
    .filter((user) => user.isActive !== false && user.attendanceRequired !== false)
    .sort((a, b) => printOrder(a) - printOrder(b)
      || String(a.department || "").localeCompare(String(b.department || ""), "zh-Hant")
      || String(a.name || a.email || "").localeCompare(String(b.name || b.email || ""), "zh-Hant"));
  if (!activeUsers.length) {
    showToast("沒有可列印的啟用員工。", "warning");
    return;
  }

  const sheets = activeUsers.map((user) => {
    const attendanceRows = allAttendanceRows.filter((row) => row.userId === user.id && isRowInPeriod(row, period));
    const userApprovedLeaves = approvedLeaveRows.filter((row) => row.userId === user.id);
    const summaryRows = buildAttendanceSummaryRows(attendanceRows, user, settings, userApprovedLeaves, period)
      .sort((a, b) => a.date.localeCompare(b.date));
    return { user, summaryRows, attendanceRows, approvedLeaves: userApprovedLeaves };
  });

  const popup = window.open("", "_blank", "width=1200,height=820");
  if (!popup) {
    showToast("瀏覽器封鎖列印視窗，請允許彈出視窗後再試一次。", "warning");
    return;
  }
  popup.document.open();
  popup.document.write(companyAttendancePrintHtml(sheets, settings, period, correctDailyHours));
  popup.document.close();
  popup.focus();
}

function attendancePrintHtml(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours = false) {
  const rows = buildAttendancePrintRows(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours);
  const totalWorkHours = correctDailyHours
    ? Number(rows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2))
    : Number(summaryRows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2));
  const totalLeaveHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.creditedLeaveHours || 0), 0).toFixed(2));
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <title>出勤紀錄 - ${escapeHtml(user.name || user.email || "")}</title>
  <style>
    @page { size: A4 landscape; margin: 6mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; background: #fff; color: #000; font-family: "Microsoft JhengHei", "Noto Sans TC", sans-serif; }
    .sheet { width: 285mm; min-height: 198mm; margin: 0 auto; padding: 1.5mm 0; }
    .topline { display: grid; grid-template-columns: 1.5fr .8fr 1fr; align-items: end; gap: 5mm; margin-bottom: 2mm; }
    .company { text-align: center; font-weight: 700; font-size: 14pt; letter-spacing: .06em; }
    .meta { font-size: 10pt; white-space: nowrap; }
    .meta strong { display: inline-block; min-width: 19mm; border-bottom: 1px solid #000; text-align: center; padding: 0 1mm; }
    .tables { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1.5px solid #000; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 7.4pt; line-height: 1.05; }
    .left-table { border-right: 1.5px solid #000; }
    th, td { border: 1px solid #000; text-align: center; vertical-align: middle; padding: .35mm .25mm; height: 7.8mm; overflow: hidden; }
    th { font-weight: 700; }
    thead th { height: 6.4mm; }
    .day { width: 5.5mm; font-size: 8pt; }
    .week { width: 5mm; font-size: 8pt; }
    .time { width: 10.2mm; }
    .hours { width: 7.5mm; }
    .leave-hours { width: 7.5mm; }
    .leave-type { width: 10mm; }
    .note { width: 14mm; font-size: 6.5pt; }
    .punch-time { white-space: pre-line; font-size: 6.8pt; line-height: 1.05; }
    .lunch-note { margin-top: 1.5mm; text-align: left; font-size: 8pt; }
    .rest-day td, .empty-day td { background: #aaa !important; }
    .empty-day td { color: transparent; }
    .summary-row td { height: 8mm; font-size: 9pt; background: #fff; }
    .print-actions { margin-top: 4mm; text-align: center; }
    .print-actions button { font: 15px "Microsoft JhengHei", sans-serif; padding: 8px 18px; }
    @media print {
      .print-actions { display: none; }
      .sheet { width: 285mm; padding: 0; }
    }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="topline">
      <div class="company">竣貿國際股份有限公司 出勤紀錄</div>
      <div class="meta">員工姓名：<strong>${escapeHtml(user.name || "")}</strong></div>
      <div class="meta">紀錄年月：<strong>${period.year - 1911}</strong> 年 <strong>${period.month}</strong> 月</div>
    </div>
    <div class="tables">
      ${attendancePrintTable(rows.slice(0, 16), "left-table", settings)}
      ${attendancePrintTable(rows.slice(16, 32), "", settings)}
      <table class="left-table"><tr class="summary-row"><td>出勤總時數統計</td><td>${totalWorkHours} 小時</td></tr></table>
      <table><tr class="summary-row"><td>請假總時數統計</td><td>${totalLeaveHours} 小時</td></tr></table>
    </div>
    <div class="lunch-note">${escapeHtml(printLunchSummary(settings))}</div>
    <div class="print-actions"><button onclick="window.print()">列印 / 另存 PDF</button></div>
  </div>
</body>
</html>`;
}

function companyAttendancePrintHtml(sheets, settings, period, correctDailyHours = false) {
  const sheetHtml = sheets.map(({ user, summaryRows, attendanceRows, approvedLeaves }) => {
    const rows = buildAttendancePrintRows(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours);
    const totalWorkHours = correctDailyHours
      ? Number(rows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2))
      : Number(summaryRows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2));
    const totalLeaveHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.creditedLeaveHours || 0), 0).toFixed(2));
    return `<section class="sheet">
      <div class="topline">
        <div class="company">竣貿國際股份有限公司 出勤紀錄</div>
        <div class="meta">員工姓名：<strong>${escapeHtml(user.name || "")}</strong></div>
        <div class="meta">紀錄年月：<strong>${period.year - 1911}</strong> 年 <strong>${period.month}</strong> 月</div>
      </div>
      <div class="tables">
        ${attendancePrintTable(rows.slice(0, 16), "left-table", settings)}
        ${attendancePrintTable(rows.slice(16, 32), "", settings)}
        <table class="left-table"><tr class="summary-row"><td>出勤總時數統計</td><td>${totalWorkHours} 小時</td></tr></table>
        <table><tr class="summary-row"><td>請假總時數統計</td><td>${totalLeaveHours} 小時</td></tr></table>
      </div>
      <div class="lunch-note">${escapeHtml(printLunchSummary(settings))}</div>
    </section>`;
  }).join("");

  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <title>${period.year}-${String(period.month).padStart(2, "0")} 全公司出勤紀錄改</title>
  <style>
    @page { size: A4 landscape; margin: 6mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; background: #fff; color: #000; font-family: "Microsoft JhengHei", "Noto Sans TC", sans-serif; }
    .sheet { width: 285mm; min-height: 198mm; margin: 0 auto; padding: 1.5mm 0; break-after: page; page-break-after: always; }
    .sheet:last-of-type { break-after: auto; page-break-after: auto; }
    .topline { display: grid; grid-template-columns: 1.5fr .8fr 1fr; align-items: end; gap: 5mm; margin-bottom: 2mm; }
    .company { text-align: center; font-weight: 700; font-size: 14pt; letter-spacing: .06em; }
    .meta { font-size: 10pt; white-space: nowrap; }
    .meta strong { display: inline-block; min-width: 19mm; border-bottom: 1px solid #000; text-align: center; padding: 0 1mm; }
    .tables { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1.5px solid #000; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 7.4pt; line-height: 1.05; }
    .left-table { border-right: 1.5px solid #000; }
    th, td { border: 1px solid #000; text-align: center; vertical-align: middle; padding: .35mm .25mm; height: 7.8mm; overflow: hidden; }
    th { font-weight: 700; }
    thead th { height: 6.4mm; }
    .day { width: 5.5mm; font-size: 8pt; }
    .week { width: 5mm; font-size: 8pt; }
    .time { width: 10.2mm; }
    .hours { width: 7.5mm; }
    .leave-hours { width: 7.5mm; }
    .leave-type { width: 10mm; }
    .note { width: 14mm; font-size: 6.5pt; }
    .punch-time { white-space: pre-line; font-size: 6.8pt; line-height: 1.05; }
    .lunch-note { margin-top: 1.5mm; text-align: left; font-size: 8pt; }
    .rest-day td, .empty-day td { background: #aaa !important; }
    .empty-day td { color: transparent; }
    .summary-row td { height: 8mm; font-size: 9pt; background: #fff; }
    .print-actions { position: sticky; top: 0; z-index: 2; padding: 10px; text-align: center; background: rgba(255, 255, 255, .94); border-bottom: 1px solid #ddd; }
    .print-actions button { font: 15px "Microsoft JhengHei", sans-serif; padding: 8px 18px; }
    @media print {
      .print-actions { display: none; }
      .sheet { width: 285mm; padding: 0; }
    }
  </style>
</head>
<body>
  <div class="print-actions"><button onclick="window.print()">列印全公司 / 另存 PDF</button></div>
  ${sheetHtml}
</body>
</html>`;
}

function attendancePrintTable(rows, className, settings) {
  return `<table class="${className}">
    <colgroup>
      <col class="day"><col class="week">
      <col class="time"><col class="time"><col class="time">
      <col class="time"><col class="time"><col class="time">
      <col class="hours"><col class="leave-hours"><col class="leave-type"><col class="note">
    </colgroup>
    <thead>
      <tr>
        <th colspan="2" rowspan="2">日期</th>
        <th colspan="3">上午出勤</th>
        <th colspan="3">下午出勤</th>
        <th rowspan="2">出勤<br>時數</th>
        <th rowspan="2">請假<br>時數</th>
        <th rowspan="2">假<br>別</th>
        <th rowspan="2">備註</th>
      </tr>
      <tr>
        <th>簽到</th><th>簽退</th><th>簽到</th>
        <th>簽退</th><th>簽到</th><th>簽退</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map((row) => attendancePrintRow(row, settings)).join("")}
    </tbody>
  </table>`;
}

function attendancePrintRow(row) {
  if (!row.day) {
    return `<tr class="empty-day"><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>`;
  }
  const className = row.isRestDay ? "rest-day" : "";
  return `<tr class="${className}">
    <td>${row.day}</td>
    <td>${row.weekday}</td>
    <td class="punch-time">${escapeHtml(row.morningIn1)}</td>
    <td class="punch-time">${escapeHtml(row.morningOut1)}</td>
    <td class="punch-time">${escapeHtml(row.morningIn2)}</td>
    <td class="punch-time">${escapeHtml(row.afternoonOut1)}</td>
    <td class="punch-time">${escapeHtml(row.afternoonIn1)}</td>
    <td class="punch-time">${escapeHtml(row.afternoonOut2)}</td>
    <td>${row.workHours || ""}</td>
    <td>${row.leaveHours || ""}</td>
    <td>${escapeHtml(row.leaveTypes)}</td>
    <td>${escapeHtml(row.note)}</td>
  </tr>`;
}

function buildAttendancePrintRows(user, summaryRows, attendanceRows, approvedLeaves, settings, period, correctDailyHours = false) {
  const summaryByDate = new Map(summaryRows.map((row) => [row.date, row]));
  const rowsByDate = new Map();
  attendanceRows.forEach((row) => {
    const date = row.date || dateKeyFromTimestamp(row.timestamp);
    if (!date) return;
    if (!rowsByDate.has(date)) rowsByDate.set(date, []);
    rowsByDate.get(date).push(row);
  });

  const daysInMonth = new Date(period.year, period.month, 0).getDate();
  const rows = [];
  for (let day = 1; day <= 32; day += 1) {
    if (day > daysInMonth) {
      rows.push({ day: "" });
      continue;
    }
    const date = `${period.year}-${String(period.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const weekday = weekdayShort(new Date(`${date}T00:00:00`));
    if (isBeforeStartDate(date, user.startDate)) {
      rows.push({ day, weekday, isRestDay: true, note: "到職前" });
      continue;
    }
    const summary = summaryByDate.get(date);
    const typhoonStatus = summary?.typhoonStatus || attendanceTyphoonStatus(date, user, settings);
    const canCorrectDailyHours = correctDailyHours && !summary?.pendingCorrection && !typhoonStatus;
    const dayLeaves = typhoonStatus ? [] : approvedLeaves.filter((item) => isLeaveOnDate(item, date));
    const leaveRanges = formatPrintLeaveRanges(dayLeaves, date);
    const isWorkTimeNotEnough = summary?.status === "workTimeNotEnough";
    const statusNote = !(canCorrectDailyHours && isWorkTimeNotEnough)
      ? attendanceReportStatusText(summary?.status || "normal", summary?.missingType, typhoonStatus)
      : "正常";
    const leaveHours = Number(summary?.creditedLeaveHours || 0);
    const originalWorkHours = Number(summary?.workHours || 0);
    const availableWorkHours = Math.max(0, Number(settings.standardHours || 8) - leaveHours);
    const correctedWorkHours = canCorrectDailyHours
      ? Math.min(originalWorkHours, availableWorkHours)
      : originalWorkHours;
    const workHours = canCorrectDailyHours && isWorkTimeNotEnough
      ? Math.min(Math.round(correctedWorkHours), availableWorkHours)
      : correctedWorkHours;
    rows.push({
      day,
      weekday,
      isRestDay: typhoonStatus === "typhoon" || isCompanyRestDay(date, settings),
      ...attendancePrintPunches(date, rowsByDate.get(date) || [], settings, {
        enabled: canCorrectDailyHours && user.workMode === "field",
        employeeId: user.id,
        workStart: summary?.workStart || settings.workStart || "09:00",
        workEnd: summary?.effectiveWorkEnd || summary?.workEnd || settings.workEnd || "18:00"
      }),
      workHours: workHours ? workHours.toFixed(2).replace(/\.00$/, "") : "",
      leaveHours: leaveHours ? leaveHours.toFixed(2).replace(/\.00$/, "") : "",
      leaveTypes: Array.from(new Set(dayLeaves.map((item) => leaveTypeLabel(item.leaveType)))).join("、"),
      note: [leaveRanges, statusNote === "正常" ? "" : statusNote].filter(Boolean).join(" / ")
    });
  }
  return [...rows.slice(0, 16), ...rows.slice(16, 32)];
}

function formatPrintLeaveRanges(leaves, date) {
  const dayStart = new Date(`${date}T00:00:00`);
  const dayEnd = new Date(`${date}T23:59:59`);
  return leaves
    .map((item) => {
      const start = timestampToDate(item.startTime);
      const end = timestampToDate(item.endTime);
      if (!start || !end) return "";
      const clippedStart = start < dayStart ? dayStart : start;
      const clippedEnd = end > dayEnd ? dayEnd : end;
      return `${printClockTime(clippedStart)}-${printClockTime(clippedEnd)}`;
    })
    .filter(Boolean)
    .join("; ");
}

function printClockTime(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function attendancePrintPunches(date, rows, settings, correction = {}) {
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const sequence = analyzeAttendanceSequence(rows);
  let ordered = [...rows]
    .map((row) => ({ ...row, punchTime: timestampToDate(row.timestamp), isFinalCheckOut: row === sequence.finalCheckOut }))
    .filter((row) => row.punchTime && !Number.isNaN(row.punchTime.getTime()))
    .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
  if (correction.enabled) {
    const firstCheckIn = ordered.find((row) => row.type === "checkIn");
    const lastCheckOut = ordered.find((row) => row.isFinalCheckOut);
    const windowMinutes = Number(settings.punchWindowMinutes || 13);
    ordered = ordered.map((row) => {
      const isBoundaryPunch = row === firstCheckIn || row === lastCheckOut;
      if (!isBoundaryPunch) return { ...row, displayTime: row.punchTime };
      const boundaryTime = timeToDate(
        date,
        row.type === "checkIn" ? correction.workStart : correction.workEnd
      );
      return {
        ...row,
        displayTime: correctionDisplayTime({
          employeeId: correction.employeeId,
          date,
          type: row.type,
          originalTime: row.punchTime,
          boundaryTime,
          windowMinutes
        })
      };
    });
  } else {
    ordered = ordered.map((row) => ({ ...row, displayTime: row.punchTime }));
  }
  const morningRows = ordered.filter((row) => row.punchTime < lunchEnd);
  const afternoonRows = ordered.filter((row) => row.punchTime >= lunchEnd);
  const timesByType = (list, type, index) => {
    const times = list
      .filter((row) => row.type === type)
      .map((row) => printTime(row.displayTime));
    if (index === null) return times.join("\n");
    if (index === 0) return times[0] || "";
    return times.slice(index).join("\n");
  };
  const afternoonCheckOuts = afternoonRows
    .filter((row) => row.type === "checkOut");
  const finalAfternoonOut = printTime(afternoonCheckOuts.find((row) => row.isFinalCheckOut)?.displayTime);
  const midAfternoonOuts = afternoonCheckOuts.filter((row) => !row.isFinalCheckOut)
    .map((row) => printTime(row.displayTime)).join("\n");
  return {
    morningIn1: timesByType(morningRows, "checkIn", 0),
    morningOut1: timesByType(morningRows, "checkOut", null),
    morningIn2: timesByType(morningRows, "checkIn", 1),
    afternoonOut1: midAfternoonOuts,
    afternoonIn1: timesByType(afternoonRows, "checkIn", null),
    afternoonOut2: finalAfternoonOut
  };
}

function printTime(value) {
  return value ? fmtTime(value) : "";
}

function printLunchLabel(settings) {
  const start = settings.lunchStart || "12:00";
  const end = settings.lunchEnd || "13:00";
  return `${start}\n${end}`;
}

function printLunchSummary(settings) {
  const start = settings.lunchStart || "12:00";
  const end = settings.lunchEnd || "13:00";
  return `休息時間：${start} - ${end}`;
}

function weekdayShort(date) {
  return ["日", "一", "二", "三", "四", "五", "六"][date.getDay()];
}

function downloadAttendanceCsv(summaryRows, user, period) {
  const headers = ["日期", "員工", "部門", "班別", "簽到", "簽退", "工時", "遲到分鐘", "早退分鐘", "狀態"];
  const rows = summaryRows.map((row) => [
    row.date,
    spreadsheetSafeText(row.userName),
    spreadsheetSafeText(row.department),
    row.shiftName,
    row.checkInText,
    row.checkOutText,
    row.workHours,
    row.lateMinutes || 0,
    row.earlyLeaveMinutes || 0,
    attendanceReportStatusText(row.status, row.missingType, row.typhoonStatus)
  ]);
  const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${period.year}-${String(period.month).padStart(2, "0")}_${user.name || user.email || "attendance"}_出缺勤月報.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function downloadCompanyAttendanceWorkbook(users, allAttendanceRows, approvedLeaveRows, settings, period) {
  const activeUsers = users
    .filter((user) => user.isActive !== false && user.attendanceRequired !== false)
    .sort((a, b) => String(a.department || "").localeCompare(String(b.department || ""), "zh-Hant")
      || String(a.name || a.email || "").localeCompare(String(b.name || b.email || ""), "zh-Hant"));
  if (!activeUsers.length) {
    showToast("沒有可匯出的啟用員工。", "warning");
    return;
  }

  const sheets = activeUsers.map((user) => {
    const attendanceRows = allAttendanceRows.filter((row) => row.userId === user.id && isRowInPeriod(row, period));
    const userApprovedLeaves = approvedLeaveRows.filter((row) => row.userId === user.id);
    const rows = buildAttendanceSummaryRows(attendanceRows, user, settings, userApprovedLeaves, period)
      .sort((a, b) => a.date.localeCompare(b.date));
    const printRows = buildAttendancePrintRows(user, rows, attendanceRows, userApprovedLeaves, settings, period);
    return { user, summaryRows: rows, printRows };
  });

  const workbook = companyAttendanceWorkbookXml(sheets, settings, period);
  const blob = new Blob([workbook], { type: "application/vnd.ms-excel;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${period.year}-${String(period.month).padStart(2, "0")}_全公司出勤紀錄.xls`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function companyAttendanceWorkbookXml(sheets, settings, period) {
  const usedSheetNames = new Set();
  const worksheets = sheets.map(({ user, summaryRows, printRows }) => {
    const name = uniqueExcelSheetName(user.name || user.email || user.id || "員工", usedSheetNames);
    return excelAttendancePrintWorksheetXml(name, user, summaryRows, printRows, settings, period);
  }).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:o="urn:schemas-microsoft-com:office:office"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles>
    <Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Center"/><Font ss:FontName="Microsoft JhengHei" ss:Size="10"/></Style>
    <Style ss:ID="Title"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Font ss:FontName="Microsoft JhengHei" ss:Bold="1" ss:Size="16"/></Style>
    <Style ss:ID="Meta"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Font ss:FontName="Microsoft JhengHei" ss:Size="11"/></Style>
    <Style ss:ID="Header"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Font ss:FontName="Microsoft JhengHei" ss:Bold="1" ss:Size="10"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>
    <Style ss:ID="Cell"><Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>
    <Style ss:ID="Rest"><Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/><Interior ss:Color="#A6A6A6" ss:Pattern="Solid"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/></Borders></Style>
    <Style ss:ID="Summary"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Font ss:FontName="Microsoft JhengHei" ss:Size="11"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="2"/><Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="2"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="2"/><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="2"/></Borders></Style>
  </Styles>
  ${worksheets}
</Workbook>`;
}

function excelAttendancePrintWorksheetXml(name, user, summaryRows, printRows, settings, period) {
  const leftRows = printRows.slice(0, 16);
  const rightRows = printRows.slice(16, 32);
  const totalWorkHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.workHours || 0), 0).toFixed(2));
  const totalLeaveHours = Number(summaryRows.reduce((sum, row) => sum + Number(row.creditedLeaveHours || 0), 0).toFixed(2));
  const tableRows = leftRows.map((left, index) => excelAttendancePrintRow(left, rightRows[index]));
  const rows = [
    [
      { value: "竣貿國際股份有限公司 出勤紀錄", style: "Title", mergeAcross: 9 },
      { value: `員工姓名：${user.name || ""}`, style: "Meta", mergeAcross: 3 },
      { value: `紀錄年月：${period.year - 1911} 年 ${period.month} 月`, style: "Meta", mergeAcross: 9 }
    ],
    [],
    ...excelAttendanceHeaderRows(),
    ...tableRows,
    [
      { value: "出勤總時數統計", style: "Summary", mergeAcross: 5 },
      { value: `${totalWorkHours} 小時`, style: "Summary", mergeAcross: 5 },
      { value: "請假總時數統計", style: "Summary", mergeAcross: 5 },
      { value: `${totalLeaveHours} 小時`, style: "Summary", mergeAcross: 5 }
    ],
    [{ value: printLunchSummary(settings), style: "Meta", mergeAcross: 23 }]
  ];

  return `
  <Worksheet ss:Name="${xmlEscape(name)}">
    <Table ss:ExpandedColumnCount="24">
      ${excelAttendanceColumnsXml()}
      ${rows.map((row) => excelRowXml(row)).join("")}
    </Table>
  </Worksheet>`;
}

function excelAttendanceColumnsXml() {
  const widths = [28, 26, 58, 58, 58, 58, 58, 58, 42, 42, 54, 78];
  return [...widths, ...widths]
    .map((width) => `<Column ss:Width="${width}"/>`)
    .join("");
}

function excelAttendanceHeaderRows() {
  const side = [
    { value: "日期", style: "Header", mergeAcross: 1 },
    { value: "上午出勤", style: "Header", mergeAcross: 2 },
    { value: "下午出勤", style: "Header", mergeAcross: 2 },
    { value: "出勤\n時數", style: "Header" },
    { value: "請假\n時數", style: "Header" },
    { value: "假\n別", style: "Header" },
    { value: "備註", style: "Header" }
  ];
  const sub = [
    { value: "", style: "Header" },
    { value: "", style: "Header" },
    { value: "簽到", style: "Header" },
    { value: "簽退", style: "Header" },
    { value: "簽到", style: "Header" },
    { value: "簽退", style: "Header" },
    { value: "簽到", style: "Header" },
    { value: "簽退", style: "Header" },
    { value: "", style: "Header" },
    { value: "", style: "Header" },
    { value: "", style: "Header" },
    { value: "", style: "Header" }
  ];
  return [[...side, ...side], [...sub, ...sub]];
}

function excelAttendancePrintRow(left, right) {
  return [...excelAttendancePrintSide(left), ...excelAttendancePrintSide(right)];
}

function excelAttendancePrintSide(row) {
  const style = !row.day || row.isRestDay ? "Rest" : "Cell";
  if (!row.day) return Array.from({ length: 12 }, () => ({ value: "", style }));
  return [
    row.day,
    row.weekday,
    row.morningIn1,
    row.morningOut1,
    row.morningIn2,
    row.afternoonOut1,
    row.afternoonIn1,
    row.afternoonOut2,
    row.workHours || "",
    row.leaveHours || "",
    row.leaveTypes || "",
    row.note || ""
  ].map((value) => ({ value, style }));
}

function excelRowXml(row) {
  return `<Row>${row.map((cell) => excelCellXml(cell)).join("")}</Row>`;
}

function excelCellXml(cell) {
  const data = typeof cell === "object" && cell !== null ? cell : { value: cell };
  const value = data.value ?? "";
  const isNumber = typeof value === "number" && Number.isFinite(value);
  const style = data.style ? ` ss:StyleID="${data.style}"` : "";
  const mergeAcross = data.mergeAcross ? ` ss:MergeAcross="${data.mergeAcross}"` : "";
  return `<Cell${style}${mergeAcross}><Data ss:Type="${isNumber ? "Number" : "String"}">${xmlEscape(value)}</Data></Cell>`;
}

function uniqueExcelSheetName(value, usedSheetNames) {
  const base = String(value)
    .replace(/[\\/?*[\]:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31) || "員工";
  let name = base;
  let index = 2;
  while (usedSheetNames.has(name)) {
    const suffix = ` ${index}`;
    name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    index += 1;
  }
  usedSheetNames.add(name);
  return name;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

function csvCell(value) {
  return `"${String(value ?? "").replaceAll("\"", "\"\"")}"`;
}

function summaryStatusText(status, missingType = "") {
  if (status === "incomplete" && missingType === "checkOut") return "漏簽退（待補登）";
  const labels = {
    normal: "正常",
    late: "遲到",
    earlyLeave: "早退",
    workTimeNotEnough: "工時不足",
    missing: "未打卡",
    incomplete: "資料不完整",
    typhoon: "分區颱風假",
    regionReview: "地區未設定，需個別確認"
  };
  return labels[status] || status || "-";
}

function attendanceReportStatusText(status, missingType, typhoonStatus) {
  if (!typhoonStatus) return summaryStatusText(status, missingType);
  const label = summaryStatusText(typhoonStatus);
  return status === "incomplete" ? `${label} / ${summaryStatusText(status, missingType)}` : label;
}

function attendanceTyphoonStatus(date, user, settings) {
  const rows = settings.typhoonDays;
  if (!Array.isArray(rows) || !rows.length) return "";
  if (findTyphoonDay(date, rows, user.workRegion)) return "typhoon";
  if (!normalizeWorkRegion(user.workRegion) && !isCompanyRestDay(date, settings) && rows.some((item) => item?.date === date)) {
    return "regionReview";
  }
  return "";
}

function buildAttendanceSummaryRows(attendanceRows, user, settings, approvedLeaves = [], period = null) {
  const groups = new Map();
  attendanceRows.forEach((row) => {
    const date = row.date || dateKeyFromTimestamp(row.timestamp);
    if (!date || isBeforeStartDate(date, user.startDate)) return;
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(row);
  });

  if (period && user.attendanceRequired !== false) {
    attendanceSummaryDates(period, user, settings).forEach((date) => {
      if (!groups.has(date)) groups.set(date, []);
    });
  }

  return Array.from(groups.entries())
    .sort(([dateA], [dateB]) => dateB.localeCompare(dateA))
    .map(([date, rows]) => {
      const sequence = analyzeAttendanceSequence(rows);
      const ordered = sequence.orderedRows;
      const firstIn = sequence.firstCheckIn;
      const lastOut = sequence.finalCheckOut;
      const source = firstIn || lastOut || ordered[0] || {};
      const shift = resolveReportShift(source, user, settings);
      const checkInDate = firstIn ? timestampToDate(firstIn.timestamp) : null;
      const checkOutDate = lastOut ? timestampToDate(lastOut.timestamp) : null;
      const typhoonStatus = attendanceTyphoonStatus(date, user, settings);
      const dayLeaves = typhoonStatus ? [] : approvedLeaves.filter((item) => isLeaveOnDate(item, date));
      const expectedHours = typhoonStatus ? 0 : scheduledWorkHours(date, shift, settings);
      const creditedLeaveHours = typhoonStatus ? 0 : calculateReportApprovedLeaveWorkHours(date, dayLeaves, shift, settings);
      const workHours = calculateReportWorkHours(date, ordered, settings, dayLeaves);
      const lateMinutes = !typhoonStatus && checkInDate ? calculateAdjustedLateMinutes(date, checkInDate, shift, settings, dayLeaves) : 0;
      const earlyLeaveMinutes = !typhoonStatus && checkOutDate ? calculateAdjustedEarlyLeaveMinutes(date, checkOutDate, shift, settings, dayLeaves) : 0;
      const punchStatus = resolveReportStatus(firstIn, lastOut, workHours + creditedLeaveHours, lateMinutes, earlyLeaveMinutes, expectedHours);
      const status = typhoonStatus && punchStatus !== "incomplete" ? typhoonStatus : punchStatus;
      const missingType = !firstIn && (!typhoonStatus || lastOut) ? "checkIn" : (sequence.hasOpenCheckIn ? "checkOut" : "");

      return {
        date,
        userId: user.id,
        userName: source.userName || user.name || "-",
        department: source.department || user.department || "-",
        role: user.role || "employee",
        shiftId: shift.id || source.shiftId || user.defaultShiftId || "default",
        shiftName: shift.name || source.shiftName || "-",
        workStart: shift.workStart || settings.workStart || "09:00",
        workEnd: shift.workEnd || settings.workEnd || "18:00",
        effectiveWorkEnd: effectiveWorkEndTime(date, shift, settings),
        expectedHours,
        checkInText: checkInDate ? fmtTime(checkInDate) : "-",
        checkOutText: checkOutDate ? fmtTime(checkOutDate) : "-",
        missingType,
        pendingCorrection: sequence.hasOpenCheckIn,
        workHours,
        creditedLeaveHours,
        lateMinutes,
        earlyLeaveMinutes,
        typhoonStatus,
        status
      };
    });
}

function attendanceSummaryDates(period, user, settings) {
  const today = todayKey();
  const dates = [];
  const daysInMonth = new Date(period.year, period.month, 0).getDate();
  for (let day = 1; day <= daysInMonth; day += 1) {
    const date = new Date(period.year, period.month - 1, day);
    const dateKey = localDateKey(date);
    if (isBeforeStartDate(dateKey, user.startDate)) continue;
    if (attendanceTyphoonStatus(dateKey, user, settings) || (dateKey <= today && !isCompanyRestDay(dateKey, settings))) dates.push(dateKey);
  }
  return dates;
}

function localDateKey(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function resolveReportShift(row, user, settings) {
  const shifts = normalizeWorkShifts(settings);
  const id = row.shiftId || user.defaultShiftId;
  const shift = shifts.find((item) => item.id === id);
  if (shift) return shift;
  return {
    id: row.shiftId || "default",
    name: row.shiftName || settings.shiftName || "預設班別",
    workStart: row.workStart || settings.workStart || "09:00",
    workEnd: row.workEnd || settings.workEnd || "18:00"
  };
}

function calculateReportWorkHours(date, orderedRows, settings, approvedLeaves = []) {
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const pairedRanges = attendanceWorkRanges(orderedRows);
  const minutes = pairedRanges.reduce((sum, range) => {
    const lunchMinutes = overlapMinutes(range.start, range.end, lunchStart, lunchEnd);
    const leaveMinutes = approvedLeaves.reduce((leaveSum, item) => {
      return leaveSum + workMinutesInRange(range.start, range.end, timestampToDate(item.startTime), timestampToDate(item.endTime), lunchStart, lunchEnd);
    }, 0);
    return sum + Math.max(0, overlapMinutes(range.start, range.end, range.start, range.end) - lunchMinutes - leaveMinutes);
  }, 0);
  return Number((minutes / 60).toFixed(2));
}

function attendanceWorkRanges(orderedRows) {
  return analyzeAttendanceSequence(orderedRows).workRanges;
}

function attendanceRecordStatusForReport(row, user, settings, approvedLeaves, sequence) {
  const at = timestampToDate(row.timestamp);
  const date = row.date || dateKeyFromTimestamp(row.timestamp);
  if (!date || Number.isNaN(at.getTime())) return row.status || "normal";
  if (attendanceTyphoonStatus(date, user, settings)) return "normal";
  if (sequence && row.type === "checkIn" && row !== sequence.firstCheckIn) return "normal";
  if (sequence && row.type === "checkOut" && row !== sequence.finalCheckOut) return "normal";
  const shift = resolveReportShift(row, user, settings);
  const dayLeaves = approvedLeaves.filter((item) => isLeaveOnDate(item, date));
  if (row.type === "checkIn") {
    return calculateAdjustedLateMinutes(date, at, shift, settings, dayLeaves) > 0 ? "late" : "normal";
  }
  if (row.type === "checkOut") {
    return calculateAdjustedEarlyLeaveMinutes(date, at, shift, settings, dayLeaves) > 0 ? "earlyLeave" : "normal";
  }
  return row.status || "normal";
}

function calculateAdjustedLateMinutes(date, checkInDate, shift, settings, approvedLeaves) {
  const expected = timeToDate(date, shift.workStart || settings.workStart || "09:00");
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const rawLateMinutes = workMinutesInRange(expected, checkInDate, expected, checkInDate, lunchStart, lunchEnd)
    - Number(settings.lateGraceMinutes || 0);
  if (rawLateMinutes <= 0) return 0;
  const leaveMinutes = approvedLeaves.reduce((sum, item) => sum + workMinutesInRange(
    expected,
    checkInDate,
    timestampToDate(item.startTime),
    timestampToDate(item.endTime),
    lunchStart,
    lunchEnd
  ), 0);
  return Math.max(0, rawLateMinutes - leaveMinutes);
}

function calculateAdjustedEarlyLeaveMinutes(date, checkOutDate, shift, settings, approvedLeaves) {
  const expected = timeToDate(date, effectiveWorkEndTime(date, shift, settings));
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const rawEarlyLeaveMinutes = workMinutesInRange(checkOutDate, expected, checkOutDate, expected, lunchStart, lunchEnd);
  if (rawEarlyLeaveMinutes <= 0) return 0;
  const leaveMinutes = approvedLeaves.reduce((sum, item) => sum + workMinutesInRange(
    checkOutDate,
    expected,
    timestampToDate(item.startTime),
    timestampToDate(item.endTime),
    lunchStart,
    lunchEnd
  ), 0);
  return Math.max(0, rawEarlyLeaveMinutes - leaveMinutes);
}

function calculateReportApprovedLeaveWorkHours(date, approvedLeaves, shift, settings) {
  const workStart = timeToDate(date, shift.workStart || settings.workStart || "09:00");
  const workEnd = timeToDate(date, effectiveWorkEndTime(date, shift, settings));
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const minutes = approvedLeaves.reduce((sum, item) => {
    return sum + workMinutesInRange(workStart, workEnd, timestampToDate(item.startTime), timestampToDate(item.endTime), lunchStart, lunchEnd);
  }, 0);
  return minutes / 60;
}

function effectiveWorkEndTime(date, shift, settings) {
  const shiftEnd = shift.workEnd || settings.workEnd || "18:00";
  const closure = specialClosureForDate(date, settings);
  if (!closure?.closeTime) return shiftEnd;
  return timeToMinutes(closure.closeTime) < timeToMinutes(shiftEnd) ? closure.closeTime : shiftEnd;
}

function scheduledWorkHours(date, shift, settings) {
  const workStart = timeToDate(date, shift.workStart || settings.workStart || "09:00");
  const workEnd = timeToDate(date, effectiveWorkEndTime(date, shift, settings));
  const lunchStart = timeToDate(date, settings.lunchStart || "12:00");
  const lunchEnd = timeToDate(date, settings.lunchEnd || "13:00");
  const lunchOverlap = Math.max(0, Math.min(workEnd, lunchEnd) - Math.max(workStart, lunchStart)) / 36e5;
  return Number(Math.max(0, hoursBetween(workStart, workEnd) - lunchOverlap).toFixed(2));
}

function specialClosureForDate(date, settings) {
  return findSpecialClosure(date, settings.specialClosureDates);
}

function workMinutesInRange(start, end, blockStart, blockEnd, lunchStart, lunchEnd) {
  if (!start || !end || !blockStart || !blockEnd || end <= start || blockEnd <= blockStart) return 0;
  if ([start, end, blockStart, blockEnd, lunchStart, lunchEnd].some((date) => Number.isNaN(date.getTime()))) return 0;
  const minutes = overlapMinutes(start, end, blockStart, blockEnd);
  const lunchRangeStart = new Date(Math.max(start.getTime(), lunchStart.getTime()));
  const lunchRangeEnd = new Date(Math.min(end.getTime(), lunchEnd.getTime()));
  const lunchMinutes = lunchRangeEnd > lunchRangeStart
    ? overlapMinutes(lunchRangeStart, lunchRangeEnd, blockStart, blockEnd)
    : 0;
  return Math.max(0, minutes - lunchMinutes);
}

function overlapMinutes(start, end, blockStart, blockEnd) {
  const from = Math.max(start.getTime(), blockStart.getTime());
  const to = Math.min(end.getTime(), blockEnd.getTime());
  return Math.max(0, Math.ceil((to - from) / 60000));
}

function isLeaveOnDate(item, date) {
  const dayStart = new Date(`${date}T00:00:00`);
  const dayEnd = new Date(`${date}T23:59:59`);
  return timestampToDate(item.startTime) <= dayEnd && timestampToDate(item.endTime) >= dayStart;
}

function resolveReportStatus(firstIn, lastOut, creditedHours, lateMinutes, earlyLeaveMinutes, expectedHours) {
  const requiredHours = Number(expectedHours || 0);
  if (!firstIn && !lastOut && creditedHours >= requiredHours) return "normal";
  if (!firstIn && !lastOut) return "missing";
  if (!firstIn || !lastOut) return "incomplete";
  if (lateMinutes > 0) return "late";
  if (earlyLeaveMinutes > 0) return "earlyLeave";
  if (creditedHours < requiredHours) return "workTimeNotEnough";
  return "normal";
}

function summaryStatusBadge(row) {
  if (row.status === "missing") return `<span class="badge text-bg-danger">未打卡</span>`;
  if (row.status === "typhoon") return `<span class="badge text-bg-info">分區颱風假</span>`;
  if (row.status === "regionReview") return `<span class="badge text-bg-warning">地區未設定，需個別確認</span>`;
  if (row.status === "incomplete" && row.missingType === "checkOut") return `<span class="badge text-bg-warning">${summaryStatusText(row.status, row.missingType)}</span>`;
  if (row.status === "incomplete") return `<span class="badge text-bg-secondary">資料不完整</span>`;
  return badge(row.status);
}

function manualPunchActionHtml(row) {
  if (!row.missingType) return "-";
  if (adminProfile.role !== "admin") return `<span class="small muted">需管理員</span>`;
  const label = row.missingType === "checkIn" ? "補簽到" : "補簽退";
  return `<button class="btn btn-sm btn-outline-primary" data-manual-punch data-user-id="${row.userId}" data-date="${row.date}" data-type="${row.missingType}">${label}</button>`;
}

async function createManualAttendanceRecord(dataset, usersById, settings) {
  if (adminProfile.role !== "admin") {
    showToast("只有管理員可以補登打卡。", "warning");
    return;
  }

  const user = usersById[dataset.userId];
  if (!user) {
    showToast("找不到員工資料，無法補登。", "danger");
    return;
  }

  const shift = resolveReportShift({}, user, settings);
  const type = dataset.type;
  const date = dataset.date;
  const defaultTime = type === "checkIn" ? shift.workStart : "";
  const typeLabel = type === "checkIn" ? "簽到" : "簽退";
  const correction = await requestManualAttendanceCorrection({
    userName: user.name || user.email || user.id, date, type, defaultTime
  });
  if (!correction || !validManualAttendanceInput(correction.time, correction.reason)) return;
  const { time, reason } = correction;

  try {
    await callSecureFunction("createManualCorrection", {
      userId: user.id,
      date,
      type,
      time,
      reason: reason.trim()
    });
  } catch (error) {
    showToast(`補登失敗：${error.message}`, "danger");
    return;
  }
  showToast(`${user.name || user.email} ${date} 已補登${typeLabel}`, "success");
  await refreshAttendancePage();
}

function timestampToDate(value) {
  if (!value) return null;
  if (value.toDate) return value.toDate();
  return new Date(value);
}

function dateKeyFromTimestamp(value) {
  const date = timestampToDate(value);
  if (!date || Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

async function renderRequests(collectionName) {
  const isLeave = collectionName === "leaveRequests";
  const [snap, usersSnap, workSettings] = await Promise.all([
    getReviewerDocs(collectionName),
    getReviewerDocs("users"),
    getWorkSettings()
  ]);
  const users = usersSnap.docs.map((item) => ({ id: item.id, ...item.data() }));
  const usersById = Object.fromEntries(users.map((user) => [user.id, user]));
  const requests = snap.docs
    .map((item) => ({ ...item.data(), id: item.id }))
    .filter((item) => requestVisibleToReviewer(item, usersById))
    .sort((a, b) => requestStatusRank(a.status) - requestStatusRank(b.status)
      || toMillis(b.createdAt) - toMillis(a.createdAt));
  const statusCounts = requests.reduce((counts, request) => {
    counts[request.status] = (counts[request.status] || 0) + 1;
    return counts;
  }, {});
  const requestMonths = Array.from(new Set(requests
    .map((request) => dateKeyFromTimestamp(request.startTime).slice(0, 7))
    .filter(Boolean)))
    .sort()
    .reverse();
  content.innerHTML = `
    <div class="request-summary-grid mb-3" aria-label="申請案件摘要">
      ${requestSummaryCard("待審核", statusCounts.pending || 0, "pending")}
      ${requestSummaryCard("已核准", statusCounts.approved || 0, "approved")}
      ${requestSummaryCard("已駁回", statusCounts.rejected || 0, "rejected")}
      ${requestSummaryCard("已無效", statusCounts.voided || 0, "voided")}
    </div>
    <div class="panel p-3 request-review-panel">
      <div class="request-toolbar mb-3">
        <div>
          <h2 class="h5 mb-1">${isLeave ? "請假申請紀錄" : "加班申請紀錄"}</h2>
          <div class="muted small">待審案件優先排列，方便快速處理</div>
        </div>
        <div class="request-filter-controls">
          <label class="visually-hidden" for="requestStatusFilter">狀態篩選</label>
          <select class="form-select form-select-sm" id="requestStatusFilter">
            <option value="all">全部狀態</option>
            <option value="pending">待審核</option>
            <option value="approved">已核准</option>
            <option value="rejected">已駁回</option>
            <option value="voided">已無效</option>
          </select>
          <label class="visually-hidden" for="requestMonthFilter">月份篩選</label>
          <select class="form-select form-select-sm" id="requestMonthFilter">
            <option value="all">全部月份</option>
            ${requestMonths.map((monthKey) => `<option value="${monthKey}">${requestMonthLabel(monthKey)}</option>`).join("")}
          </select>
          <label class="visually-hidden" for="requestSearchInput">搜尋申請</label>
          <input class="form-control form-control-sm" id="requestSearchInput" type="search" placeholder="搜尋單號、姓名、部門或原因">
          <button type="button" class="btn btn-sm btn-outline-primary text-nowrap request-monthly-print"
            id="${isLeave ? "printMonthlyLeave" : "printMonthlyOvertime"}"
            title="依員工序號列印整月已核准${isLeave ? "假單" : "加班單"}，未選月份時使用本月">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" class="me-1 align-text-bottom">
              <path d="M6 9V3h12v6M6 18H3V9h18v9h-3M6 14h12v7H6zM17 11.5h2"/>
            </svg>${isLeave ? "列印當月假單" : "列印當月加班單"}</button>
        </div>
      </div>
      <div class="request-sortbar mb-3" aria-label="案件排序方式">
        <div class="request-sort-copy">
          <span class="small fw-bold">排序方式</span>
          <span class="small muted">調整案件顯示順序</span>
        </div>
        <label class="visually-hidden" for="requestSortSelect">選擇案件排序方式</label>
        <select class="form-select form-select-sm request-sort-select" id="requestSortSelect">
          <option value="priority">待審案件優先</option>
          <option value="startAsc">假期近到遠</option>
          <option value="startDesc">假期遠到近</option>
        </select>
        <div class="btn-group btn-group-sm request-sort-buttons" role="group" aria-label="選擇案件排序方式">
          <button class="btn btn-primary" type="button" data-request-sort="priority" aria-pressed="true">待審優先</button>
          <button class="btn btn-outline-primary" type="button" data-request-sort="startAsc" aria-pressed="false">假期近到遠</button>
          <button class="btn btn-outline-primary" type="button" data-request-sort="startDesc" aria-pressed="false">假期遠到近</button>
        </div>
      </div>
      <div class="d-flex justify-content-between align-items-center gap-2 mb-2">
        <span class="muted small" id="requestResultCount">共 ${requests.length} 筆</span>
        <span class="request-pending-hint small">待審案件以黃色標示</span>
      </div>
      <div class="table-responsive request-table-wrap"><table class="table align-middle mb-0 request-table">
        <thead><tr><th>申請人</th><th>類型</th><th>時間</th><th>時數</th>${isLeave ? "<th>職務代理人</th>" : "<th>地點</th>"}<th>原因</th><th>狀態</th><th></th></tr></thead>
        <tbody>${requests.length ? requests.map((row) => {
          const type = isLeave ? leaveTypeLabel(row.leaveType) : (row.convertToCompTime ? "加班轉補休" : "加班費");
          const workRegion = normalizeWorkRegion(usersById[row.userId]?.workRegion);
          const firstDay = dateKeyFromTimestamp(row.startTime);
          const lastDay = dateKeyFromTimestamp(row.endTime);
          const typhoonDays = isLeave && Array.isArray(workSettings.typhoonDays)
            ? workSettings.typhoonDays.filter((day) => day?.date >= firstDay && day.date <= lastDay)
            : [];
          const affectedDays = typhoonDays.filter((day) => Array.isArray(day.regions) && day.regions.includes(workRegion));
          const refundedHours = (Array.isArray(row.typhoonRefunds) ? row.typhoonRefunds : [])
            .reduce((total, refund) => total + (Number(refund.hours) || 0), 0);
          const needsRegion = !workRegion && typhoonDays.length > 0 && ["approved", "pending"].includes(row.status);
          const calculatedHours = isLeave ? Number(row.hours) : calculateDailyOvertimeHours(
            timestampToDate(row.startTime),
            timestampToDate(row.endTime),
            workSettings.lunchStart || "12:00",
            workSettings.lunchEnd || "13:00"
          );
          const hoursMismatch = !isLeave && Math.abs(calculatedHours - Number(row.hours)) > 0.001;
          const primaryActions = [];
          if (row.status === "pending") {
            primaryActions.push(`<div class="btn-group btn-group-sm"><button class="btn btn-success" data-approve>核准</button><button class="btn btn-outline-danger" data-reject>駁回</button></div>`);
          } else if (row.status === "approved") {
            if (!isLeave && hoursMismatch) {
              primaryActions.push(`<button class="btn btn-sm btn-outline-primary" data-recalculate-overtime="${escapeHtml(row.id)}">修正為 ${calculatedHours} 小時</button>`);
            }
            if (adminProfile.role === "admin") {
              if (isLeave && ["annual", "compensatory"].includes(row.leaveType) && (affectedDays.length || refundedHours)) {
                primaryActions.push(`<button class="btn btn-sm btn-outline-primary" type="button" data-typhoon-leave-refund="${escapeHtml(row.id)}">颱風假退回</button>`);
              }
              primaryActions.push(`<button class="btn btn-sm btn-outline-danger" data-void-${isLeave ? "leave" : "overtime"}="${escapeHtml(row.id)}">無效</button>`);
            }
          }
          const primaryAction = primaryActions.join("");
          const printAction = isLeave
            ? `<a class="btn btn-sm btn-outline-secondary" href="leave-print.html?id=${encodeURIComponent(row.id)}" target="_blank" rel="noopener">列印</a>`
            : `<a class="btn btn-sm btn-outline-secondary" href="overtime-print.html?id=${encodeURIComponent(row.id)}" target="_blank" rel="noopener">列印</a>`;
          const searchText = [row.id, row.userName, row.department, type, row.proxyUserName, row.location, row.reason]
            .filter(Boolean).join(" ").toLocaleLowerCase("zh-TW");
          return `<tr class="request-row ${row.status === "pending" ? "request-row-pending" : ""}" data-request-row data-request-status="${escapeHtml(row.status || "")}" data-request-month="${dateKeyFromTimestamp(row.startTime).slice(0, 7)}" data-request-search="${escapeHtml(searchText)}" data-request-start="${toMillis(row.startTime)}" data-request-created="${toMillis(row.createdAt)}" data-id="${escapeHtml(row.id)}" data-user-id="${escapeHtml(row.userId || "")}" data-hours="${calculatedHours}" data-kind="${escapeHtml(row.leaveType || "")}" data-comp="${row.convertToCompTime ? "1" : "0"}">
            <td data-label="申請人"><strong>${escapeHtml(row.userName || "-")}</strong><br><span class="muted small">${escapeHtml(row.department || "未設定部門")}</span></td>
            <td data-label="類型"><span class="request-type">${escapeHtml(type)}</span></td>
            <td data-label="時間" class="request-time"><time>${fmtDateTime(row.startTime)}</time><span class="request-time-arrow">至</span><time>${fmtDateTime(row.endTime)}</time></td>
            <td data-label="時數"><strong>${calculatedHours}</strong><span class="small muted"> 小時</span>${hoursMismatch ? `<div class="small text-warning">原記錄 ${row.hours}</div>` : ""}${refundedHours ? `<div class="small text-success">颱風假已退回 ${Number(refundedHours.toFixed(2))} 小時</div>` : ""}</td>
            ${isLeave ? `<td data-label="職務代理人">${escapeHtml(row.proxyUserName || "-")}</td>` : `<td data-label="地點">${escapeHtml(row.location || "-")}</td>`}
            <td data-label="原因" class="request-reason">${escapeHtml(row.reason || "-")}</td>
            <td data-label="狀態">${badge(row.status)}${needsRegion ? `<div class="small text-warning-emphasis mt-1">颱風假地區待確認</div>` : ""}${row.status === "voided" && row.voidReason ? `<div class="small text-danger mt-1">${escapeHtml(row.voidReason)}</div>` : ""}</td>
            <td data-label="操作" class="request-actions"><div class="request-action-group">${primaryAction}${printAction || (!primaryAction ? "-" : "")}</div></td>
          </tr>`;
        }).join("") : `<tr><td colspan="8" class="muted">尚無資料</td></tr>`}</tbody>
      </table></div>
      <div class="request-empty-state border rounded p-4 text-center muted" id="requestFilteredEmpty" hidden>沒有符合篩選條件的申請。</div>
    </div>
    ${isLeave && adminProfile.role === "admin" ? `
      <dialog class="border-0 p-0 rounded-3 shadow" id="typhoonLeaveRefundDialog" style="width:min(36rem,calc(100% - 2rem))"></dialog>
      <div class="modal fade" id="voidLeaveModal" tabindex="-1" aria-labelledby="voidLeaveModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-dialog-centered">
          <form class="modal-content" id="voidLeaveForm">
            <div class="modal-header">
              <h2 class="modal-title fs-5" id="voidLeaveModalLabel">將已核准假單設為無效</h2>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="關閉"></button>
            </div>
            <div class="modal-body">
              <input type="hidden" id="voidLeaveRequestId">
              <div class="alert alert-warning py-2" id="voidLeaveSummary"></div>
              <label class="form-label" for="voidLeaveReason">無效原因</label>
              <textarea class="form-control" id="voidLeaveReason" rows="3" maxlength="300" required placeholder="例如：員工取消原定請假"></textarea>
              <div class="form-text">若為特休或補休，會歸還本張假單尚未退回的時數。</div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
              <button type="submit" class="btn btn-danger" data-confirm-void-leave>確認設為無效</button>
            </div>
          </form>
        </div>
      </div>` : ""}
    ${!isLeave && adminProfile.role === "admin" ? `
      <div class="modal fade" id="voidOvertimeModal" tabindex="-1" aria-labelledby="voidOvertimeModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-dialog-centered">
          <form class="modal-content" id="voidOvertimeForm">
            <div class="modal-header">
              <h2 class="modal-title fs-5" id="voidOvertimeModalLabel">將已核准加班單設為無效</h2>
              <button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="關閉"></button>
            </div>
            <div class="modal-body">
              <input type="hidden" id="voidOvertimeRequestId">
              <div class="alert alert-warning py-2" id="voidOvertimeSummary"></div>
              <label class="form-label" for="voidOvertimeReason">無效原因</label>
              <textarea class="form-control" id="voidOvertimeReason" rows="3" maxlength="300" required placeholder="例如：員工取消原定加班"></textarea>
              <div class="form-text">若已核發補休，確認後會扣回本張加班單的時數；補休餘額不足時無法設為無效。</div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
              <button type="submit" class="btn btn-danger" data-confirm-void-overtime>確認設為無效</button>
            </div>
          </form>
        </div>
      </div>` : ""}`;

  bindRequestFilters();

  bindMonthlyRequestPrint(collectionName, requests, usersById, workSettings);

  content.querySelectorAll("[data-approve]").forEach((button) => {
    button.addEventListener("click", () => reviewRequest(collectionName, button.closest("tr"), "approved"));
  });
  content.querySelectorAll("[data-reject]").forEach((button) => {
    button.addEventListener("click", () => reviewRequest(collectionName, button.closest("tr"), "rejected"));
  });
  content.querySelectorAll("[data-recalculate-overtime]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const result = await callSecureFunction("recalculateOvertimeRequest", {
          requestId: button.dataset.recalculateOvertime
        });
        const balanceText = result.balanceAdjustment
          ? `，補休餘額同步調整 ${result.balanceAdjustment} 小時`
          : "";
        showToast(`加班時數已由 ${result.oldHours} 修正為 ${result.newHours} 小時${balanceText}`, "success");
        await renderRequests("overtimeRequests");
      } catch (error) {
        showToast(`修正失敗：${error.message}`, "danger");
        button.disabled = false;
      }
    });
  });
  if (isLeave && adminProfile.role === "admin") {
    bindVoidLeaveActions(requests);
    const openRefund = createTyphoonLeaveRefundDialog({
      dialog: qs("#typhoonLeaveRefundDialog"),
      loadPreview: (requestId) => callSecureFunction("previewTyphoonLeaveRefund", { requestId }),
      saveRefund: (data) => callSecureFunction("refundTyphoonLeave", data),
      onSaved: async (result) => {
        showToast(`已退回 ${result.hours} 小時${leaveTypeLabel(result.leaveType)}`, "success");
        await renderRequests("leaveRequests");
      }
    });
    content.querySelectorAll("[data-typhoon-leave-refund]").forEach((button) => {
      button.addEventListener("click", () => {
        const request = requests.find((item) => item.id === button.dataset.typhoonLeaveRefund);
        if (request) void openRefund(request);
      });
    });
  }
  if (!isLeave && adminProfile.role === "admin") bindVoidOvertimeActions(requests);
}

function bindMonthlyRequestPrint(collectionName, requests, usersById, workSettings) {
  const isLeave = collectionName === "leaveRequests";
  const label = isLeave ? "假單" : "加班單";
  qs(isLeave ? "#printMonthlyLeave" : "#printMonthlyOvertime").addEventListener("click", () => {
    const selected = qs("#requestMonthFilter").value;
    const month = selected === "all" ? todayKey().slice(0, 7) : selected;
    // 沿用審核權限篩選後的資料，月份與審核清單同樣以開始日為準。
    const monthly = requests.filter((row) =>
      row.status === "approved" && dateKeyFromTimestamp(row.startTime).slice(0, 7) === month
    );
    if (!monthly.length) {
      showToast(`${requestMonthLabel(month)}沒有已核准的${label}。`, "info");
      return;
    }
    openMonthlyRequestPrint({
      collectionName,
      monthLabel: requestMonthLabel(month),
      requests: monthly,
      usersById,
      viewer: adminProfile,
      standardHours: workSettings.standardHours,
      loadApprover: async (uid) => {
        const snap = await getDoc(doc(db, "users", uid));
        return snap.exists() ? { id: snap.id, name: snap.data().name } : null;
      }
    }).catch((error) => showToast(error.message || `無法開啟${label}列印預覽。`, "danger"));
  });
}

function requestStatusRank(status) {
  return { pending: 0, approved: 1, rejected: 2, voided: 3 }[status] ?? 4;
}

function requestMonthLabel(monthKey) {
  const [year, month] = monthKey.split("-");
  return `${year} 年 ${Number(month)} 月`;
}

function requestSummaryCard(label, count, status) {
  return `<button class="panel request-summary-card" type="button" data-request-summary-status="${status}">
    <span class="request-summary-label">${label}</span>
    <strong>${count}</strong>
    <span class="small muted">筆案件</span>
  </button>`;
}

function bindRequestFilters() {
  const statusFilter = qs("#requestStatusFilter");
  const monthFilter = qs("#requestMonthFilter");
  const searchInput = qs("#requestSearchInput");
  const countLabel = qs("#requestResultCount");
  const emptyState = qs("#requestFilteredEmpty");
  const tableWrap = content.querySelector(".request-table-wrap");
  const tableBody = content.querySelector(".request-table tbody");
  const rows = Array.from(content.querySelectorAll("[data-request-row]"));
  const sortButtons = Array.from(content.querySelectorAll("[data-request-sort]"));
  const sortSelect = qs("#requestSortSelect");
  let sortMode = "priority";

  const sortRows = () => {
    rows.sort((a, b) => {
      const startDifference = Number(a.dataset.requestStart) - Number(b.dataset.requestStart);
      if (sortMode === "startAsc") return startDifference || Number(b.dataset.requestCreated) - Number(a.dataset.requestCreated);
      if (sortMode === "startDesc") return -startDifference || Number(b.dataset.requestCreated) - Number(a.dataset.requestCreated);
      return requestStatusRank(a.dataset.requestStatus) - requestStatusRank(b.dataset.requestStatus)
        || Number(b.dataset.requestCreated) - Number(a.dataset.requestCreated);
    });
    rows.forEach((row) => tableBody.append(row));
  };

  const applyFilters = () => {
    const status = statusFilter.value;
    const month = monthFilter.value;
    const keyword = searchInput.value.trim().toLocaleLowerCase("zh-TW");
    let visibleCount = 0;
    rows.forEach((row) => {
      const statusMatches = status === "all" || row.dataset.requestStatus === status;
      const monthMatches = month === "all" || row.dataset.requestMonth === month;
      const searchMatches = !keyword || row.dataset.requestSearch.includes(keyword);
      row.hidden = !(statusMatches && monthMatches && searchMatches);
      if (!row.hidden) visibleCount += 1;
    });
    countLabel.textContent = `顯示 ${visibleCount} 筆，共 ${rows.length} 筆`;
    emptyState.hidden = visibleCount !== 0;
    tableWrap.hidden = visibleCount === 0;
    content.querySelectorAll("[data-request-summary-status]").forEach((card) => {
      card.classList.toggle("is-active", card.dataset.requestSummaryStatus === status);
    });
  };

  statusFilter.addEventListener("change", applyFilters);
  monthFilter.addEventListener("change", applyFilters);
  searchInput.addEventListener("input", applyFilters);
  content.querySelectorAll("[data-request-summary-status]").forEach((card) => {
    card.addEventListener("click", () => {
      statusFilter.value = card.dataset.requestSummaryStatus;
      applyFilters();
    });
  });
  const setSortMode = (nextSortMode) => {
    sortMode = nextSortMode;
    sortSelect.value = sortMode;
    sortButtons.forEach((item) => {
      const isActive = item.dataset.requestSort === sortMode;
      item.classList.toggle("btn-primary", isActive);
      item.classList.toggle("btn-outline-primary", !isActive);
      item.setAttribute("aria-pressed", String(isActive));
    });
    sortRows();
  };
  sortButtons.forEach((button) => {
    button.addEventListener("click", () => setSortMode(button.dataset.requestSort));
  });
  sortSelect.addEventListener("change", () => setSortMode(sortSelect.value));
  sortRows();
  applyFilters();
}

function bindVoidLeaveActions(requests) {
  const modalElement = qs("#voidLeaveModal");
  const form = qs("#voidLeaveForm");
  const modal = bootstrap.Modal.getOrCreateInstance(modalElement);

  content.querySelectorAll("[data-void-leave]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = requests.find((item) => item.id === button.dataset.voidLeave);
      if (!request) return;
      qs("#voidLeaveRequestId").value = request.id;
      qs("#voidLeaveSummary").textContent = `${request.userName || "員工"}｜${leaveTypeLabel(request.leaveType)}｜${fmtDateTime(request.startTime)} 至 ${fmtDateTime(request.endTime)}｜${request.hours || 0} 小時`;
      qs("#voidLeaveReason").value = "";
      modal.show();
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const requestId = qs("#voidLeaveRequestId").value;
    const reason = qs("#voidLeaveReason").value.trim();
    const submitButton = qs("[data-confirm-void-leave]", form);
    if (!reason) {
      showToast("請填寫無效原因。", "warning");
      qs("#voidLeaveReason").focus();
      return;
    }

    submitButton.disabled = true;
    let result;
    try {
      result = await voidApprovedLeave(requestId, reason);
    } catch (error) {
      showToast(`無法將假單設為無效：${error.message}`, "danger");
      submitButton.disabled = false;
      return;
    }

    modal.hide();
    const refundText = result.refundedHours
      ? `，已歸還${leaveTypeLabel(result.leaveType)} ${result.refundedHours} 小時`
      : "";
    showToast(`假單已設為無效${refundText}`, "success");
    await renderRequests("leaveRequests");
  });
}

async function voidApprovedLeave(requestId, reason) {
  if (adminProfile.role !== "admin") throw new Error("只有管理員可以將假單設為無效。");
  return callSecureFunction("voidApprovedLeave", { requestId, reason });
}

function bindVoidOvertimeActions(requests) {
  const modalElement = qs("#voidOvertimeModal");
  const form = qs("#voidOvertimeForm");
  const modal = bootstrap.Modal.getOrCreateInstance(modalElement);

  content.querySelectorAll("[data-void-overtime]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = requests.find((item) => item.id === button.dataset.voidOvertime);
      if (!request) return;
      qs("#voidOvertimeRequestId").value = request.id;
      qs("#voidOvertimeSummary").textContent = `${request.userName || "員工"}｜${request.convertToCompTime ? "加班轉補休" : "加班費"}｜${fmtDateTime(request.startTime)} 至 ${fmtDateTime(request.endTime)}｜${request.hours || 0} 小時`;
      qs("#voidOvertimeReason").value = "";
      modal.show();
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const requestId = qs("#voidOvertimeRequestId").value;
    const reason = qs("#voidOvertimeReason").value.trim();
    const submitButton = qs("[data-confirm-void-overtime]", form);
    if (!reason) {
      showToast("請填寫無效原因。", "warning");
      qs("#voidOvertimeReason").focus();
      return;
    }

    submitButton.disabled = true;
    let result;
    try {
      result = await voidApprovedOvertime(requestId, reason);
    } catch (error) {
      showToast(`無法將加班單設為無效：${error.message}`, "danger");
      submitButton.disabled = false;
      return;
    }

    modal.hide();
    const adjustmentText = result.reversedCompTimeHours
      ? `，已扣回補休 ${result.reversedCompTimeHours} 小時`
      : "";
    showToast(`加班單已設為無效${adjustmentText}`, "success");
    await renderRequests("overtimeRequests");
  });
}

async function voidApprovedOvertime(requestId, reason) {
  if (adminProfile.role !== "admin") throw new Error("只有管理員可以將加班單設為無效。");
  return callSecureFunction("voidApprovedOvertime", { requestId, reason });
}

function requestVisibleToReviewer(request, usersById) {
  if (adminProfile.role === "admin") return true;
  if (request.userId === adminProfile.id) return false;
  const user = usersById[request.userId] || {};
  if (user.managerId === adminProfile.id || request.managerId === adminProfile.id) return true;
  const hasExplicitManager = Boolean(user.managerId || request.managerId);
  return !hasExplicitManager && Boolean(adminProfile.department) && user.department === adminProfile.department;
}

function mapLink(latitude, longitude) {
  if (typeof latitude !== "number" || typeof longitude !== "number") return "-";
  const label = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  const url = `https://www.google.com/maps?q=${latitude},${longitude}`;
  return `<a class="btn btn-sm btn-outline-primary" href="${url}" target="_blank" rel="noopener">${label}</a>`;
}

function toMillis(value) {
  if (!value) return 0;
  if (value.toMillis) return value.toMillis();
  if (value.toDate) return value.toDate().getTime();
  return new Date(value).getTime();
}

async function reviewRequest(collectionName, tr, status) {
  const id = tr.dataset.id;
  const hours = Number(tr.dataset.hours || 0);
  if (status === "approved" && collectionName === "leaveRequests" && !isWholeHourValue(hours)) {
    showToast("請假時數必須為整數小時，請先駁回並請員工重新送單", "warning");
    return;
  }
  try {
    await callSecureFunction("reviewHrRequest", {
      collectionName,
      requestId: id,
      status
    });
    showToast(status === "approved" ? "已核准" : "已駁回", status === "approved" ? "success" : "danger");
    await renderRequests(collectionName);
    await refreshAdminPendingBadges(adminProfile);
  } catch (error) {
    showToast(`審核失敗：${error.message}`, "danger");
  }
}

async function renderSettings() {
  if (adminProfile.role !== "admin") {
    content.innerHTML = `<div class="alert alert-warning">只有管理員可以修改系統設定。</div>`;
    return;
  }
  const currentYear = String(new Date().getFullYear());
  const [settings, companyEventData, annualCalendar] = await Promise.all([
    getWorkSettings(),
    callSecureFunction("getCompanyEvents", { year: currentYear }),
    callSecureFunction("getAnnualCalendar", { year: currentYear })
  ]);
  const shifts = normalizeWorkShifts(settings);
  const companyEvents = Array.isArray(companyEventData?.companyEvents) ? companyEventData.companyEvents : [];
  content.innerHTML = `
    <form class="panel p-3 mb-4" id="settingsForm">
      <h2 class="h5 mb-3">班別設定</h2>
      <div class="row g-3">
        ${shifts.map((shift, index) => `<div class="col-lg-4">
          <div class="border rounded p-3 h-100">
            <h3 class="h6 mb-3">上班時段 ${index + 1}</h3>
            <input type="hidden" data-shift-field="id" data-shift-index="${index}" value="${shift.id}">
            <div class="mb-2"><label class="form-label" for="shiftName${index}">班別名稱</label><input class="form-control" id="shiftName${index}" data-shift-field="name" data-shift-index="${index}" value="${shift.name}" required></div>
            <div class="mb-2"><label class="form-label" for="shiftStart${index}">上班時間</label><input class="form-control" id="shiftStart${index}" type="time" data-shift-field="workStart" data-shift-index="${index}" value="${shift.workStart}" required></div>
            <div><label class="form-label" for="shiftEnd${index}">下班時間</label><input class="form-control" id="shiftEnd${index}" type="time" data-shift-field="workEnd" data-shift-index="${index}" value="${shift.workEnd}" required></div>
          </div>
        </div>`).join("")}
      </div>
      <hr>
      <h2 class="h5 mb-3">共用規則</h2>
      <div class="row g-3">
        <div class="col-md-3"><label class="form-label" for="standardHours">標準工時</label><input class="form-control" id="standardHours" type="number" step="0.5" value="${settings.standardHours}" required></div>
        <div class="col-md-3"><label class="form-label" for="lunchStart">午休開始</label><input class="form-control" id="lunchStart" type="time" value="${settings.lunchStart}" required></div>
        <div class="col-md-3"><label class="form-label" for="lunchEnd">午休結束</label><input class="form-control" id="lunchEnd" type="time" value="${settings.lunchEnd}" required></div>
        <div class="col-md-3"><label class="form-label" for="lateGraceMinutes">遲到寬限分鐘</label><input class="form-control" id="lateGraceMinutes" type="number" value="${settings.lateGraceMinutes}" required></div>
      </div>
      <button class="btn btn-primary mt-3">儲存設定</button>
    </form>
    <section class="panel p-3 mb-4" aria-labelledby="annualCalendarTitle">
      <div class="d-flex justify-content-between align-items-start gap-3 flex-wrap mb-3">
        <div>
          <h2 class="h5 mb-1" id="annualCalendarTitle">年度行事曆設定</h2>
          <p class="muted mb-0">依年度管理休假日、補班日、分區颱風假與特殊提早下班日。</p>
        </div>
        <div class="d-flex align-items-center gap-2">
          <button class="btn btn-outline-secondary btn-sm" id="annualCalendarPrevYear" type="button" aria-label="上一年度">‹</button>
          <input class="form-control form-control-sm" id="annualCalendarYear" type="number" min="2000" max="2100" value="${currentYear}" style="width: 6.5rem" aria-label="年度">
          <button class="btn btn-outline-secondary btn-sm" id="annualCalendarNextYear" type="button" aria-label="下一年度">›</button>
        </div>
      </div>
      <div class="border rounded p-3 mb-3">
        <h3 class="h6">新增休假日或補班日</h3>
        <div class="row g-2 align-items-end">
          <div class="col-md-3"><label class="form-label" for="annualDayDate">日期</label><input class="form-control" id="annualDayDate" type="date"></div>
          <div class="col-md-4"><label class="form-label" for="annualDayName">名稱／不用上班原因</label><input class="form-control" id="annualDayName" maxlength="120" placeholder="例如：國慶日補假（因 10/10 國定假日）"></div>
          <div class="col-md-3"><label class="form-label" for="annualDayType">類型</label><select class="form-select" id="annualDayType"><option value="holiday">國定／補假</option><option value="company_rest">公司休息日</option><option value="makeup_workday">補班日</option><option value="typhoon">颱風假</option></select></div>
          <div class="col-md-2"><button class="btn btn-outline-primary w-100" id="annualDayAdd" type="button">加入／更新</button></div>
          <fieldset class="col-12 mt-3" id="annualTyphoonRegions" hidden>
            <legend class="h6 mb-2">適用地區</legend>
            ${Object.entries(WORK_REGION_LABELS).map(([value, label]) => `<label class="form-check form-check-inline mb-0"><input class="form-check-input" type="checkbox" name="annualTyphoonRegion" value="${value}"><span class="form-check-label">${label}</span></label>`).join("")}
          </fieldset>
        </div>
      </div>
      <div class="border rounded p-3 mb-3">
        <h3 class="h6">新增特殊提早下班日</h3>
        <div class="row g-2 align-items-end">
          <div class="col-md-3"><label class="form-label" for="annualClosureDate">日期</label><input class="form-control" id="annualClosureDate" type="date"></div>
          <div class="col-md-2"><label class="form-label" for="annualClosureTime">關門時間</label><input class="form-control" id="annualClosureTime" type="time" value="17:00"></div>
          <div class="col-md-5"><label class="form-label" for="annualClosureReason">原因</label><input class="form-control" id="annualClosureReason" maxlength="200" placeholder="例如：颱風提早關門"></div>
          <div class="col-md-2"><button class="btn btn-outline-primary w-100" id="annualClosureAdd" type="button">加入</button></div>
        </div>
      </div>
      <div id="annualCalendarMigrationNotice" class="alert alert-info py-2" hidden>已帶入舊版設定中的這個年度資料；儲存後會改用年度管理。</div>
      <div class="row g-3">
        <div class="col-lg-7">
          <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
            <h3 class="h6 mb-0">休假日與補班日</h3>
            <button class="btn btn-outline-primary btn-sm" id="annualHolidayImport" type="button">匯入台灣國定假日</button>
          </div>
          <div id="annualDayList"></div>
        </div>
        <div class="col-lg-5"><h3 class="h6">特殊提早下班日</h3><div id="annualClosureList"></div></div>
      </div>
      <div class="d-flex align-items-center gap-3 mt-3">
        <button class="btn btn-primary" id="annualCalendarSave" type="button">儲存 <span data-annual-calendar-save-year>${currentYear}</span> 年行事曆</button>
        <span class="small muted" id="annualCalendarCount"></span>
      </div>
      <dialog id="annualHolidayImportDialog" class="border-0 rounded-3 p-0 shadow" style="width: min(42rem, calc(100% - 2rem)); max-height: calc(100dvh - 2rem);"></dialog>
    </section>
    <section class="panel p-3" aria-labelledby="companyEventSectionTitle">
      <div class="d-flex justify-content-between align-items-start gap-3 flex-wrap mb-3">
        <div>
          <h2 class="h5 mb-1" id="companyEventSectionTitle">公司活動與公告</h2>
          <p class="muted mb-0">活動會以橘色顯示在休假行事曆，不會自動影響出勤或薪資計算。</p>
        </div>
        <span class="badge text-bg-warning">僅管理員可編輯</span>
      </div>
      <form id="companyEventForm">
        <input id="companyEventId" type="hidden">
        <div class="row g-3">
          <div class="col-lg-6">
            <label class="form-label" for="companyEventTitle">活動標題</label>
            <input class="form-control" id="companyEventTitle" maxlength="120" placeholder="例如：2026-Q3 季會" required>
          </div>
          <div class="col-lg-3">
            <label class="form-label" for="companyEventCategory">活動類型</label>
            <select class="form-select" id="companyEventCategory" required>
              ${companyEventCategoryOptions("company_activity")}
            </select>
          </div>
          <div class="col-lg-3 d-flex align-items-end">
            <div class="form-check mb-2">
              <input class="form-check-input" id="companyEventAllDay" type="checkbox" checked>
              <label class="form-check-label" for="companyEventAllDay">全天活動</label>
            </div>
          </div>
          <div class="col-md-3">
            <label class="form-label" for="companyEventStartDate">開始日期</label>
            <input class="form-control" id="companyEventStartDate" type="date" required>
          </div>
          <div class="col-md-3">
            <label class="form-label" for="companyEventEndDate">結束日期</label>
            <input class="form-control" id="companyEventEndDate" type="date" required>
          </div>
          <div class="col-md-3" data-company-event-time-field>
            <label class="form-label" for="companyEventStartTime">開始時間</label>
            <input class="form-control" id="companyEventStartTime" type="time" value="09:00" disabled>
          </div>
          <div class="col-md-3" data-company-event-time-field>
            <label class="form-label" for="companyEventEndTime">結束時間</label>
            <input class="form-control" id="companyEventEndTime" type="time" value="18:00" disabled>
          </div>
          <div class="col-12">
            <label class="form-label" for="companyEventDescription">公告說明</label>
            <textarea class="form-control" id="companyEventDescription" rows="3" maxlength="1000" placeholder="可填寫集合地點、盤點範圍或注意事項"></textarea>
          </div>
          <div class="col-12">
            <div class="form-check">
              <input class="form-check-input" id="companyEventActive" type="checkbox" checked>
              <label class="form-check-label" for="companyEventActive">顯示在員工行事曆</label>
            </div>
          </div>
        </div>
        <div class="d-flex gap-2 mt-3">
          <button class="btn btn-warning" type="submit" id="companyEventSubmitBtn">新增公司活動</button>
          <button class="btn btn-outline-secondary" type="button" id="companyEventCancelBtn" hidden>取消編輯</button>
        </div>
      </form>
      <hr>
      <div class="d-flex justify-content-between align-items-center gap-2 flex-wrap mb-3">
        <h3 class="h6 mb-0">已建立的公司活動</h3>
        <span class="small muted" id="companyEventResultCount"></span>
      </div>
      <div class="row g-2 mb-3" aria-label="公司活動篩選條件">
        <div class="col-6 col-lg-2">
          <label class="form-label" for="companyEventFilterYear">年度</label>
          <input class="form-control" id="companyEventFilterYear" type="number" min="2000" max="2100" value="${currentYear}">
        </div>
        <div class="col-6 col-lg-2">
          <label class="form-label" for="companyEventFilterMonth">月份</label>
          <select class="form-select" id="companyEventFilterMonth">
            <option value="">全年</option>
            ${Array.from({ length: 12 }, (_, index) => `<option value="${String(index + 1).padStart(2, "0")}">${index + 1} 月</option>`).join("")}
          </select>
        </div>
        <div class="col-6 col-lg-2">
          <label class="form-label" for="companyEventFilterCategory">類型</label>
          <select class="form-select" id="companyEventFilterCategory">
            <option value="">全部類型</option>
            ${companyEventCategoryOptions("")}
          </select>
        </div>
        <div class="col-6 col-lg-2">
          <label class="form-label" for="companyEventFilterStatus">狀態</label>
          <select class="form-select" id="companyEventFilterStatus">
            <option value="">全部狀態</option>
            <option value="active">顯示中</option>
            <option value="inactive">已暫停</option>
          </select>
        </div>
        <div class="col-12 col-lg-4">
          <label class="form-label" for="companyEventFilterSearch">搜尋</label>
          <input class="form-control" id="companyEventFilterSearch" type="search" placeholder="搜尋標題或公告內容">
        </div>
      </div>
      <div id="companyEventList" aria-live="polite"></div>
      <nav class="d-flex justify-content-between align-items-center gap-3 mt-3" aria-label="公司活動分頁">
        <button class="btn btn-outline-secondary btn-sm" id="companyEventPrevPage" type="button">上一頁</button>
        <span class="small muted" id="companyEventPageStatus"></span>
        <button class="btn btn-outline-secondary btn-sm" id="companyEventNextPage" type="button">下一頁</button>
      </nav>
    </section>`;

  qs("#settingsForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const workShifts = readShiftSettings();
    const invalidShift = workShifts.find((shift) => !isTimeRangeValid(shift.workStart, shift.workEnd));
    if (invalidShift) {
      showToast(`${invalidShift.name} 的下班時間必須晚於上班時間`, "warning");
      return;
    }
    try {
      await callSecureFunction("saveWorkSettings", {
        workStart: workShifts[0].workStart,
        workEnd: workShifts[0].workEnd,
        workShifts,
        lunchStart: qs("#lunchStart").value,
        lunchEnd: qs("#lunchEnd").value,
        standardHours: Number(qs("#standardHours").value),
        lateGraceMinutes: Number(qs("#lateGraceMinutes").value)
      });
      showToast("設定已更新", "success");
    } catch (error) {
      showToast(`設定儲存失敗：${error.message}`, "danger");
    }
  });
  setupAnnualCalendarAdmin(annualCalendar, currentYear);
  setupCompanyEventAdmin(companyEvents);
}

function setupAnnualCalendarAdmin(initialCalendar, initialYear) {
  let year = initialYear;
  let days = Array.isArray(initialCalendar?.days) ? [...initialCalendar.days] : [];
  let typhoonDays = Array.isArray(initialCalendar?.typhoonDays) ? [...initialCalendar.typhoonDays] : [];
  let closures = Array.isArray(initialCalendar?.specialClosures) ? [...initialCalendar.specialClosures] : [];
  let calendarRevision = initialCalendar?.revision;
  let savingCalendar = false;
  let pendingYearLoad = null;
  const yearInput = qs("#annualCalendarYear");
  const importButton = qs("#annualHolidayImport");
  const dayType = qs("#annualDayType");
  const typhoonRegions = qs("#annualTyphoonRegions");
  const regionInputs = [...typhoonRegions.querySelectorAll('input[name="annualTyphoonRegion"]')];
  const dayLabels = {
    holiday: ["國定／補假", "text-bg-danger"],
    company_rest: ["公司休息日", "text-bg-secondary"],
    makeup_workday: ["補班日", "text-bg-success"],
    typhoon: ["颱風假", "text-bg-warning"]
  };

  function setTyphoonRegions(regions = []) {
    typhoonRegions.hidden = dayType.value !== "typhoon";
    regionInputs.forEach((input) => { input.checked = regions.includes(input.value); });
  }

  dayType.addEventListener("change", () => setTyphoonRegions());

  function updateImportButton() {
    importButton.disabled = savingCalendar || pendingYearLoad !== null;
  }

  function showCalendar(result) {
    days = Array.isArray(result?.days) ? [...result.days] : [];
    typhoonDays = Array.isArray(result?.typhoonDays) ? [...result.typhoonDays] : [];
    closures = Array.isArray(result?.specialClosures) ? [...result.specialClosures] : [];
    calendarRevision = result?.revision;
    qs("#annualCalendarMigrationNotice").hidden = result?.migrated !== true;
    render();
  }

  const openHolidayImport = createTaiwanHolidayImportDialog({
    dialog: qs("#annualHolidayImportDialog"),
    loadPreview: (selectedYear) => callSecureFunction("previewTaiwanHolidayImport", { year: selectedYear }),
    saveImport: async (preview) => {
      if (savingCalendar || pendingYearLoad || preview.year !== year || yearInput.value !== year) {
        throw new Error("年度或儲存狀態已變更，請關閉視窗後重新預覽。");
      }
      savingCalendar = true;
      updateImportButton();
      try {
        return await callSecureFunction("saveTaiwanHolidayImport", {
          year: preview.year,
          revision: preview.revision,
          additions: preview.additions
        });
      } finally {
        savingCalendar = false;
        updateImportButton();
      }
    },
    onSaved: (result) => {
      showCalendar(result);
      showToast(`已新增 ${result.addedCount} 個國定／補假日期`, "success");
    }
  });

  importButton.addEventListener("click", () => {
    if (yearInput.value !== year || importButton.disabled) return;
    void openHolidayImport(year);
  });

  function belongsToSelectedYear(date) {
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && date.startsWith(`${year}-`);
  }

  function render() {
    const datedItems = [...days, ...typhoonDays.map((item) => ({ ...item, type: "typhoon" }))]
      .sort((a, b) => a.date.localeCompare(b.date));
    closures.sort((a, b) => a.date.localeCompare(b.date));
    qs("#annualDayList").innerHTML = datedItems.length
      ? `<div class="list-group">${datedItems.map((item) => {
        const [label, color] = dayLabels[item.type] || dayLabels.holiday;
        const typhoon = item.type === "typhoon" ? " data-annual-typhoon" : "";
        const regions = Array.isArray(item.regions) ? item.regions.map(workRegionLabel).join("、") : "";
        return `<div class="list-group-item d-flex justify-content-between align-items-center gap-2">
          <div><strong>${escapeHtml(item.date)}</strong><span class="badge ms-2 ${color}">${label}</span>
            <div class="small muted mt-1">${escapeHtml(item.name || "未命名")}</div>
            ${regions ? `<div class="small mt-1">適用 ${escapeHtml(regions)}</div>` : ""}
          </div>
          <div class="d-flex gap-2 flex-shrink-0"><button class="btn btn-outline-primary btn-sm" type="button" data-annual-day-edit="${escapeHtml(item.date)}"${typhoon}>編輯</button><button class="btn btn-outline-danger btn-sm" type="button" data-annual-day-remove="${escapeHtml(item.date)}"${typhoon}>移除</button></div>
        </div>`;
      }).join("")}</div>`
      : '<div class="muted border rounded p-3">這個年度尚未設定休假日或補班日。</div>';
    qs("#annualClosureList").innerHTML = closures.length
      ? `<div class="list-group">${closures.map((item) => `<div class="list-group-item d-flex justify-content-between align-items-center gap-2"><div><strong>${escapeHtml(item.date)} · ${escapeHtml(item.time)}</strong><div class="small muted mt-1">${escapeHtml(item.reason || "未填原因")}</div></div><button class="btn btn-outline-danger btn-sm" type="button" data-annual-closure-remove="${escapeHtml(item.date)}">移除</button></div>`).join("")}</div>`
      : '<div class="muted border rounded p-3">這個年度沒有特殊提早下班日。</div>';
    qs("#annualCalendarCount").textContent = `${days.length} 個休假或補班日、${typhoonDays.length} 個颱風假、${closures.length} 個提早下班日`;
    qs("[data-annual-calendar-save-year]").textContent = year;
  }

  async function loadYear(nextYear) {
    if (savingCalendar) {
      yearInput.value = year;
      return;
    }
    const normalizedYear = String(nextYear);
    if (!/^\d{4}$/.test(normalizedYear) || Number(normalizedYear) < 2000 || Number(normalizedYear) > 2100) {
      showToast("年度必須介於 2000 到 2100 年", "warning");
      qs("#annualCalendarYear").value = year;
      return;
    }
    const request = callSecureFunction("getAnnualCalendar", { year: normalizedYear });
    pendingYearLoad = request;
    updateImportButton();
    try {
      const result = await request;
      if (pendingYearLoad !== request) return;
      year = normalizedYear;
      yearInput.value = year;
      qs("#annualDayDate").value = `${year}-01-01`;
      qs("#annualClosureDate").value = `${year}-01-01`;
      setTyphoonRegions();
      showCalendar(result);
    } catch (error) {
      if (pendingYearLoad !== request) return;
      yearInput.value = year;
      throw error;
    } finally {
      if (pendingYearLoad === request) {
        pendingYearLoad = null;
        updateImportButton();
      }
    }
  }

  async function persistCalendar(successMessage) {
    if (savingCalendar) return;
    savingCalendar = true;
    updateImportButton();
    const controls = [qs("#annualDayAdd"), qs("#annualClosureAdd"), qs("#annualCalendarSave")];
    controls.forEach((control) => { control.disabled = true; });
    try {
      const result = await callSecureFunction("saveAnnualCalendar", {
        year, days, specialClosures: closures, typhoonDays,
        ...(calendarRevision ? { revision: calendarRevision } : {})
      });
      showCalendar(result);
      showToast(successMessage, "success");
    } finally {
      savingCalendar = false;
      updateImportButton();
      controls.forEach((control) => { control.disabled = false; });
    }
  }

  qs("#annualDayAdd").addEventListener("click", async () => {
    if (savingCalendar || pendingYearLoad) return;
    const isTyphoon = dayType.value === "typhoon";
    const item = {
      date: qs("#annualDayDate").value,
      name: qs("#annualDayName").value.trim() || (isTyphoon ? "颱風假" : "")
    };
    if (!belongsToSelectedYear(item.date) || !item.name) {
      showToast("請填寫所選年度內的日期與名稱", "warning");
      return;
    }
    if (isTyphoon) {
      item.regions = regionInputs.filter((input) => input.checked).map((input) => input.value);
      if (!item.regions.length) {
        showToast("請至少選擇一個颱風假適用地區", "warning");
        return;
      }
    } else {
      item.type = dayType.value;
    }
    const previousDays = isTyphoon ? typhoonDays : days;
    updateDayList(isTyphoon, [...previousDays.filter((existing) => existing.date !== item.date), item]);
    try {
      await persistCalendar(`${item.date} 已更新並儲存`);
      qs("#annualDayName").value = "";
      setTyphoonRegions();
    } catch (error) {
      updateDayList(isTyphoon, previousDays);
      showToast(`日期儲存失敗：${error.message}`, "danger");
    }
  });
  qs("#annualClosureAdd").addEventListener("click", async () => {
    if (savingCalendar || pendingYearLoad) return;
    const item = {
      date: qs("#annualClosureDate").value,
      time: qs("#annualClosureTime").value,
      reason: qs("#annualClosureReason").value.trim()
    };
    if (!belongsToSelectedYear(item.date) || !/^\d{2}:\d{2}$/.test(item.time)) {
      showToast("請填寫所選年度內的日期與關門時間", "warning");
      return;
    }
    const previousClosures = closures;
    closures = closures.filter((existing) => existing.date !== item.date);
    closures.push(item);
    render();
    try {
      await persistCalendar(`${item.date} 提早下班設定已儲存`);
      qs("#annualClosureReason").value = "";
    } catch (error) {
      closures = previousClosures;
      render();
      showToast(`提早下班設定儲存失敗：${error.message}`, "danger");
    }
  });
  function updateDayList(isTyphoon, entries) {
    if (isTyphoon) typhoonDays = entries;
    else days = entries;
    render();
  }

  qs("#annualDayList").addEventListener("click", async (event) => {
    if (savingCalendar || pendingYearLoad) return;
    const editButton = event.target.closest("[data-annual-day-edit]");
    if (editButton) {
      const isTyphoon = editButton.hasAttribute("data-annual-typhoon");
      const item = (isTyphoon ? typhoonDays : days).find((day) => day.date === editButton.dataset.annualDayEdit);
      if (!item) return;
      qs("#annualDayDate").value = item.date;
      qs("#annualDayName").value = item.name || "";
      dayType.value = isTyphoon ? "typhoon" : item.type;
      setTyphoonRegions(item.regions);
      qs("#annualDayName").focus();
      return;
    }
    const button = event.target.closest("[data-annual-day-remove]");
    if (!button) return;
    const isTyphoon = button.hasAttribute("data-annual-typhoon");
    const previousDays = isTyphoon ? typhoonDays : days;
    updateDayList(isTyphoon, previousDays.filter((item) => item.date !== button.dataset.annualDayRemove));
    try {
      await persistCalendar(`${button.dataset.annualDayRemove} 已移除並儲存`);
    } catch (error) {
      updateDayList(isTyphoon, previousDays);
      showToast(`日期移除失敗：${error.message}`, "danger");
    }
  });
  qs("#annualClosureList").addEventListener("click", async (event) => {
    if (savingCalendar || pendingYearLoad) return;
    const button = event.target.closest("[data-annual-closure-remove]");
    if (!button) return;
    const previousClosures = closures;
    closures = closures.filter((item) => item.date !== button.dataset.annualClosureRemove);
    render();
    try {
      await persistCalendar(`${button.dataset.annualClosureRemove} 提早下班設定已移除`);
    } catch (error) {
      closures = previousClosures;
      render();
      showToast(`提早下班設定移除失敗：${error.message}`, "danger");
    }
  });
  qs("#annualCalendarYear").addEventListener("change", async (event) => {
    try { await loadYear(event.target.value); } catch (error) { showToast(`年度行事曆載入失敗：${error.message}`, "danger"); }
  });
  qs("#annualCalendarPrevYear").addEventListener("click", async () => {
    try { await loadYear(Number(year) - 1); } catch (error) { showToast(`年度行事曆載入失敗：${error.message}`, "danger"); }
  });
  qs("#annualCalendarNextYear").addEventListener("click", async () => {
    try { await loadYear(Number(year) + 1); } catch (error) { showToast(`年度行事曆載入失敗：${error.message}`, "danger"); }
  });
  qs("#annualCalendarSave").addEventListener("click", async () => {
    if (savingCalendar || pendingYearLoad) return;
    try {
      await persistCalendar(`${year} 年行事曆已儲存`);
    } catch (error) {
      showToast(`年度行事曆儲存失敗：${error.message}`, "danger");
    }
  });

  qs("#annualCalendarMigrationNotice").hidden = initialCalendar?.migrated !== true;
  qs("#annualDayDate").value = `${year}-01-01`;
  qs("#annualClosureDate").value = `${year}-01-01`;
  render();
}

function companyEventCategoryOptions(selected) {
  return Object.entries(COMPANY_EVENT_LABELS)
    .map(([value, label]) => `<option value="${value}"${value === selected ? " selected" : ""}>${label}</option>`)
    .join("");
}

function setupCompanyEventAdmin(initialEvents) {
  let events = [...initialEvents].sort(compareCompanyEvents);
  let page = 1;
  const pageSize = 10;
  const form = qs("#companyEventForm");
  const allDay = qs("#companyEventAllDay");
  const startTime = qs("#companyEventStartTime");
  const endTime = qs("#companyEventEndTime");
  const today = todayKey();
  qs("#companyEventStartDate").value = today;
  qs("#companyEventEndDate").value = today;

  function updateTimeFields() {
    startTime.disabled = allDay.checked;
    endTime.disabled = allDay.checked;
    document.querySelectorAll("[data-company-event-time-field]").forEach((field) => {
      field.classList.toggle("opacity-50", allDay.checked);
    });
  }

  function resetForm() {
    form.reset();
    qs("#companyEventId").value = "";
    qs("#companyEventStartDate").value = today;
    qs("#companyEventEndDate").value = today;
    qs("#companyEventStartTime").value = "09:00";
    qs("#companyEventEndTime").value = "18:00";
    qs("#companyEventSubmitBtn").textContent = "新增公司活動";
    qs("#companyEventCancelBtn").hidden = true;
    updateTimeFields();
  }

  function renderList() {
    const month = qs("#companyEventFilterMonth").value;
    const category = qs("#companyEventFilterCategory").value;
    const status = qs("#companyEventFilterStatus").value;
    const keyword = qs("#companyEventFilterSearch").value.trim().toLocaleLowerCase("zh-Hant");
    const filtered = events.filter((item) => {
      const overlapsMonth = !month || (item.startDate.slice(0, 7) <= `${qs("#companyEventFilterYear").value}-${month}`
        && item.endDate.slice(0, 7) >= `${qs("#companyEventFilterYear").value}-${month}`);
      const matchesCategory = !category || item.category === category;
      const matchesStatus = !status
        || (status === "active" && item.isActive !== false)
        || (status === "inactive" && item.isActive === false);
      const haystack = `${item.title} ${item.description || ""}`.toLocaleLowerCase("zh-Hant");
      return overlapsMonth && matchesCategory && matchesStatus && (!keyword || haystack.includes(keyword));
    });
    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, pageCount);
    const visibleEvents = filtered.slice((page - 1) * pageSize, page * pageSize);
    qs("#companyEventList").innerHTML = visibleEvents.length
      ? `<div class="company-event-admin-list">${visibleEvents.map(companyEventAdminRow).join("")}</div>`
      : '<div class="muted py-3">目前篩選條件沒有公司活動。</div>';
    qs("#companyEventResultCount").textContent = `共 ${filtered.length} 筆`;
    qs("#companyEventPageStatus").textContent = `第 ${page} / ${pageCount} 頁`;
    qs("#companyEventPrevPage").disabled = page <= 1;
    qs("#companyEventNextPage").disabled = page >= pageCount;
  }

  async function reloadEvents(year = qs("#companyEventFilterYear").value) {
    const normalizedYear = /^\d{4}$/.test(String(year)) ? String(year) : String(new Date().getFullYear());
    qs("#companyEventFilterYear").value = normalizedYear;
    qs("#companyEventList").innerHTML = '<div class="muted py-3">正在載入活動…</div>';
    const result = await callSecureFunction("getCompanyEvents", { year: normalizedYear });
    events = Array.isArray(result?.companyEvents) ? result.companyEvents.sort(compareCompanyEvents) : [];
    page = 1;
    renderList();
  }

  allDay.addEventListener("change", updateTimeFields);
  ["#companyEventFilterMonth", "#companyEventFilterCategory", "#companyEventFilterStatus", "#companyEventFilterSearch"]
    .forEach((selector) => qs(selector).addEventListener("input", () => {
      page = 1;
      renderList();
    }));
  qs("#companyEventFilterYear").addEventListener("change", async (event) => {
    try {
      await reloadEvents(event.target.value);
    } catch (error) {
      showToast(`公司活動載入失敗：${error.message}`, "danger");
    }
  });
  qs("#companyEventPrevPage").addEventListener("click", () => {
    page = Math.max(1, page - 1);
    renderList();
  });
  qs("#companyEventNextPage").addEventListener("click", () => {
    page += 1;
    renderList();
  });
  qs("#companyEventCancelBtn").addEventListener("click", resetForm);
  qs("#companyEventList").addEventListener("click", async (event) => {
    const editButton = event.target.closest("[data-company-event-edit]");
    const deleteButton = event.target.closest("[data-company-event-delete]");
    const id = editButton?.dataset.companyEventEdit || deleteButton?.dataset.companyEventDelete;
    const selected = events.find((item) => item.id === id);
    if (!selected) return;
    if (editButton) {
      qs("#companyEventId").value = selected.id;
      qs("#companyEventTitle").value = selected.title;
      qs("#companyEventCategory").value = selected.category;
      qs("#companyEventStartDate").value = selected.startDate;
      qs("#companyEventEndDate").value = selected.endDate;
      qs("#companyEventAllDay").checked = selected.allDay !== false;
      qs("#companyEventStartTime").value = selected.startTime || "09:00";
      qs("#companyEventEndTime").value = selected.endTime || "18:00";
      qs("#companyEventDescription").value = selected.description || "";
      qs("#companyEventActive").checked = selected.isActive !== false;
      qs("#companyEventSubmitBtn").textContent = "儲存活動修改";
      qs("#companyEventCancelBtn").hidden = false;
      updateTimeFields();
      form.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (!window.confirm(`確定要刪除「${selected.title}」嗎？刪除後將不再顯示於行事曆。`)) return;
    try {
      await callSecureFunction("deleteCompanyEvent", { eventId: selected.id });
      await reloadEvents();
      if (qs("#companyEventId").value === selected.id) resetForm();
      showToast("公司活動已刪除", "success");
    } catch (error) {
      showToast(`公司活動刪除失敗：${error.message}`, "danger");
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      eventId: qs("#companyEventId").value,
      title: qs("#companyEventTitle").value,
      category: qs("#companyEventCategory").value,
      startDate: qs("#companyEventStartDate").value,
      endDate: qs("#companyEventEndDate").value,
      allDay: allDay.checked,
      startTime: startTime.value,
      endTime: endTime.value,
      description: qs("#companyEventDescription").value,
      isActive: qs("#companyEventActive").checked
    };
    if (payload.endDate < payload.startDate) {
      showToast("活動結束日期不得早於開始日期", "warning");
      return;
    }
    try {
      const result = await callSecureFunction("saveCompanyEvent", payload);
      const savedYear = result.event.startDate.slice(0, 4);
      if (savedYear !== qs("#companyEventFilterYear").value) {
        qs("#companyEventFilterYear").value = savedYear;
      }
      await reloadEvents(savedYear);
      resetForm();
      showToast(payload.eventId ? "公司活動已更新" : "公司活動已新增", "success");
    } catch (error) {
      showToast(`公司活動儲存失敗：${error.message}`, "danger");
    }
  });

  updateTimeFields();
  renderList();
}

function compareCompanyEvents(a, b) {
  return a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title, "zh-Hant");
}

function companyEventAdminRow(item) {
  const dateRange = item.startDate === item.endDate
    ? item.startDate
    : `${item.startDate} ～ ${item.endDate}`;
  const time = item.allDay !== false ? "全天" : `${item.startTime}～${item.endTime}`;
  return `<article class="company-event-admin-row">
    <div class="company-event-admin-main">
      <div class="d-flex align-items-center gap-2 flex-wrap">
        <strong>${escapeHtml(item.title)}</strong>
        <span class="badge text-bg-warning">${escapeHtml(COMPANY_EVENT_LABELS[item.category] || "其他")}</span>
        ${item.isActive === false ? '<span class="badge text-bg-secondary">暫停顯示</span>' : ""}
      </div>
      <div class="small muted mt-1">${escapeHtml(dateRange)} · ${escapeHtml(time)}</div>
      ${item.description ? `<div class="small mt-2">${escapeHtml(item.description)}</div>` : ""}
    </div>
    <div class="company-event-admin-actions">
      <button class="btn btn-outline-primary btn-sm" type="button" data-company-event-edit="${escapeHtml(item.id)}">編輯</button>
      <button class="btn btn-outline-danger btn-sm" type="button" data-company-event-delete="${escapeHtml(item.id)}">刪除</button>
    </div>
  </article>`;
}

function normalizeWorkShifts(settings) {
  const fallback = [
    { id: "shift_0800", name: "早班 08:00", workStart: "08:00", workEnd: "17:00" },
    { id: "shift_0830", name: "早班 08:30", workStart: "08:30", workEnd: "17:30" },
    { id: "shift_0900", name: "日班 09:00", workStart: settings.workStart || "09:00", workEnd: settings.workEnd || "18:00" }
  ];
  const source = Array.isArray(settings.workShifts) && settings.workShifts.length
    ? settings.workShifts
    : fallback;
  return [0, 1, 2].map((index) => source[index] || fallback[index]);
}

function readShiftSettings() {
  return [0, 1, 2].map((index) => {
    const getValue = (field) => qs(`[data-shift-index="${index}"][data-shift-field="${field}"]`).value.trim();
    return {
      id: getValue("id") || `shift_${index + 1}`,
      name: getValue("name"),
      workStart: getValue("workStart"),
      workEnd: getValue("workEnd")
    };
  });
}

function isTimeRangeValid(start, end) {
  return timeToMinutes(end) > timeToMinutes(start);
}

function isTimeValueValid(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return Number.isInteger(hours) && Number.isInteger(minutes) && hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function timeToMinutes(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function isWholeHourValue(value) {
  return Math.abs(value - Math.round(value)) < 0.0001;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}
