import {
  doc,
  getDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  db,
  getWorkSettings,
  requireAuth
} from "./app.js";
import { leaveApproverName, leavePrintFormHtml, leavePrintStyles } from "./leave-print-template.js";

const viewer = await requireAuth({ roles: ["manager", "admin"] });

const requestId = new URLSearchParams(location.search).get("id")?.trim();
const errorHost = document.querySelector("#printError");
const printHost = document.querySelector("#leavePrintHost");
const printButton = document.querySelector("#printLeaveButton");

document.querySelector("#leavePrintSharedStyles").textContent = leavePrintStyles;

printButton.addEventListener("click", () => window.print());

try {
  if (!requestId) throw new Error("網址缺少假單編號，請回到請假審核頁重新開啟。");
  const requestSnap = await getDoc(doc(db, "leaveRequests", requestId));
  if (!requestSnap.exists()) throw new Error("找不到這張假單，資料可能已不存在或您沒有查看權限。");
  const request = { ...requestSnap.data(), id: requestSnap.id };
  const [settings, approver] = await Promise.all([getWorkSettings(), loadLegacyApprover(request)]);
  renderLeaveRequest(request, settings, approver);
} catch (error) {
  errorHost.textContent = error?.message || "假單載入失敗，請稍後再試。";
  errorHost.hidden = false;
  printButton.disabled = true;
}

async function loadLegacyApprover(request) {
  const uid = request.approvedBy;
  if (request.status !== "approved" || leaveApproverName(request)) return null;
  if (typeof uid !== "string" || !uid || uid.includes("/")) return null;
  if (uid === viewer.id) return viewer;
  try {
    const snap = await getDoc(doc(db, "users", uid));
    return snap.exists() ? { id: snap.id, name: snap.data().name } : null;
  } catch (error) {
    // 主管可能有假單的讀取權限，但無權查閱跨部門核准人的個人資料。
    console.warn("無法讀取舊假單的核准人姓名", error.code);
    return null;
  }
}

function renderLeaveRequest(request, settings, approver) {
  printHost.innerHTML = leavePrintFormHtml(request, {
    approver,
    standardHours: settings.standardHours || 8
  });
  document.title = `請假申請單 - ${request.userName || request.id}`;
  printHost.hidden = false;
}
