import {
  addDoc,
  collection,
  getDocs,
  query,
  serverTimestamp,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { db, requireAuth, bindLogout, mountPageShell, qs, badge, fmtDateTime, getWorkSettings, showToast } from "./app.js";
import { calculateDailyOvertimeHours, fullDayOvertimeRangeValues } from "./overtime-hours.js";
import { overtimePrintDocumentHtml } from "./overtime-print-template.js";
import { mountSheepSeason } from "./sheep-season.js";

mountPageShell("加班申請", "建立加班單並選擇是否轉補休");
const profile = await requireAuth();
const settings = await getWorkSettings();
const maxDailyOvertimeHours = 8;
const assignedShift = getAssignedShift();
bindLogout();

qs("#pageContent").innerHTML = `
  <div class="row g-3">
    <div class="col-lg-5" data-sheep-space="request">
      <form class="panel p-3" id="overtimeForm">
        <h2 class="h5 mb-3">新增加班單</h2>
        <div class="form-check form-switch mb-3">
          <input class="form-check-input" id="overtimeFullDay" type="checkbox" role="switch" checked>
          <label class="form-check-label fw-semibold" for="overtimeFullDay">整天加班</label>
        </div>
        <div id="overtimeDateTimeFields">
          <div class="mb-3"><label class="form-label" for="startTime">開始時間</label><input class="form-control" id="startTime" type="datetime-local" required></div>
          <div class="mb-3"><label class="form-label" for="endTime">結束時間</label><input class="form-control" id="endTime" type="datetime-local" required></div>
        </div>
        <div class="row g-3 mb-3" id="overtimeFullDayFields" hidden>
          <div class="col-sm-6"><label class="form-label" for="overtimeStartDate">開始日期</label><input class="form-control" id="overtimeStartDate" type="date"></div>
          <div class="col-sm-6"><label class="form-label" for="overtimeEndDate">結束日期</label><input class="form-control" id="overtimeEndDate" type="date"></div>
        </div>
        <div class="form-text mb-3">最少加班 1 小時、每天最多 ${maxDailyOvertimeHours} 小時，多天會逐日加總；跨過午休 ${settings.lunchStart || "12:00"}–${settings.lunchEnd || "13:00"} 會自動扣除。</div>
        <div class="alert alert-info py-2" id="overtimeHoursPreview">請選擇開始與結束時間。</div>
        <div class="mb-3">
          <label class="form-label" for="location">地點</label>
          <input class="form-control" id="location" type="text" maxlength="100" placeholder="例如：公司、台北客戶辦公室" required>
        </div>
        <div class="mb-3"><label class="form-label" for="reason">原因</label><textarea class="form-control" id="reason" rows="3" required></textarea></div>
        <div class="form-check form-switch mb-3">
          <input class="form-check-input" type="checkbox" id="convertToCompTime" checked>
          <label class="form-check-label" for="convertToCompTime">核准後轉為補休</label>
        </div>
        <button class="btn btn-primary w-100">送出申請</button>
      </form>
    </div>
    <div class="col-lg-7" data-sheep-space="request">
      <div class="panel p-3">
        <h2 class="h5 mb-3">我的加班紀錄</h2>
        <div class="table-responsive"><table class="table align-middle mb-0">
          <thead><tr><th>時間</th><th>地點</th><th>時數</th><th>補休</th><th>狀態</th><th>列印</th></tr></thead>
          <tbody id="rows"></tbody>
        </table></div>
      </div>
    </div>
  </div>`;

qs("#overtimeForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { start, end } = selectedOvertimeRange();
  const hours = calculateDailyOvertimeHours(start, end, settings.lunchStart || "12:00", settings.lunchEnd || "13:00");
  if (!isAssignedShiftValid() && qs("#overtimeFullDay").checked) {
    showToast("班別時間設定錯誤，請管理員修正上班與下班時間", "danger");
    return;
  }
  if (hours < 1) {
    showToast("加班時間最少要 1 小時", "warning");
    return;
  }
  await addDoc(collection(db, "overtimeRequests"), {
    userId: profile.id,
    userName: profile.name,
    department: profile.department || "",
    managerId: profile.managerId || "",
    managerName: profile.managerName || "",
    startTime: start,
    endTime: end,
    hours: Number(hours.toFixed(2)),
    location: qs("#location").value.trim(),
    reason: qs("#reason").value.trim(),
    convertToCompTime: qs("#convertToCompTime").checked,
    status: "pending",
    approvedBy: "",
    approvedAt: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  event.target.reset();
  qs("#convertToCompTime").checked = true;
  syncOvertimeInputMode();
  showToast("加班申請已送出", "success");
  await render();
});

async function render() {
  try {
    const snap = await getDocs(query(
      collection(db, "overtimeRequests"),
      where("userId", "==", profile.id)
    ));
    const rows = snap.docs
      .map((item) => ({ ...item.data(), id: item.id }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    qs("#rows").innerHTML = rows.length
      ? rows.map((row) => {
        return `<tr>
          <td>${fmtDateTime(row.startTime)}<br><span class="muted">${fmtDateTime(row.endTime)}</span></td>
          <td>${escapeHtml(row.location || "-")}</td>
          <td>${storedOvertimeHours(row.hours)}</td>
          <td>${row.convertToCompTime ? "是" : "否"}</td>
          <td>${badge(row.status)}${row.status === "voided" && row.voidReason ? `<div class="small text-danger mt-1">無效原因：${escapeHtml(row.voidReason)}</div>` : ""}</td>
          <td><button class="btn btn-sm btn-outline-primary" type="button" data-print-overtime="${row.id}">列印PDF</button></td>
        </tr>`;
      }).join("")
      : `<tr><td colspan="6" class="muted">尚無加班紀錄</td></tr>`;

    qs("#rows").querySelectorAll("[data-print-overtime]").forEach((button) => {
      const row = rows.find((item) => item.id === button.dataset.printOvertime);
      button.addEventListener("click", () => openOvertimePrintView(row));
    });
  } catch (error) {
    qs("#rows").innerHTML = `<tr><td colspan="6" class="text-danger">讀取加班紀錄失敗：${error.message}</td></tr>`;
  }
}

function openOvertimePrintView(row) {
  if (!row) return;
  const popup = window.open("", "_blank", "width=980,height=760");
  if (!popup) {
    showToast("瀏覽器封鎖了列印視窗，請允許彈出視窗後再試一次。", "warning");
    return;
  }
  popup.document.open();
  popup.document.write(overtimePrintDocumentHtml(row, {
    fallbackName: profile.name,
    fallbackDepartment: profile.department
  }));
  popup.document.close();
  popup.focus();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function toMillis(value) {
  if (!value) return 0;
  if (value.toMillis) return value.toMillis();
  if (value.toDate) return value.toDate().getTime();
  return new Date(value).getTime();
}

function syncMinimumEndTime() {
  const startInput = qs("#startTime");
  const endInput = qs("#endTime");
  if (!startInput.value) return;
  const minEnd = new Date(startInput.value);
  minEnd.setHours(minEnd.getHours() + 1);
  endInput.min = toDatetimeLocalValue(minEnd);
  if (!endInput.value || new Date(endInput.value) < minEnd) {
    endInput.value = endInput.min;
  }
}

function storedOvertimeHours(hours) {
  const value = Number(hours);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function getAssignedShift() {
  const shifts = Array.isArray(settings.workShifts) && settings.workShifts.length
    ? settings.workShifts
    : [{ id: "default", workStart: settings.workStart || "09:00", workEnd: settings.workEnd || "18:00" }];
  return shifts.find((shift) => shift.id === profile.defaultShiftId) || shifts[0];
}

function isAssignedShiftValid() {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(assignedShift.workStart || "")
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(assignedShift.workEnd || "")
    && assignedShift.workEnd > assignedShift.workStart;
}

function selectedOvertimeRange() {
  if (!qs("#overtimeFullDay").checked) {
    return { start: new Date(qs("#startTime").value), end: new Date(qs("#endTime").value) };
  }
  const range = fullDayOvertimeRangeValues({
    startDate: qs("#overtimeStartDate").value,
    endDate: qs("#overtimeEndDate").value,
    workStart: assignedShift.workStart,
    workEnd: assignedShift.workEnd
  });
  return { start: new Date(range?.startValue || ""), end: new Date(range?.endValue || "") };
}

function syncMinimumEndDate() {
  const startDate = qs("#overtimeStartDate");
  const endDate = qs("#overtimeEndDate");
  endDate.min = startDate.value;
  if (startDate.value && (!endDate.value || endDate.value < startDate.value)) {
    endDate.value = startDate.value;
  }
}

function syncOvertimeInputMode() {
  const fullDay = qs("#overtimeFullDay").checked;
  const startTime = qs("#startTime");
  const endTime = qs("#endTime");
  const startDate = qs("#overtimeStartDate");
  const endDate = qs("#overtimeEndDate");

  if (fullDay) {
    startDate.value ||= startTime.value.slice(0, 10);
    endDate.value ||= endTime.value.slice(0, 10) || startDate.value;
    syncMinimumEndDate();
  } else if (startDate.value && endDate.value && isAssignedShiftValid()) {
    startTime.value = `${startDate.value}T${assignedShift.workStart}`;
    endTime.value = `${endDate.value}T${assignedShift.workEnd}`;
    syncMinimumEndTime();
  }

  qs("#overtimeDateTimeFields").hidden = fullDay;
  qs("#overtimeFullDayFields").hidden = !fullDay;
  startTime.required = !fullDay;
  endTime.required = !fullDay;
  startDate.required = fullDay;
  endDate.required = fullDay;
  updateHoursPreview();
}

function updateHoursPreview() {
  const preview = qs("#overtimeHoursPreview");
  const fullDay = qs("#overtimeFullDay").checked;
  if (fullDay && !isAssignedShiftValid()) {
    preview.textContent = "班別時間設定錯誤，請管理員修正上班與下班時間。";
    preview.className = "alert alert-danger py-2";
    return;
  }
  const hasRange = fullDay
    ? qs("#overtimeStartDate").value && qs("#overtimeEndDate").value
    : qs("#startTime").value && qs("#endTime").value;
  if (!hasRange) {
    preview.textContent = `請選擇開始與結束${fullDay ? "日期" : "時間"}。`;
    preview.className = "alert alert-info py-2";
    return;
  }
  const { start, end } = selectedOvertimeRange();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    preview.textContent = "請選擇有效的開始與結束時間。";
    preview.className = "alert alert-warning py-2";
    return;
  }
  const hours = calculateDailyOvertimeHours(start, end, settings.lunchStart || "12:00", settings.lunchEnd || "13:00");
  preview.textContent = `預計加班時數：${hours} 小時（${fullDay ? "整天；" : ""}已扣除午休，每天最多 ${maxDailyOvertimeHours} 小時）`;
  preview.className = hours >= 1 ? "alert alert-info py-2" : "alert alert-warning py-2";
}

function toDatetimeLocalValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

qs("#startTime").addEventListener("change", () => {
  syncMinimumEndTime();
  updateHoursPreview();
});
qs("#endTime").addEventListener("change", updateHoursPreview);
qs("#overtimeFullDay").addEventListener("change", syncOvertimeInputMode);
qs("#overtimeStartDate").addEventListener("change", () => {
  syncMinimumEndDate();
  updateHoursPreview();
});
qs("#overtimeEndDate").addEventListener("change", updateHoursPreview);
syncOvertimeInputMode();
await render();
mountSheepSeason();
