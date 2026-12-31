"use strict";

const { HttpsError } = require("firebase-functions/v2/https");

function validateEmployeeNumber(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new HttpsError("invalid-argument", "員工序號請填 0 或正整數，未編號請留空。");
  }
  return value;
}

// 停用帳號保留歷史序號，只有啟用中的帳號占用序號。
function assertEmployeeNumberAvailable(snapshots, userId, employee) {
  if (employee.isActive === false || employee.employeeNumber == null) return;
  const taken = snapshots.some((snapshot) => {
    const other = snapshot.data();
    return snapshot.id !== userId && other.isActive !== false && other.employeeNumber === employee.employeeNumber;
  });
  if (taken) {
    throw new HttpsError("failed-precondition",
      `員工序號 ${employee.employeeNumber} 已由其他啟用中的員工使用，請更換序號或清空後再儲存。`);
  }
}

module.exports = { validateEmployeeNumber, assertEmployeeNumberAvailable };
