let nextDialogId = 0;

const LEAVE_LABELS = Object.freeze({ annual: "特休", compensatory: "補休" });
const refundTimeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  dateStyle: "short",
  timeStyle: "short"
});

function refundTimeText(value) {
  if (!value) return "";
  const seconds = value.seconds ?? value._seconds;
  const date = typeof seconds === "number" ? new Date(seconds * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? "" : refundTimeFormat.format(date);
}

export function createTyphoonLeaveRefundDialog({ dialog, loadPreview, saveRefund, onSaved }) {
  const doc = dialog.ownerDocument;
  const id = `typhoon-refund-${++nextDialogId}`;
  dialog.setAttribute("aria-labelledby", `${id}-title`);
  dialog.setAttribute("aria-describedby", `${id}-description`);
  dialog.innerHTML = `
    <div class="d-flex align-items-center justify-content-between gap-3 p-3 border-bottom">
      <h2 class="h5 mb-0" id="${id}-title">颱風假歸還時數</h2>
      <button class="btn-close" type="button" data-refund-close aria-label="關閉歸還視窗"></button>
    </div>
    <div class="p-3 overflow-auto" style="max-height:65dvh">
      <p class="small mb-2" id="${id}-description">確認後，歸還時數會加回員工的假別餘額，原假單會保留。</p>
      <p class="mb-2" role="status" data-refund-status></p>
      <div class="alert alert-danger mb-3 text-break" role="alert" data-refund-error hidden></div>
      <div data-refund-preview hidden>
        <p class="alert alert-info mb-3" data-refund-summary></p>
        <form class="row g-3 mb-3" id="${id}-form" data-refund-form hidden>
          <div class="col-sm-7">
            <label class="form-label" for="${id}-date">歸還日期</label>
            <select class="form-select" id="${id}-date" data-refund-date required></select>
          </div>
          <div class="col-sm-5">
            <label class="form-label" for="${id}-hours">歸還時數</label>
            <input class="form-control" id="${id}-hours" type="number" min="0.01" step="0.01" inputmode="decimal" data-refund-hours aria-describedby="${id}-limit" required>
            <div class="form-text" id="${id}-limit" data-refund-limit aria-live="polite"></div>
          </div>
          <div class="col-12">
            <label class="form-label" for="${id}-reason">歸還原因</label>
            <textarea class="form-control" id="${id}-reason" maxlength="300" rows="2" data-refund-reason required></textarea>
          </div>
        </form>
        <h3 class="h6">歸還紀錄</h3>
        <ul class="list-group" data-refund-history></ul>
      </div>
    </div>
    <div class="d-flex gap-2 justify-content-end flex-wrap p-3 border-top">
      <button class="btn btn-outline-primary" type="button" data-refund-retry hidden>重新載入</button>
      <button class="btn btn-outline-secondary" type="button" data-refund-cancel>取消</button>
      <button class="btn btn-primary" type="submit" form="${id}-form" data-refund-confirm disabled>確認歸還</button>
    </div>`;

  const find = (name) => dialog.querySelector(`[data-refund-${name}]`);
  const form = find("form");
  const dateSelect = find("date");
  const hoursInput = find("hours");
  const reasonInput = find("reason");
  const errorHost = find("error");
  const status = find("status");
  const retryButton = find("retry");
  const cancelButton = find("cancel");
  const closeButton = find("close");
  const confirmButton = find("confirm");
  let request = null;
  let dates = [];
  let generation = 0;
  let loading = false;
  let saving = false;

  function selectedDate() {
    return dates.find((item) => item.date === dateSelect.value);
  }

  function updateControls() {
    const eligibleDate = selectedDate();
    closeButton.disabled = saving;
    cancelButton.disabled = saving;
    retryButton.disabled = loading || saving;
    dateSelect.disabled = loading || saving;
    hoursInput.disabled = loading || saving || !eligibleDate;
    reasonInput.disabled = loading || saving;
    confirmButton.disabled = loading || saving || !eligibleDate;
    confirmButton.textContent = saving ? "正在歸還…" : "確認歸還";
    dialog.setAttribute("aria-busy", String(loading || saving));
  }

  function updateDateLimit() {
    const eligibleDate = selectedDate();
    hoursInput.value = "";
    hoursInput.max = eligibleDate?.maxHours ?? "";
    find("limit").textContent = eligibleDate ? `這一天最多可歸還 ${eligibleDate.maxHours} 小時。` : "請先選擇日期。";
    updateControls();
  }

  function showError(error, fallback) {
    errorHost.textContent = error?.message || fallback;
    errorHost.hidden = false;
  }

  function close() {
    if (saving) return;
    if (dialog.open) dialog.close();
    generation += 1;
    dates = [];
    loading = false;
  }

  function appendHistory(refunds) {
    const history = find("history");
    history.replaceChildren();
    for (const refund of refunds) {
      const item = doc.createElement("li");
      item.className = "list-group-item";
      const heading = doc.createElement("strong");
      heading.textContent = `${refund.date}　歸還 ${refund.hours} 小時`;
      const reason = doc.createElement("div");
      reason.className = "text-break";
      reason.textContent = refund.reason || "—";
      const byline = doc.createElement("div");
      byline.className = "text-break small text-muted";
      byline.textContent = [refund.actorName || refund.actorId || "—", refundTimeText(refund.refundedAt)].filter(Boolean).join(" · ");
      item.append(heading, reason, byline);
      history.append(item);
    }
    if (!refunds.length) {
      const empty = doc.createElement("li");
      empty.className = "list-group-item text-muted";
      empty.textContent = "目前沒有歸還紀錄。";
      history.append(empty);
    }
  }

  async function open(nextRequest) {
    if (saving) return;
    const token = ++generation;
    request = nextRequest;
    dates = [];
    loading = true;
    form.reset();
    dateSelect.replaceChildren();
    cancelButton.textContent = "取消";
    find("preview").hidden = true;
    errorHost.hidden = true;
    retryButton.hidden = true;
    status.textContent = "正在核對假單與可歸還的日期…";
    updateControls();
    if (!dialog.open) dialog.showModal();
    try {
      const result = await loadPreview(nextRequest.id);
      if (token !== generation || !dialog.open) return;
      if (!result || result.requestId !== nextRequest.id || !Array.isArray(result.dates) || !Array.isArray(result.refunds)) {
        throw new Error("假單預覽資料不符，請重新載入。");
      }
      dates = result.dates.filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item?.date)
        && Number.isFinite(item.maxHours) && item.maxHours > 0);
      const leaveLabel = LEAVE_LABELS[result.leaveType] || LEAVE_LABELS[nextRequest.leaveType] || "假單";
      find("summary").textContent = `${nextRequest.userName || "員工"} · ${leaveLabel} · 原核准 ${result.originalHours} 小時 · 已歸還 ${result.refundedHours} 小時 · 尚未歸還 ${result.remainingHours} 小時`;
      const placeholder = doc.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "請選擇日期";
      dateSelect.append(placeholder);
      for (const { date, maxHours } of dates) {
        const option = doc.createElement("option");
        option.value = date;
        option.textContent = `${date}（最多 ${maxHours} 小時）`;
        dateSelect.append(option);
      }
      if (dates.length === 1) dateSelect.value = dates[0].date;
      updateDateLimit();
      appendHistory(result.refunds);
      find("preview").hidden = false;
      form.hidden = !dates.length;
      status.textContent = dates.length ? "請核對日期、時數及原因後再確認。" : "這張假單目前沒有可歸還的颱風假時數。";
    } catch (error) {
      if (token !== generation || !dialog.open) return;
      status.textContent = "假單預覽未完成。";
      showError(error, "無法載入假單預覽，請重試。");
      retryButton.hidden = false;
    } finally {
      if (token === generation) {
        loading = false;
        updateControls();
      }
    }
  }

  dateSelect.addEventListener("change", updateDateLimit);
  closeButton.addEventListener("click", close);
  cancelButton.addEventListener("click", close);
  retryButton.addEventListener("click", () => { void open(request); });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const eligibleDate = selectedDate();
    if (loading || saving || !eligibleDate || !dialog.open) return;
    const hours = hoursInput.valueAsNumber;
    const reason = reasonInput.value.trim();
    if (!Number.isFinite(hours) || hours <= 0 || hours > eligibleDate.maxHours || !reason || reason.length > 300) {
      showError(null, "請填寫有效的歸還時數與原因。");
      return;
    }
    saving = true;
    errorHost.hidden = true;
    status.textContent = "正在儲存歸還紀錄…";
    updateControls();
    let result;
    try {
      result = await saveRefund({ requestId: request.id, date: eligibleDate.date, hours, reason });
    } catch (error) {
      saving = false;
      dates = [];
      form.hidden = true;
      retryButton.hidden = false;
      status.textContent = "未取得歸還成功確認，請重新載入後先核對歸還紀錄。";
      showError(error, "無法完成歸還，請重試。");
      updateControls();
      return;
    }
    try {
      if (onSaved) await onSaved(result);
    } catch (error) {
      saving = false;
      dates = [];
      form.hidden = true;
      status.textContent = "已歸還時數。";
      showError(error, "畫面更新失敗，請重新整理。");
      cancelButton.textContent = "關閉";
      updateControls();
      return;
    }
    saving = false;
    close();
  });

  return open;
}
