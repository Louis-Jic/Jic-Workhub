import { EMPLOYEE_IMPORT_FIELDS, parseEmployeeImportCsv } from "./employee-transfer-csv.js";
import { workRegionLabel } from "./work-regions.js";

const MAX_FILE_BYTES = 512 * 1024;

export function createEmployeeImportDialog({ dialog, previewImport, saveImport, onSaved }) {
  const doc = dialog.ownerDocument;
  dialog.setAttribute("aria-labelledby", "employeeImportTitle");
  dialog.setAttribute("aria-describedby", "employeeImportInstructions");
  dialog.innerHTML = `
    <div class="d-flex align-items-center justify-content-between gap-3 p-3 border-bottom">
      <h2 class="h5 mb-0" id="employeeImportTitle">匯入員工資料</h2>
      <button class="btn-close" type="button" data-import-close aria-label="關閉匯入視窗"></button>
    </div>
    <div class="p-3 overflow-auto" style="max-height: 62dvh;">
      <p class="small mb-2" id="employeeImportInstructions">請以匯出的範本編輯資料，另存為 CSV UTF-8。每次最多 200 位員工，檔案上限 512 KB。依 Email 辨識現有員工，請保留 Email 與員工識別碼。</p>
      <p class="small mb-3">空白欄位會保留原值。到職日期請填西元年/月/日，地區或到職日期填「未設定」可清除。匯入的特休、補休餘額會立即生效，填 0 會歸零。</p>
      <form class="mb-3" data-import-form>
        <label class="form-label" for="employeeImportFile">選擇 CSV UTF-8 檔案</label>
        <div class="d-flex flex-column flex-sm-row gap-2">
          <input class="form-control" id="employeeImportFile" type="file" accept=".csv,text/csv" required>
          <button class="btn btn-outline-primary text-nowrap" type="submit" data-import-review disabled>預覽變更</button>
        </div>
      </form>
      <p class="small mb-0" role="status" data-import-status></p>
      <div class="alert alert-danger mt-3 mb-0 text-break" role="alert" data-import-error hidden></div>
      <section class="mt-3" aria-labelledby="employeeImportProblemsTitle" data-import-problems hidden>
        <h3 class="h6" id="employeeImportProblemsTitle">需要修正的資料</h3>
        <ul class="list-group" data-import-problem-list></ul>
      </section>
      <section class="mt-3" aria-labelledby="employeeImportChangesTitle" data-import-changes hidden>
        <h3 class="h6" id="employeeImportChangesTitle">預計更新</h3>
        <ul class="list-group" data-import-change-list></ul>
      </section>
    </div>
    <div class="d-flex gap-2 justify-content-end flex-wrap p-3 border-top">
      <button class="btn btn-outline-secondary" type="button" data-import-cancel>取消</button>
      <button class="btn btn-primary" type="button" data-import-confirm disabled>確認更新員工資料</button>
    </div>`;

  const find = (name) => dialog.querySelector(`[data-import-${name}]`);
  const fileInput = dialog.querySelector("#employeeImportFile");
  const reviewButton = find("review");
  const confirmButton = find("confirm");
  const closeButton = find("close");
  const cancelButton = find("cancel");
  const errorHost = find("error");
  const status = find("status");
  let generation = 0;
  let prepared = null;
  let loading = false;
  let saving = false;
  let saved = false;

  function updateControls() {
    fileInput.disabled = saving || saved;
    reviewButton.disabled = saving || loading || saved || !fileInput.files.length;
    confirmButton.disabled = saving || loading || !prepared;
    closeButton.disabled = saving;
    cancelButton.disabled = saving;
    cancelButton.textContent = saved ? "關閉" : "取消";
    confirmButton.textContent = saving ? "正在儲存…" : "確認更新員工資料";
    dialog.setAttribute("aria-busy", String(loading || saving));
  }

  function clearPreview() {
    generation += 1;
    prepared = null;
    loading = false;
    status.textContent = "";
    errorHost.hidden = true;
    for (const section of ["problems", "changes"]) {
      find(section).hidden = true;
      find(section === "problems" ? "problem-list" : "change-list").replaceChildren();
    }
  }

  function showError(message) {
    errorHost.textContent = message;
    errorHost.hidden = false;
  }

  function element(tag, className, text) {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function valueLabel(field, value) {
    if (field === "workRegion") return workRegionLabel(value);
    return value === "" || value == null ? "未設定" : String(value);
  }

  function renderPreview({ changes, problems, unchanged }) {
    status.textContent = `預計更新 ${changes.length} 位員工，無變更 ${unchanged} 列，需要修正 ${problems.length} 項。`;
    for (const problem of problems) {
      const line = problem.line ? `第 ${problem.line} 列｜` : "";
      find("problem-list").append(element("li", "list-group-item text-break", `${line}${problem.message}`));
    }
    for (const change of changes) {
      const item = element("li", "list-group-item text-break", "");
      item.append(element("strong", "d-block", `第 ${change.line} 列｜${change.name || change.email}`));
      if (change.name) item.append(element("div", "small muted mb-1", change.email));
      const fields = element("ul", "small mb-0 ps-3", "");
      for (const { field, before, after } of change.fields) {
        const label = EMPLOYEE_IMPORT_FIELDS[field] || field;
        fields.append(element("li", "", `${label}：${valueLabel(field, before)} → ${valueLabel(field, after)}`));
      }
      item.append(fields);
      find("change-list").append(item);
    }
    find("problems").hidden = !problems.length;
    find("changes").hidden = !changes.length;
    if (problems.length) status.textContent += " 請修正檔案後再預覽。";
    else if (!changes.length) status.textContent += " 無須儲存。";
  }

  function close() {
    if (saving) return;
    clearPreview();
    fileInput.value = "";
    dialog.close();
  }

  fileInput.addEventListener("change", () => {
    clearPreview();
    updateControls();
  });
  find("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = fileInput.files[0];
    if (!file || saving || loading || saved) return;
    clearPreview();
    const token = generation;
    loading = true;
    status.textContent = "正在檢查檔案及員工目前的資料…";
    updateControls();
    try {
      if (!/\.csv$/i.test(file.name)) throw new Error("請選擇 .csv 檔案。");
      if (file.size > MAX_FILE_BYTES) throw new Error("CSV 過大，請拆成較小的檔案。");
      const buffer = await file.arrayBuffer();
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch {
        throw new Error("無法讀取檔案，請以 CSV UTF-8 格式另存後再試。");
      }
      const rows = parseEmployeeImportCsv(text);
      if (token !== generation || !dialog.open) return;
      const result = await previewImport(rows);
      if (token !== generation || !dialog.open) return;
      if (!Array.isArray(result?.changes) || !Array.isArray(result.problems) || !Number.isInteger(result.unchanged)) {
        throw new Error("預覽結果不完整，請稍後再試。");
      }
      renderPreview(result);
      if (result.changes.length && !result.problems.length) {
        if (!result.version || typeof result.version !== "string") throw new Error("預覽結果缺少版本，請重新預覽。");
        prepared = { rows, version: result.version };
      }
    } catch (error) {
      if (token !== generation || !dialog.open) return;
      clearPreview();
      showError(error?.message || "無法預覽員工資料。");
      updateControls();
    } finally {
      if (token === generation) {
        loading = false;
        updateControls();
      }
    }
  });

  confirmButton.addEventListener("click", async () => {
    if (!prepared || saving) return;
    const { rows, version } = prepared;
    saving = true;
    errorHost.hidden = true;
    status.textContent = "正在更新員工資料…";
    updateControls();
    let result;
    try {
      result = await saveImport(rows, version);
      if (!Number.isInteger(result?.updated) || result.updated < 1) {
        throw new Error("未能確認員工資料已更新。");
      }
    } catch (error) {
      saving = false;
      clearPreview();
      status.textContent = "未收到更新成功的確認，請重新預覽以核對最新資料。";
      showError(error?.message || "無法確認儲存結果。");
      updateControls();
      return;
    }
    clearPreview();
    saved = true;
    status.textContent = `已更新 ${result.updated} 位員工，正在重新載入清單…`;
    try {
      await onSaved(result);
    } catch {
      saving = false;
      status.textContent = `已更新 ${result.updated} 位員工。`;
      showError("清單重新載入失敗，請重新整理頁面查看最新資料。");
      updateControls();
      return;
    }
    saving = false;
    close();
  });

  closeButton.addEventListener("click", close);
  cancelButton.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });

  return () => {
    saved = false;
    fileInput.value = "";
    clearPreview();
    updateControls();
    dialog.showModal();
  };
}
