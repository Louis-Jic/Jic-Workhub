"use strict";

const WORK_REGION_LABELS = Object.freeze({
  north: "北部",
  central: "中部",
  south: "南部"
});

function normalizeWorkRegion(value) {
  return typeof value === "string" && Object.hasOwn(WORK_REGION_LABELS, value) ? value : "";
}

module.exports = { WORK_REGION_LABELS, normalizeWorkRegion };
