import {
  doc,
  getDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  db,
  requireAuth
} from "./app.js";
import { overtimePrintFormHtml, overtimePrintStyles } from "./overtime-print-template.js";

await requireAuth({ roles: ["manager", "admin"] });

const requestId = new URLSearchParams(location.search).get("id")?.trim();
const errorHost = document.querySelector("#printError");
const printHost = document.querySelector("#overtimePrintHost");
const printButton = document.querySelector("#printOvertimeButton");

document.querySelector("#overtimePrintSharedStyles").textContent = overtimePrintStyles;
printButton.addEventListener("click", () => window.print());

try {
  if (!requestId || requestId.includes("/")) {
    throw new Error("網址缺少有效的加班單編號，請回到加班審核頁重新開啟。");
  }
  const requestSnap = await getDoc(doc(db, "overtimeRequests", requestId));
  if (!requestSnap.exists()) {
    throw new Error("找不到這張加班單，資料可能已不存在或您沒有查看權限。");
  }
  const request = { id: requestSnap.id, ...requestSnap.data() };
  printHost.innerHTML = overtimePrintFormHtml(request);
  document.title = `加班申請單 - ${request.userName || request.id}`;
  printHost.hidden = false;
} catch (error) {
  errorHost.textContent = error?.message || "加班單載入失敗，請稍後再試。";
  errorHost.hidden = false;
  printButton.disabled = true;
}
