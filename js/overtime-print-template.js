import { formatPrintApplicationDate } from "./request-print-date.js";

export const overtimePrintStyles = `
  @page { size: A4 portrait; margin: 9mm 12mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .overtime-print-sheet { width: 186mm; margin: 0 auto; page-break-inside: avoid; color: #000; font-family: "DFKai-SB", "標楷體", "Microsoft JhengHei", serif; background: #fff; }
  .overtime-print-sheet .form-copy { min-height: 131mm; padding-top: 3mm; }
  .overtime-print-sheet .company { text-align: center; font-size: 17pt; letter-spacing: .42em; padding-left: .42em; margin-bottom: 3mm; }
  .overtime-print-sheet .title { text-align: center; font-size: 20pt; font-weight: 700; letter-spacing: .32em; padding: 0 0 2.5mm .32em; margin-bottom: 1.5mm; border-bottom: 3px double #000; }
  .overtime-print-sheet .document-id { min-height: 3.5mm; margin-bottom: 1.5mm; text-align: right; font: 8.5pt "Microsoft JhengHei", sans-serif; letter-spacing: .04em; overflow-wrap: anywhere; }
  .overtime-print-sheet table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 11.5pt; line-height: 1.35; border: 2px solid #000; }
  .overtime-print-sheet td { border: 1px solid #000; height: 11.5mm; padding: 1.7mm 2.2mm; vertical-align: middle; overflow-wrap: anywhere; }
  .overtime-print-sheet .label { text-align: center; font-weight: 700; white-space: nowrap; }
  .overtime-print-sheet .center { text-align: center; }
  .overtime-print-sheet .date-cell { letter-spacing: .18em; }
  .overtime-print-sheet .period-label { text-align: center; font-weight: 700; font-size: 11pt; line-height: 1.35; }
  .overtime-print-sheet .period-cell { font-size: 10.5pt; padding: 1.7mm 2.2mm; white-space: nowrap; }
  .overtime-print-sheet .period-line { display: flex; align-items: center; justify-content: space-between; gap: .6mm; width: 100%; }
  .overtime-print-sheet .period-prefix { font-weight: 700; }
  .overtime-print-sheet .hours-cell { font-size: 12pt; letter-spacing: .12em; }
  .overtime-print-sheet .description-label { text-align: center; font-weight: 700; font-size: 12pt; line-height: 1.5; }
  .overtime-print-sheet .description { height: 23mm; vertical-align: top; padding: 3mm 4mm; white-space: pre-wrap; }
  .overtime-print-sheet .method { text-align: center; font-size: 12pt; }
  .overtime-print-sheet .signature { text-align: center; }
  .overtime-print-sheet .void-banner { margin: 0 0 3mm; padding: 2mm; border: 2px solid #c00; color: #c00; text-align: center; font: 700 16pt "Microsoft JhengHei", sans-serif; }
  .overtime-print-sheet .void-banner small { display: block; margin-top: 1mm; font-size: 9pt; font-weight: 500; overflow-wrap: anywhere; }
  @media print {
    .overtime-print-sheet { width: 100%; }
    .overtime-print-sheet .form-copy { break-inside: avoid; }
  }
`;

export function overtimePrintFormHtml(row, options = {}) {
  const { dateText, weekday } = formatPrintApplicationDate(row.createdAt);
  const start = toDate(row.startTime);
  const end = toDate(row.endTime);
  const totalMinutes = Math.round(storedOvertimeHours(row.hours) * 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const requestId = row.id || options.requestId || "-";
  const userName = row.userName || options.fallbackName || "";
  const department = row.department || options.fallbackDepartment || "";
  const batch = row.status === "approved" && options.batch;
  const approverName = batch ? batch.approverName : row.approvedByName;
  return `<div class="overtime-print-sheet">
    <div class="form-copy">
      ${row.status === "voided" ? `<div class="void-banner">已無效<small>原因：${escapeHtml(row.voidReason || "未填寫")}</small></div>` : ""}
      <div class="company">竣貿國際股份有限公司</div>
      <div class="title">加班申請單</div>
      <div class="document-id">${batch ? `<span class="batch-meta">序號 ${escapeHtml(batch.employeeNumber ?? "未編號")}　已核准</span>` : ""}單號：${escapeHtml(requestId)}</div>
      <table aria-label="加班申請單內容">
        <colgroup>
          <col style="width: 12%;">
          <col style="width: 13%;">
          <col style="width: 12%;">
          <col style="width: 13%;">
          <col style="width: 10%;">
          <col style="width: 16%;">
          <col style="width: 12%;">
          <col style="width: 12%;">
        </colgroup>
        <tr>
          <td class="label">中華民國</td>
          <td colspan="5" class="center date-cell">${dateText}</td>
          <td class="label">星期</td>
          <td class="center">${weekday}</td>
        </tr>
        <tr>
          <td class="label">單位</td>
          <td class="center">${escapeHtml(department)}</td>
          <td class="label">地點</td>
          <td class="center">${escapeHtml(row.location || "")}</td>
          <td rowspan="2" class="period-label">加班期間</td>
          <td colspan="3" class="period-cell">${rocPeriodLine("自", start)}</td>
        </tr>
        <tr>
          <td class="label">姓名</td>
          <td class="center">${escapeHtml(userName)}</td>
          <td class="label">申請方式</td>
          <td class="center">${row.convertToCompTime ? "時數補休" : "請領加班費"}</td>
          <td colspan="3" class="period-cell">${rocPeriodLine("至", end)}</td>
        </tr>
        <tr>
          <td class="label" colspan="2">加班時數</td>
          <td colspan="6" class="center hours-cell">計 ${hours} 小時 ${minutes} 分</td>
        </tr>
        <tr>
          <td colspan="2" class="description-label">備註及工作說明</td>
          <td colspan="6" class="description">${escapeHtml(row.reason || "")}</td>
        </tr>
        <tr>
          <td colspan="2" class="label">勾選申請方式</td>
          <td colspan="3" class="method">${row.convertToCompTime ? "☑" : "□"} 時數補休</td>
          <td colspan="3" class="method">${row.convertToCompTime ? "□" : "☑"} 請領加班費</td>
        </tr>
        <tr>
          <td colspan="2" class="label">核准簽章</td>
          <td colspan="2" class="signature">${escapeHtml(approverName || "")}</td>
          <td colspan="2" class="label">會計人員</td>
          <td colspan="2" class="signature"></td>
        </tr>
      </table>
    </div>
  </div>`;
}

export function overtimePrintDocumentHtml(row, options = {}) {
  const titleName = row.userName || options.fallbackName || "";
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <title>加班申請單 - ${escapeHtml(titleName)}</title>
  <style>
    html, body { width: 210mm; min-height: 297mm; }
    body { margin: 0; background: #fff; }
    ${overtimePrintStyles}
    .print-actions { margin: 6mm auto 0; text-align: center; }
    .print-actions button { font: 16px "Microsoft JhengHei", sans-serif; padding: 8px 18px; }
    @media print { html, body { width: auto; min-height: auto; } .print-actions { display: none; } }
  </style>
</head>
<body>
  ${overtimePrintFormHtml(row, options)}
  <div class="print-actions"><button onclick="window.print()">列印 / 另存 PDF</button></div>
</body>
</html>`;
}

function toDate(value) {
  if (!value) return new Date("");
  return value.toDate ? value.toDate() : new Date(value);
}

function rocPeriodLine(prefix, date) {
  return `<div class="period-line"><span class="period-prefix">${prefix}</span><span>民國</span><span>${date.getFullYear() - 1911}</span><span>年</span><span>${date.getMonth() + 1}</span><span>月</span><span>${date.getDate()}</span><span>日</span><span>${String(date.getHours()).padStart(2, "0")}</span><span>時</span><span>${String(date.getMinutes()).padStart(2, "0")}</span><span>分</span></div>`;
}

function storedOvertimeHours(value) {
  const hours = Number(value);
  return Number.isFinite(hours) ? Math.max(0, hours) : 0;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}
