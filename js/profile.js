import {
  bindLogout,
  getWorkSettings,
  mountPageShell,
  qs,
  renderShellProfile,
  requireAuth,
  roleLabels,
  showToast,
  updateProfileFields
} from "./app.js";
import { normalizeStartDate } from "./employment.js";
import { workRegionLabel } from "./work-regions.js";

mountPageShell("個人資料", "檢視基本資料、出勤設定與假別餘額");
const profile = await requireAuth();
bindLogout();

qs("#pageContent").innerHTML = `
  <div class="row g-3">
    <div class="col-lg-6">
      <section class="panel p-3 p-md-4 h-100" aria-labelledby="profileBasicTitle">
        <h2 class="h5 mb-3" id="profileBasicTitle">基本資料</h2>
        <form id="profileForm" class="mb-3">
          <label class="form-label" for="name">姓名</label>
          <div class="d-flex gap-2">
            <input class="form-control" id="name" value="${escapeHtml(profile.name || "")}" autocomplete="name" required>
            <button class="btn btn-primary text-nowrap" type="submit">儲存</button>
          </div>
        </form>
        <dl class="row g-3 mb-0">
          ${profileDetails([
            ["Email", profile.email || profile.authUser?.email],
            ["部門", profile.department],
            ["地區", workRegionLabel(profile.workRegion)],
            ["到職日期", normalizeStartDate(profile.startDate)]
          ])}
        </dl>
      </section>
    </div>
    <div class="col-lg-6">
      <section class="panel p-3 p-md-4 h-100" aria-labelledby="profileWorkTitle">
        <h2 class="h5 mb-3" id="profileWorkTitle">職務與出勤</h2>
        <dl class="row g-3 mb-0">
          ${profileDetails([
            ["角色", roleLabels[profile.role]],
            ["工作型態", profile.workMode === "field" ? "外勤" : "內勤"],
            ["直屬主管", profile.managerName],
            ["職務代理人", profile.proxyUserName]
          ])}
          <div class="col-12">
            <dt class="small muted fw-normal mb-1">預設班別</dt>
            <dd class="mb-0 text-break" id="profileWorkShift">${profile.attendanceRequired === false ? "免打卡" : "載入中…"}</dd>
          </div>
        </dl>
      </section>
    </div>
    <div class="col-12">
      <section class="panel p-3 p-md-4" aria-labelledby="profileLeaveTitle">
        <h2 class="h5 mb-3" id="profileLeaveTitle">假別餘額</h2>
        <dl class="row g-3 mb-0">
          ${profileDetails([
            ["特休剩餘", `${profile.annualLeaveHours ?? 0} 小時`],
            ["補休剩餘", `${profile.compensatoryLeaveHours ?? 0} 小時`]
          ])}
        </dl>
      </section>
    </div>
  </div>`;

qs("#profileForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const nameInput = qs("#name");
  const name = nameInput.value.trim();
  if (!name) {
    showToast("請填寫姓名", "warning");
    nameInput.focus();
    return;
  }
  const submitButton = event.currentTarget.querySelector("button[type=submit]");
  submitButton.disabled = true;
  try {
    await updateProfileFields(profile.id, { name });
    renderShellProfile({ ...profile, name });
    nameInput.value = name;
    showToast("個人資料已更新", "success");
  } catch {
    showToast("個人資料儲存失敗，請稍後重試", "danger");
  } finally {
    submitButton.disabled = false;
  }
});

if (profile.attendanceRequired !== false) {
  const shiftDetail = qs("#profileWorkShift");
  try {
    const settings = await getWorkSettings();
    const shifts = Array.isArray(settings.workShifts) && settings.workShifts.length ? settings.workShifts : [
      { id: "shift_0900", name: "日班 09:00", workStart: settings.workStart || "09:00", workEnd: settings.workEnd || "18:00" }
    ];
    const shift = shifts.find((item) => item.id === profile.defaultShiftId);
    shiftDetail.textContent = shift?.name || "尚未設定班別";
    if (shift?.workStart && shift.workEnd) {
      shiftDetail.append(` · ${shift.workStart} 至 ${shift.workEnd}`);
    }
  } catch {
    shiftDetail.textContent = "暫時無法載入班別";
  }
}

function profileDetails(items) {
  return items.map(([label, value]) => `
    <div class="col-sm-6">
      <dt class="small muted fw-normal mb-1">${label}</dt>
      <dd class="mb-0 text-break">${escapeHtml(value || "未設定")}</dd>
    </div>`).join("");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}
