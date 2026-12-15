"use strict";

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isBeforeStartDate(date, startDate) {
  return isCalendarDate(date) && isCalendarDate(startDate) && date < startDate;
}

module.exports = { isCalendarDate, isBeforeStartDate };
