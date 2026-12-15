"use strict";

const { createHash } = require("node:crypto");
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function canonical(value) {
  if (value && typeof value.toJSON === "function") return canonical(value.toJSON());
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function belongsToYear(date, year) {
  return typeof date === "string" && date.startsWith(`${year}-`);
}

function projectedTyphoonDays(settings) {
  return Array.isArray(settings.typhoonDays) ? settings.typhoonDays : [];
}

function legacyCalendar(year, settings) {
  const holidays = (Array.isArray(settings.holidayDates) ? settings.holidayDates : [])
    .filter((date) => belongsToYear(date, year));
  const makeupDays = [...new Set((Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : [])
    .filter((date) => belongsToYear(date, year)))];
  const closures = (Array.isArray(settings.specialClosureDates) ? settings.specialClosureDates : [])
    .filter((item) => belongsToYear(item?.date, year) && TIME_PATTERN.test(item.time || item.closeTime || ""));
  return {
    days: [
      ...holidays.map((date) => ({ date, name: "休息日 / 國定假日", type: "holiday" })),
      ...makeupDays.map((date) => ({ date, name: "補班日", type: "makeup_workday" }))
    ],
    specialClosures: closures.map((item) => ({ ...item, time: item.time || item.closeTime || "", reason: item.reason || "" }))
  };
}

function calendarSnapshotState(year, yearSnap, settingsSnap) {
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const data = yearSnap.exists ? yearSnap.data() : legacyCalendar(year, settings);
  const days = Array.isArray(data.days) ? data.days : [];
  const specialClosures = Array.isArray(data.specialClosures) ? data.specialClosures : [];
  const typhoonDays = Array.isArray(data.typhoonDays) ? data.typhoonDays
    : projectedTyphoonDays(settings).filter((item) => belongsToYear(item?.date, year));
  const updateTime = yearSnap.updateTime;
  const revision = fingerprint({
    year,
    exists: yearSnap.exists,
    updateTime: updateTime ? { seconds: String(updateTime.seconds), nanoseconds: updateTime.nanoseconds } : null,
    data: yearSnap.exists ? data : { days, specialClosures },
    typhoonDays
  });
  return {
    year,
    days,
    specialClosures,
    typhoonDays,
    migrated: !yearSnap.exists && (days.length > 0 || specialClosures.length > 0 || typhoonDays.length > 0),
    revision
  };
}

function officialImportPreview(calendar, source, settings = {}) {
  const legacy = legacyCalendar(calendar.year, settings);
  const occupiedDays = new Set(calendar.days.map((item) => item.date));
  const occupiedClosures = new Set(calendar.specialClosures.map((item) => item.date));
  const conflictDays = [...calendar.days, ...legacy.days.filter((item) => !occupiedDays.has(item.date))];
  const conflictClosures = [...calendar.specialClosures,
    ...legacy.specialClosures.filter((item) => !occupiedClosures.has(item.date))];
  const projected = projectedTyphoonDays(settings).filter((item) => belongsToYear(item?.date, calendar.year));
  const typhoonByDate = new Map([...projected, ...(calendar.typhoonDays || [])].map((item) => [item.date, item]));
  const additions = [];
  const conflicts = [];
  let unchangedCount = 0;
  for (const holiday of source.holidays) {
    const existingDays = conflictDays.filter((item) => item.date === holiday.date);
    const existingClosure = conflictClosures.find((item) => item.date === holiday.date);
    const existingTyphoon = typhoonByDate.get(holiday.date);
    if (!existingDays.length && !existingClosure && !existingTyphoon) {
      additions.push({ ...holiday });
    } else if (!existingClosure && !existingTyphoon && existingDays.every((item) => item.type === "holiday"
      && String(item.name || "").trim() === holiday.name)) {
      unchangedCount += 1;
    } else {
      conflicts.push({
        date: holiday.date,
        name: holiday.name,
        ...(existingDays.length ? { existingDay: { ...existingDays[0] } } : {}),
        ...(existingClosure ? { existingClosure: { ...existingClosure } } : {}),
        ...(existingTyphoon ? { existingTyphoon: { ...existingTyphoon } } : {})
      });
    }
  }
  return {
    year: calendar.year,
    sourceUrl: source.sourceUrl,
    additions,
    conflicts,
    unchangedCount,
    revision: fingerprint({
      calendarRevision: calendar.revision,
      legacyProjection: {
        holidayDates: (Array.isArray(settings.holidayDates) ? settings.holidayDates : []).filter((date) => belongsToYear(date, calendar.year)),
        makeupWorkDates: (Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : []).filter((date) => belongsToYear(date, calendar.year)),
        specialClosureDates: (Array.isArray(settings.specialClosureDates) ? settings.specialClosureDates : [])
          .filter((item) => belongsToYear(item?.date, calendar.year)),
        typhoonDays: projected
      },
      sourceUrl: source.sourceUrl,
      holidays: source.holidays
    })
  };
}

function appendHolidayProjection(settings, additions) {
  const holidayDates = Array.isArray(settings.holidayDates) ? [...settings.holidayDates] : [];
  for (const item of additions) {
    if (!holidayDates.includes(item.date)) holidayDates.push(item.date);
  }
  return { holidayDates };
}

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function projectManagedCalendars(settings, calendars) {
  const managedYears = new Set(calendars.map((calendar) => calendar.year));
  const allDays = calendars.flatMap((calendar) => Array.isArray(calendar.days) ? calendar.days : []);
  const allClosures = calendars.flatMap((calendar) => Array.isArray(calendar.specialClosures) ? calendar.specialClosures : []);
  const typhoonCalendars = calendars.filter((calendar) => Array.isArray(calendar.typhoonDays));
  const typhoonYears = new Set(typhoonCalendars.map((calendar) => calendar.year));
  const unmanaged = (date) => isCalendarDate(date) && !managedYears.has(date.slice(0, 4));
  const holidayDates = [
    ...(Array.isArray(settings.holidayDates) ? settings.holidayDates : []).filter(unmanaged),
    ...allDays.filter((item) => ["holiday", "company_rest"].includes(item?.type)).map((item) => item.date).filter(isCalendarDate)
  ];
  const makeupWorkDates = [
    ...(Array.isArray(settings.makeupWorkDates) ? settings.makeupWorkDates : []).filter(unmanaged),
    ...allDays.filter((item) => item?.type === "makeup_workday").map((item) => item.date).filter(isCalendarDate)
  ];
  const specialClosureDates = [
    ...(Array.isArray(settings.specialClosureDates) ? settings.specialClosureDates : []).filter((item) => unmanaged(item?.date)),
    ...allClosures
  ].filter((item) => isCalendarDate(item?.date) && TIME_PATTERN.test(item.time || item.closeTime || ""))
    .map((item) => ({ date: item.date, closeTime: item.time || item.closeTime, reason: String(item.reason || "").trim().slice(0, 200) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const typhoonDays = [
    ...projectedTyphoonDays(settings).filter((item) => isCalendarDate(item?.date) && !typhoonYears.has(item.date.slice(0, 4))),
    ...typhoonCalendars.flatMap((calendar) => calendar.typhoonDays)
  ].filter((item) => isCalendarDate(item?.date)).sort((a, b) => a.date.localeCompare(b.date));
  return { holidayDates: [...new Set(holidayDates)].sort(), makeupWorkDates: [...new Set(makeupWorkDates)].sort(), specialClosureDates, typhoonDays };
}

module.exports = { calendarSnapshotState, officialImportPreview, appendHolidayProjection, projectManagedCalendars };
