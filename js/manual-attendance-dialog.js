export function validManualAttendanceInput(time, reason) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time || "") && Boolean(String(reason || "").trim());
}

export function requestManualAttendanceCorrection({ userName, date, type, defaultTime = "" }) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "attendance-exception-dialog";
    dialog.setAttribute("aria-labelledby", "manualAttendanceTitle");
    dialog.innerHTML = `<form class="p-3">
      <h2 class="h5" id="manualAttendanceTitle"></h2>
      <p class="small" data-manual-person></p>
      <label class="form-label d-block">實際打卡時間
        <input class="form-control mt-1" type="time" name="time" required>
      </label>
      <p class="small muted">請確認實際時間後補登，系統會保留原始打卡紀錄。</p>
      <label class="form-label d-block">補登原因
        <textarea class="form-control mt-1" name="reason" maxlength="1000" rows="3" required></textarea>
      </label>
      <div class="d-flex gap-2 justify-content-end mt-3">
        <button class="btn btn-outline-secondary" type="button" data-manual-cancel>取消</button>
        <button class="btn btn-primary" type="submit">確認補登</button>
      </div>
    </form>`;
    const form = dialog.querySelector("form");
    dialog.querySelector("h2").textContent = type === "checkOut" ? "補簽退" : "補簽到";
    dialog.querySelector("[data-manual-person]").textContent = `${userName} · ${date}`;
    form.elements.time.value = type === "checkOut" ? "" : defaultTime;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(null); });
    dialog.addEventListener("close", () => finish(null));
    dialog.querySelector("[data-manual-cancel]").addEventListener("click", () => finish(null));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const time = form.elements.time.value;
      const reason = form.elements.reason.value.trim();
      form.elements.reason.setCustomValidity(reason ? "" : "請填寫補登原因。");
      if (!form.reportValidity() || !validManualAttendanceInput(time, reason)) return;
      finish({ time, reason });
    });
    form.elements.reason.addEventListener("input", () => form.elements.reason.setCustomValidity(""));
    document.body.append(dialog);
    dialog.showModal();
    form.elements.time.focus();
  });
}
