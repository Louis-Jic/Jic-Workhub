import {
  addDoc,
  collection,
  getDocs,
  query,
  serverTimestamp,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { db, requireAuth, bindLogout, mountPageShell, qs, badge, fmtDateTime, hoursBetween, showToast, leaveTypes, leaveTypeLabel, getWorkSettings, timeToDate, todayKey, callSecureFunction } from "./app.js";
import { leavePrintDocumentHtml } from "./leave-print-template.js";
import { findSpecialClosure, findTyphoonDay } from "./work-schedule.js";
import { datePart, fullDayRangeValues } from "./leave-range.js";
import { mountSheepSeason } from "./sheep-season.js";

mountPageShell("請假申請", "建立請假單並追蹤審核狀態");
const profile = await requireAuth();
bindLogout();
const settings = await getWorkSettings();
const assignedShift = getAssignedShift();
const assignedShiftValid = isTimeRangeValid(assignedShift.workStart, assignedShift.workEnd);
const proxyCandidates = await loadProxyCandidates().catch((error) => {
  console.error("職務代理人名單載入失敗", error);
  return [];
});

qs("#pageContent").innerHTML = `
  <div class="row g-3">
    <div class="col-lg-5" data-sheep-space="request">
      <form class="panel p-3" id="leaveForm">
        <h2 class="h5 mb-3">新增請假單</h2>
        <div class="mb-3">
          <label class="form-label" for="leaveType">假別</label>
          <select class="form-select" id="leaveType" required>
            ${leaveTypes.map((item) => `<option value="${item.value}">${item.label}</option>`).join("")}
          </select>
        </div>
        <div class="form-check form-switch mb-3">
          <input class="form-check-input" id="leaveFullDay" type="checkbox" role="switch" checked>
          <label class="form-check-label fw-semibold" for="leaveFullDay">整天請假</label>
        </div>
        <div id="leaveDateTimeFields">
          <div class="mb-3"><label class="form-label" for="startTime">開始時間</label><input class="form-control" id="startTime" type="datetime-local" required></div>
          <div class="mb-3">
            <label class="form-label" for="endTime">結束時間</label>
            <input class="form-control" id="endTime" type="datetime-local" step="3600" required>
          </div>
        </div>
        <div class="row g-3 mb-3" id="leaveFullDayFields" hidden>
          <div class="col-sm-6"><label class="form-label" for="leaveStartDate">開始日期</label><input class="form-control" id="leaveStartDate" type="date"></div>
          <div class="col-sm-6"><label class="form-label" for="leaveEndDate">結束日期</label><input class="form-control" id="leaveEndDate" type="date"></div>
        </div>
        <div class="form-text mb-3">只計算班別上班時間，會自動扣除午休、六日與系統設定休息日；請假時數必須為整數小時，每天最多 ${settings.standardHours || 8} 小時。</div>
        <div class="alert alert-secondary py-2" id="leaveHoursPreview">請選擇開始與結束時間。</div>
        <div class="mb-3">
          <label class="form-label" for="proxyUserId">職務代理人</label>
          <select class="form-select" id="proxyUserId">
            <option value="">未指定</option>
            ${proxyCandidates.map((user) => `<option value="${user.id}" ${profile.proxyUserId === user.id ? "selected" : ""}>${escapeHtml(user.name || user.email || user.id)}</option>`).join("")}
          </select>
          <div class="form-text">請假期間由代理人協助交接工作；預設值可由管理員在員工管理設定。</div>
        </div>
        <div class="mb-3"><label class="form-label" for="reason">原因</label><textarea class="form-control" id="reason" rows="3" required></textarea></div>
        <button class="btn btn-primary w-100">送出申請</button>
      </form>
    </div>
    <div class="col-lg-7" data-sheep-space="request">
      <div class="panel p-3">
        <h2 class="h5 mb-3">我的請假紀錄</h2>
        <div class="table-responsive"><table class="table align-middle mb-0">
          <thead><tr><th>假別</th><th>時間</th><th>時數</th><th>狀態</th><th>列印</th></tr></thead>
          <tbody id="rows"></tbody>
        </table></div>
      </div>
    </div>
  </div>`;

qs("#leaveForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { start, end } = selectedLeaveRange();
  if (!assignedShiftValid) {
    showToast(`班別 ${assignedShift.name} 時間設定錯誤，請管理員修正上班/下班時間`, "danger");
    return;
  }
  const hours = calculateWorkingLeaveHours(start, end);
  if (hours < 1) {
    showToast("有效請假時間最少要 1 小時，且必須落在員工班別上班時間內", "warning");
    return;
  }
  if (!isWholeHourValue(hours)) {
    showToast("請假時數必須為整數小時，請調整結束時間", "warning");
    return;
  }
  const type = qs("#leaveType").value;
  if (type === "annual" && hours > Number(profile.annualLeaveHours || 0)) {
    showToast("特休餘額不足", "warning");
    return;
  }
  if (type === "compensatory" && hours > Number(profile.compensatoryLeaveHours || 0)) {
    showToast("補休餘額不足", "warning");
    return;
  }
  const proxyUserId = qs("#proxyUserId").value;
  const proxyUser = proxyCandidates.find((item) => item.id === proxyUserId);
  await addDoc(collection(db, "leaveRequests"), {
    userId: profile.id,
    userName: profile.name,
    department: profile.department || "",
    managerId: profile.managerId || "",
    managerName: profile.managerName || "",
    proxyUserId,
    proxyUserName: proxyUser?.name || proxyUser?.email || "",
    leaveType: type,
    shiftId: assignedShift.id,
    shiftName: assignedShift.name,
    workStart: assignedShift.workStart,
    workEnd: assignedShift.workEnd,
    startTime: start,
    endTime: end,
    hours: Number(hours.toFixed(2)),
    reason: qs("#reason").value.trim(),
    status: "pending",
    approvedBy: "",
    approvedAt: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  event.target.reset();
  syncLeaveInputMode();
  showToast("請假申請已送出", "success");
  await render();
});

async function render() {
  try {
    const snap = await getDocs(query(
      collection(db, "leaveRequests"),
      where("userId", "==", profile.id)
    ));
    const rows = snap.docs
      .map((item) => ({ id: item.id, ...item.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    qs("#rows").innerHTML = rows.length
      ? rows.map((row) => {
        return `<tr>
          <td>${leaveTypeLabel(row.leaveType)}</td>
          <td>${fmtDateTime(row.startTime)}<br><span class="muted">${fmtDateTime(row.endTime)}</span></td>
          <td>${row.hours}</td>
          <td>${badge(row.status)}${row.status === "voided" && row.voidReason ? `<div class="small text-danger mt-1">無效原因：${escapeHtml(row.voidReason)}</div>` : ""}</td>
          <td><button class="btn btn-sm btn-outline-primary" data-print-leave="${row.id}">列印PDF</button></td>
        </tr>`;
      }).join("")
      : `<tr><td colspan="5" class="muted">尚無請假紀錄</td></tr>`;

    qs("#rows").querySelectorAll("[data-print-leave]").forEach((button) => {
      const row = rows.find((item) => item.id === button.dataset.printLeave);
      button.addEventListener("click", () => openLeavePrintView(row));
    });
  } catch (error) {
    qs("#rows").innerHTML = `<tr><td colspan="5" class="text-danger">讀取請假紀錄失敗：${error.message}</td></tr>`;
  }
}

function openLeavePrintView(row) {
  if (!row) return;
  const popup = window.open("", "_blank", "width=980,height=620");
  if (!popup) {
    showToast("瀏覽器封鎖了列印視窗，請允許彈出視窗後再試一次。", "warning");
    return;
  }
  popup.document.open();
  popup.document.write(leavePrintDocumentHtml(row, {
    approver: row.approvedBy === profile.id ? profile : proxyCandidates.find((user) => user.id === row.approvedBy),
    standardHours: settings.standardHours || 8,
    fallbackName: profile.name || "",
    fallbackDepartment: profile.department || ""
  }));
  popup.document.close();
  popup.focus();
}

async function loadProxyCandidates() {
  const result = await callSecureFunction("getEmployeeDirectory");
  return Array.isArray(result?.employees) ? result.employees : [];
}

function toMillis(value) {
  if (!value) return 0;
  if (value.toMillis) return value.toMillis();
  if (value.toDate) return value.toDate().getTime();
  return new Date(value).getTime();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function syncMinimumEndTime() {
  const startInput = qs("#startTime");
  const endInput = qs("#endTime");
  if (!startInput.value) return;
  const minEnd = new Date(startInput.value);
  minEnd.setHours(minEnd.getHours() + 1);
  endInput.min = toDatetimeLocalValue(minEnd);
  endInput.step = "3600";
  if (!endInput.value || new Date(endInput.value) < minEnd) {
    endInput.value = endInput.min;
  }
}

function syncMinimumEndDate() {
  const startInput = qs("#leaveStartDate");
  const endInput = qs("#leaveEndDate");
  endInput.min = startInput.value;
  if (startInput.value && (!endInput.value || endInput.value < startInput.value)) {
    endInput.value = startInput.value;
  }
}

function effectiveShiftEnd(date) {
  const closure = findSpecialClosure(date, settings.specialClosureDates);
  if (!closure?.closeTime) return assignedShift.workEnd;
  return timeToMinutes(closure.closeTime) < timeToMinutes(assignedShift.workEnd)
    ? closure.closeTime
    : assignedShift.workEnd;
}

function selectedLeaveRange() {
  if (!qs("#leaveFullDay").checked) {
    return {
      start: new Date(qs("#startTime").value),
      end: new Date(qs("#endTime").value)
    };
  }
  const startDate = qs("#leaveStartDate").value;
  const endDate = qs("#leaveEndDate").value;
  const range = fullDayRangeValues({
    startDate,
    endDate,
    workStart: assignedShift.workStart,
    workEnd: effectiveShiftEnd(endDate)
  });
  return {
    start: new Date(range?.startValue || ""),
    end: new Date(range?.endValue || "")
  };
}

function syncLeaveInputMode() {
  const fullDay = qs("#leaveFullDay").checked;
  const dateTimeFields = qs("#leaveDateTimeFields");
  const fullDayFields = qs("#leaveFullDayFields");
  const startTime = qs("#startTime");
  const endTime = qs("#endTime");
  const startDate = qs("#leaveStartDate");
  const endDate = qs("#leaveEndDate");

  if (fullDay) {
    startDate.value ||= datePart(startTime.value);
    endDate.value ||= datePart(endTime.value) || startDate.value;
    syncMinimumEndDate();
  } else if (startDate.value && endDate.value) {
    startTime.value = `${startDate.value}T${assignedShift.workStart}`;
    endTime.value = `${endDate.value}T${effectiveShiftEnd(endDate.value)}`;
    syncMinimumEndTime();
  }

  dateTimeFields.hidden = fullDay;
  fullDayFields.hidden = !fullDay;
  startTime.required = !fullDay;
  endTime.required = !fullDay;
  startDate.required = fullDay;
  endDate.required = fullDay;
  updateLeaveHoursPreview();
}

function updateLeaveHoursPreview() {
  const preview = qs("#leaveHoursPreview");
  const fullDay = qs("#leaveFullDay").checked;
  const hasRange = fullDay
    ? qs("#leaveStartDate").value && qs("#leaveEndDate").value
    : qs("#startTime").value && qs("#endTime").value;
  if (!hasRange) {
    preview.className = "alert alert-secondary py-2";
    preview.textContent = assignedShiftValid
      ? `請選擇開始與結束${fullDay ? "日期" : "時間"}。`
      : `班別 ${assignedShift.name} 時間設定錯誤：${assignedShift.workStart} - ${assignedShift.workEnd}。請管理員修正。`;
    return;
  }
  if (!assignedShiftValid) {
    preview.className = "alert alert-danger py-2";
    preview.textContent = `班別 ${assignedShift.name} 時間設定錯誤：下班時間必須晚於上班時間。`;
    return;
  }
  const { start, end } = selectedLeaveRange();
  const hours = calculateWorkingLeaveHours(start, end);
  const skippedDays = countSkippedRestDays(start, end);
  const regionalDates = start < end && Array.isArray(settings.typhoonDays) ? settings.typhoonDays
    .map((row) => row?.date)
    .filter((date) => todayKey(start) <= date && date <= todayKey(end) && findTyphoonDay(date, settings.typhoonDays, profile.workRegion)) : [];
  const wholeHour = isWholeHourValue(hours);
  preview.className = hours >= 1 && wholeHour ? "alert alert-info py-2" : "alert alert-warning py-2";
  const unitWarning = hours >= 1 && !wholeHour ? "；請假時數必須為整數小時，請調整結束時間" : "";
  preview.textContent = `預計請假 ${hours} 小時（${fullDay ? "整天，" : ""}班別 ${assignedShift.name}，午休 ${settings.lunchStart} - ${settings.lunchEnd}${skippedDays ? `，略過 ${skippedDays} 天休息日` : ""}）${regionalDates.length ? `。已略過適用的颱風假 ${regionalDates.join("、")}` : ""}${unitWarning}`;
}

function calculateWorkingLeaveHours(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || end <= start) return 0;
  let total = 0;
  const cursor = new Date(start);
  cursor.setHours(0, 0, 0, 0);
  const finalDay = new Date(end);
  finalDay.setHours(0, 0, 0, 0);

  while (cursor <= finalDay) {
    const dateKey = todayKey(cursor);
    if (isRestDay(cursor, dateKey)) {
      cursor.setDate(cursor.getDate() + 1);
      continue;
    }
    const workStart = timeToDate(dateKey, assignedShift.workStart);
    const workEnd = timeToDate(dateKey, effectiveShiftEnd(dateKey));
    const lunchStart = timeToDate(dateKey, settings.lunchStart);
    const lunchEnd = timeToDate(dateKey, settings.lunchEnd);

    const segmentStart = maxDate(start, workStart);
    const segmentEnd = minDate(end, workEnd);
    let dayHours = hoursBetween(segmentStart, segmentEnd);
    dayHours -= overlapHours(segmentStart, segmentEnd, lunchStart, lunchEnd);
    dayHours = Math.max(0, Math.min(dayHours, Number(settings.standardHours || 8)));
    total += dayHours;
    cursor.setDate(cursor.getDate() + 1);
  }

  return Number(total.toFixed(2));
}

function countSkippedRestDays(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || end <= start) return 0;
  let count = 0;
  const cursor = new Date(start);
  cursor.setHours(0, 0, 0, 0);
  const finalDay = new Date(end);
  finalDay.setHours(0, 0, 0, 0);

  while (cursor <= finalDay) {
    const dateKey = todayKey(cursor);
    if (isRestDay(cursor, dateKey)) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }

  return count;
}

function isRestDay(date, dateKey = todayKey(date)) {
  if (findTyphoonDay(dateKey, settings.typhoonDays, profile.workRegion)) return true;
  if (configuredMakeupWorkDates().has(dateKey)) return false;
  return isWeekend(date) || configuredHolidayDates().has(dateKey);
}

function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

function configuredHolidayDates() {
  return new Set(Array.isArray(settings.holidayDates) ? settings.holidayDates : []);
}

function configuredMakeupWorkDates() {
  return new Set(Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : []);
}

function isWholeHourValue(value) {
  return Math.abs(value - Math.round(value)) < 0.0001;
}

function overlapHours(start, end, blockStart, blockEnd) {
  return hoursBetween(maxDate(start, blockStart), minDate(end, blockEnd));
}

function maxDate(a, b) {
  return a > b ? a : b;
}

function minDate(a, b) {
  return a < b ? a : b;
}

function getAssignedShift() {
  const shifts = Array.isArray(settings.workShifts) && settings.workShifts.length
    ? settings.workShifts
    : [{ id: "default", name: "預設班別", workStart: settings.workStart || "09:00", workEnd: settings.workEnd || "18:00" }];
  return shifts.find((shift) => shift.id === profile.defaultShiftId) || shifts[0];
}

function isTimeRangeValid(start, end) {
  return timeToMinutes(end) > timeToMinutes(start);
}

function timeToMinutes(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function toDatetimeLocalValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

qs("#startTime").addEventListener("change", () => {
  syncMinimumEndTime();
  updateLeaveHoursPreview();
});
qs("#endTime").addEventListener("change", updateLeaveHoursPreview);
qs("#leaveFullDay").addEventListener("change", syncLeaveInputMode);
qs("#leaveStartDate").addEventListener("change", () => {
  syncMinimumEndDate();
  updateLeaveHoursPreview();
});
qs("#leaveEndDate").addEventListener("change", updateLeaveHoursPreview);
syncLeaveInputMode();
await render();
mountSheepSeason();
