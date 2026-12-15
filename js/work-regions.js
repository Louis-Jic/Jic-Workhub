export const WORK_REGION_LABELS = Object.freeze({
  north: "北部",
  central: "中部",
  south: "南部"
});

export function normalizeWorkRegion(value) {
  return typeof value === "string" && Object.hasOwn(WORK_REGION_LABELS, value) ? value : "";
}

export function workRegionLabel(value) {
  return WORK_REGION_LABELS[normalizeWorkRegion(value)] || "未設定";
}
