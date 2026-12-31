import { leaveApproverName as requestApproverName, leavePrintFormHtml, leavePrintStyles } from "./leave-print-template.js";
import { overtimePrintFormHtml, overtimePrintStyles } from "./overtime-print-template.js";

function userFor(usersById, id) {
  return id && Object.hasOwn(usersById, id) ? usersById[id] : null;
}

export function orderedRequestEntries(requests, usersById) {
  return requests.map((row) => {
    const user = userFor(usersById, row.userId);
    const number = user?.employeeNumber;
    const start = row.startTime?.toDate?.() ?? new Date(row.startTime);
    return {
      row,
      user,
      employeeNumber: Number.isSafeInteger(number) && number >= 0 ? number : null,
      group: String(row.userId || [row.department, row.userName].join("/")),
      start: start.getTime()
    };
  }).sort((a, b) =>
    (a.employeeNumber ?? Infinity) - (b.employeeNumber ?? Infinity)
    || a.group.localeCompare(b.group, "zh-Hant")
    || a.start - b.start
    || String(a.row.id).localeCompare(String(b.row.id))
  );
}

// 舊單可能只存核准人帳號。沿用單張列印的比對規則，每個缺少姓名的帳號最多補讀一次。
export async function monthlyApprovers(requests, usersById, viewer, loadApprover) {
  const ids = new Set(requests
    .filter((row) => row.status === "approved" && !requestApproverName(row))
    .map((row) => row.approvedBy)
    .filter((id) => typeof id === "string" && id && !id.includes("/")));
  const approvers = new Map();
  await Promise.all(Array.from(ids, async (id) => {
    const known = id === viewer.id ? viewer : userFor(usersById, id);
    try {
      approvers.set(id, known || await loadApprover(id));
    } catch {
      // 主管可能無權查閱跨部門核准人，這種情況保持簽章空白。
      approvers.set(id, null);
    }
  }));
  return approvers;
}

function previewHtml(isLeave, label) {
  const sheet = isLeave ? ".leave-print-sheet" : ".overtime-print-sheet";
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>整月${label}列印預覽</title>
  <style>
    ${isLeave ? leavePrintStyles : overtimePrintStyles}
    body { margin: 0; background: #edf1f6; color: #132b43; font: 15px "Microsoft JhengHei", sans-serif; }
    header { position: sticky; top: 0; z-index: 1; background: white; border-bottom: 1px solid #d5dfe9; }
    .controls { max-width: 210mm; margin: auto; display: flex; align-items: center; gap: 12px; padding: 14px; flex-wrap: wrap; }
    h1 { font-size: 18px; margin: 0 0 4px; }
    .heading { margin-right: auto; }
    #count { font-size: 13px; color: #54687d; }
    button { font: inherit; padding: 8px 12px; border-radius: 6px; border: 1px solid #0d6efd; cursor: pointer; color: white; background: #0d6efd; }
    button:disabled { opacity: .5; cursor: default; }
    .paper { width: 210mm; min-height: 297mm; margin: 18px auto; padding: 9mm 12mm; background: white; box-shadow: 0 3px 14px #132b431a; }
    ${sheet} { padding-top: 4mm; break-inside: avoid; }
    ${sheet} .form-copy { min-height: 0; padding: 0; }
    ${sheet} .document-id { display: flex; align-items: baseline; justify-content: space-between; gap: 4mm; font-size: 9pt; overflow-wrap: anywhere; }
    .batch-meta { white-space: nowrap; font-size: 10pt; }
    ${sheet} .period-label { padding-inline: 1mm; font-size: 10.5pt; }
    .overtime-print-sheet .center:not(.date-cell, .hours-cell) { padding-inline: 1mm; font-size: 10.5pt; }
    ${sheet}.compact .company { margin-bottom: 1mm; }
    ${sheet}.compact .title { margin-bottom: 1mm; padding-bottom: .6mm; }
    ${sheet}.compact td:not(.note, .sign, .description) { height: 9mm; padding-block: 1mm; }
    ${sheet}.compact :is(.note, .description) { padding: 1.5mm 2mm; font-size: 8.5pt; line-height: 1.15; }
    .paper ${sheet} + ${sheet} { border-top: 1px dashed #9fa8b2; padding-top: 13mm; }
    .paper ${sheet}:first-child { min-height: 139.5mm; }
    @media screen { main { overflow-x: auto; } }
    @media print {
      header { display: none; }
      body { background: white; }
      .paper { width: auto; min-height: 0; padding: 0; margin: 0; box-shadow: none; }
      .paper + .paper { break-before: page; }
    }
  </style>
</head>
<body>
  <header>
    <div class="controls">
      <div class="heading"><h1></h1><div id="count" role="status">正在整理${label}…</div></div>
      <button type="button" disabled>列印／另存 PDF</button>
    </div>
  </header>
  <main></main>
</body></html>`;
}

function paginate(host) {
  // 先量測實際字型，僅縮排超出半頁的長單。仍放不下時保留全文並獨立成頁。
  const forms = Array.from(host.children);
  // A4 半頁 148.5 mm，第二張補上 9 mm 頁邊，底部保留頁邊與分頁誤差。
  const maxHeight = (148.5 - 9 - 9 - 2) * 96 / 25.4;
  const longForms = forms.filter((form) => form.getBoundingClientRect().height > maxHeight);
  longForms.forEach((form) => form.classList.add("compact"));
  const fits = forms.map((form) => form.getBoundingClientRect().height <= maxHeight);
  const pages = host.ownerDocument.createDocumentFragment();
  for (let i = 0; i < forms.length; i++) {
    const page = host.ownerDocument.createElement("section");
    page.className = "paper";
    page.append(forms[i]);
    if (fits[i] && fits[i + 1]) page.append(forms[++i]);
    pages.append(page);
  }
  host.replaceChildren(pages);
}

export async function openMonthlyRequestPrint({ collectionName, monthLabel, requests, usersById, viewer, standardHours, loadApprover }) {
  const isLeave = collectionName === "leaveRequests";
  if (!isLeave && collectionName !== "overtimeRequests") throw new Error("不支援此申請類型。");
  const label = isLeave ? "假單" : "加班單";
  if (!requests.length || requests.some((row) => row.status !== "approved")) {
    throw new Error(`整批列印僅限已核准的${label}。`);
  }
  const popup = window.open("", "_blank");
  if (!popup) throw new Error("瀏覽器封鎖列印視窗，請允許彈出視窗後再試一次。");
  popup.opener = null;
  const doc = popup.document;
  doc.open();
  doc.write(previewHtml(isLeave, label));
  doc.close();
  const host = doc.querySelector("main");
  const count = doc.querySelector("#count");
  const print = doc.querySelector("button");
  doc.title = doc.querySelector("h1").textContent = `${monthLabel} 已核准${label}`;
  const entries = orderedRequestEntries(requests, usersById);
  const approvers = await monthlyApprovers(requests, usersById, viewer, loadApprover);
  if (popup.closed) return;

  host.innerHTML = entries.map(({ row, user, employeeNumber }) => {
    const approver = approvers.get(row.approvedBy);
    const fallback = { fallbackName: user?.name, fallbackDepartment: user?.department };
    return isLeave
      ? leavePrintFormHtml(row, { ...fallback, standardHours, approver, batch: { employeeNumber } })
      : overtimePrintFormHtml(row, {
        ...fallback, batch: { employeeNumber, approverName: requestApproverName(row, approver) }
      });
  }).join("");
  paginate(host);
  count.textContent = `${entries.length} 張${label} · ${host.childElementCount} 頁 A4 · 依序號、日期排列`;
  print.addEventListener("click", () => popup.print());
  print.disabled = false;
}
