const applicationDateFormatter = new Intl.DateTimeFormat("zh-TW", {
  calendar: "roc",
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  weekday: "narrow"
});

export function formatPrintApplicationDate(value) {
  const date = typeof value?.toDate === "function" ? value.toDate() : new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return { dateText: "未記錄", weekday: "—" };

  const { year, month, day, weekday } = Object.fromEntries(
    applicationDateFormatter.formatToParts(date).map(({ type, value }) => [type, value])
  );
  return { dateText: `${year} 年 ${month} 月 ${day} 日`, weekday };
}
