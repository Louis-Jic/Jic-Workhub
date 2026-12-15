import { workRegionLabel } from "./work-regions.js";

let nextDialogId = 0;

const DAY_TYPES = Object.freeze({
  holiday: "國定／補假",
  company_rest: "公司休息日",
  makeup_workday: "補班日"
});

function officialSourceUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:" || url.hostname !== "www.dgpa.gov.tw"
      || url.username || url.password || (url.port && url.port !== "443")) return null;
    return url.href;
  } catch {
    return null;
  }
}

function validatePreview(value, year) {
  if (!value || String(value.year) !== year
    || !Array.isArray(value.additions) || !Array.isArray(value.conflicts)) {
    throw new Error("取得的預覽內容不完整或年度不符，請重新載入。");
  }
  for (const item of [...value.additions, ...value.conflicts]) {
    const date = String(item?.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(`${year}-`)
      || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))
      || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
      throw new Error("預覽包含不屬於所選年度的日期，未進行匯入。");
    }
  }
  if (value.additions.some((item) => !Object.hasOwn(DAY_TYPES, item.type))) {
    throw new Error("預覽含有無法辨識的假日類型，未進行匯入。");
  }
  return value;
}

export function createTaiwanHolidayImportDialog({ dialog, loadPreview, saveImport, onSaved }) {
  const doc = dialog.ownerDocument;
  const titleId = `taiwan-holiday-import-title-${++nextDialogId}`;
  const descriptionId = `${titleId}-description`;
  dialog.setAttribute("aria-labelledby", titleId);
  dialog.setAttribute("aria-describedby", descriptionId);
  dialog.innerHTML = `
    <div class="d-flex align-items-center justify-content-between gap-3 p-3 border-bottom">
      <h2 class="h5 mb-0" data-import-title></h2>
      <button class="btn-close" type="button" data-import-close aria-label="關閉匯入預覽"></button>
    </div>
    <div class="p-3 overflow-auto" style="max-height:65dvh">
      <p class="small mb-2" data-import-description>確認後，新增的日期會儲存至年度行事曆並套用至出勤。已設定的休假、補班及提早下班日期會保留。</p>
      <p class="small mb-3" data-import-source hidden></p>
      <p class="mb-0" role="status" aria-live="polite" data-import-status></p>
      <div class="alert alert-danger mt-3 mb-0 text-break" role="alert" data-import-error hidden></div>
      <div data-import-preview hidden>
        <p class="alert alert-info mt-3 mb-3" data-import-summary></p>
        <h3 class="h6" data-import-conflicts-title></h3>
        <p class="small text-muted">下列日期已有設定，本次會略過並保留原內容。</p>
        <ul class="list-group mb-4" data-import-conflicts></ul>
        <h3 class="h6" data-import-additions-title></h3>
        <ul class="list-group" data-import-additions></ul>
      </div>
    </div>
    <div class="d-flex gap-2 justify-content-end flex-wrap p-3 border-top">
      <button class="btn btn-outline-primary" type="button" data-import-retry hidden>重新載入預覽</button>
      <button class="btn btn-outline-secondary" type="button" data-import-cancel>取消</button>
      <button class="btn btn-primary" type="button" data-import-confirm disabled>確認匯入</button>
    </div>`;

  const find = (name) => dialog.querySelector(`[data-import-${name}]`);
  const title = find("title");
  title.id = titleId;
  find("description").id = descriptionId;
  const closeButton = find("close");
  const cancelButton = find("cancel");
  const confirmButton = find("confirm");
  const retryButton = find("retry");
  const status = find("status");
  const errorHost = find("error");
  let generation = 0;
  let selectedYear = "";
  let preview = null;
  let loading = false;
  let saving = false;

  function updateControls() {
    closeButton.disabled = saving;
    cancelButton.disabled = saving;
    retryButton.disabled = loading || saving;
    confirmButton.disabled = loading || saving || !preview?.additions.length;
    confirmButton.textContent = saving ? "正在匯入…" : "確認匯入";
    dialog.setAttribute("aria-busy", String(loading || saving));
  }

  function showError(message) {
    errorHost.textContent = message;
    errorHost.hidden = false;
  }

  function invalidate() {
    generation += 1;
    preview = null;
    loading = false;
  }

  function close() {
    if (saving) return;
    invalidate();
    if (dialog.open) dialog.close();
  }

  function element(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function renderPreview(result) {
    const sourceHost = find("source");
    sourceHost.replaceChildren();
    const sourceUrl = officialSourceUrl(result.sourceUrl);
    if (sourceUrl) {
      const link = element("a", "text-break", "查看政府官方資料來源");
      link.href = sourceUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      sourceHost.append(link);
      sourceHost.hidden = false;
    } else {
      sourceHost.hidden = true;
    }

    const unchanged = Math.max(0, Math.floor(Number(result.unchangedCount) || 0));
    find("summary").textContent = `預計新增 ${result.additions.length} 筆，內容相同 ${unchanged} 筆，衝突 ${result.conflicts.length} 筆。`;
    find("additions-title").textContent = `即將新增（${result.additions.length} 筆）`;
    find("conflicts-title").textContent = `略過的衝突日期（${result.conflicts.length} 筆）`;

    const additions = find("additions");
    additions.replaceChildren();
    for (const item of result.additions) {
      const row = element("li", "list-group-item py-2");
      const heading = element("div", "d-flex flex-wrap align-items-baseline gap-2");
      heading.append(
        element("strong", "text-nowrap", item.date),
        element("span", "text-break", item.name || "未命名假日"),
        element("span", "small text-muted", DAY_TYPES[item.type])
      );
      row.append(heading);
      additions.append(row);
    }
    if (!result.additions.length) additions.append(element("li", "list-group-item text-muted", "沒有需要新增的日期。"));

    const conflicts = find("conflicts");
    conflicts.replaceChildren();
    for (const item of result.conflicts) {
      const row = element("li", "list-group-item");
      const heading = element("div", "d-flex flex-column flex-sm-row gap-1 gap-sm-3");
      heading.append(element("strong", "text-nowrap", item.date), element("span", "text-break", `來源：${item.name || "未命名假日"}`));
      row.append(heading);
      if (item.existingDay) {
        row.append(element("div", "small mt-1 text-break", `現行：${DAY_TYPES[item.existingDay.type] || "既有日期設定"}／${item.existingDay.name || "未命名"}`));
      }
      if (item.existingClosure) {
        row.append(element("div", "small mt-1 text-break", `現行提早下班：${item.existingClosure.time || "未設定時間"}／${item.existingClosure.reason || "未填原因"}`));
      }
      if (item.existingTyphoon) {
        const regions = (item.existingTyphoon.regions || []).map(workRegionLabel).join("、");
        row.append(element("div", "small mt-1 text-break", `現行颱風假（${regions}）／${item.existingTyphoon.name || "颱風假"}`));
      }
      row.append(element("div", "small text-success mt-1", "保留現行設定，此日期不匯入。"));
      conflicts.append(row);
    }
    if (!result.conflicts.length) conflicts.append(element("li", "list-group-item text-muted", "沒有衝突日期。"));
    find("preview").hidden = false;
  }

  async function open(year) {
    if (saving) return;
    const token = ++generation;
    selectedYear = String(year ?? "").trim();
    preview = null;
    loading = true;
    title.textContent = `${selectedYear} 年台灣國定假日匯入`;
    cancelButton.textContent = "取消";
    find("preview").hidden = true;
    find("source").hidden = true;
    errorHost.hidden = true;
    retryButton.hidden = true;
    status.textContent = "正在讀取官方假日與現有年度設定，尚未寫入資料…";
    updateControls();
    if (!dialog.open) dialog.showModal();
    try {
      if (!/^\d{4}$/.test(selectedYear) || Number(selectedYear) < 2000 || Number(selectedYear) > 2100) {
        throw new Error("請選擇 2000 至 2100 年之間的年度。");
      }
      const result = await loadPreview(selectedYear);
      if (token !== generation || !dialog.open) return;
      preview = validatePreview(result, selectedYear);
      renderPreview(preview);
      status.textContent = preview.additions.length ? "請核對下方內容後再確認匯入。" : "沒有可新增的假日，無須匯入。";
    } catch (error) {
      if (token !== generation || !dialog.open) return;
      preview = null;
      status.textContent = "預覽未完成，年度行事曆未變更。";
      showError(error?.message || "無法取得匯入預覽，請稍後重試。");
      retryButton.hidden = false;
    } finally {
      if (token === generation) {
        loading = false;
        updateControls();
      }
    }
  }

  closeButton.addEventListener("click", close);
  cancelButton.addEventListener("click", close);
  retryButton.addEventListener("click", () => { void open(selectedYear); });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (saving) dialog.showModal();
    else invalidate();
  });
  confirmButton.addEventListener("click", async () => {
    if (saving || loading || !preview?.additions.length || !dialog.open) return;
    const confirmedPreview = preview;
    saving = true;
    errorHost.hidden = true;
    retryButton.hidden = true;
    status.textContent = "正在匯入，完成前請勿關閉此視窗…";
    updateControls();
    let result;
    try {
      result = await saveImport(confirmedPreview);
    } catch (error) {
      saving = false;
      preview = null;
      status.textContent = "未取得匯入成功確認，請重新載入預覽後再試。";
      showError(error?.message || "匯入未完成，請重新載入預覽。");
      retryButton.hidden = false;
      updateControls();
      return;
    }
    preview = null;
    try {
      if (onSaved) await onSaved(result);
    } catch (error) {
      saving = false;
      status.textContent = "假日已匯入完成。";
      showError(`更新畫面失敗，請重新整理頁面：${error?.message || "無法更新年度清單。"}`);
      cancelButton.textContent = "關閉";
      updateControls();
      return;
    }
    saving = false;
    close();
  });

  return open;
}
