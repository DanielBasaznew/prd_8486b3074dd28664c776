/**
 * Sole clock utility using delivery virtual_now converted to Europe/Dublin (NFR-3, C-4, A-2).
 * Never reads the host system clock for business dates, cutoffs, or report periods.
 */

export const KITCHEN_TZ = "Europe/Dublin";

const WEEKDAY_MAP = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

// Confirmed Irish-time cutoffs (BR-1):
// Tuesday box -> Sunday 18:00
// Thursday box -> Tuesday 18:00
// Saturday box -> Thursday 18:00
export const DEFAULT_CUTOFFS = {
  Tuesday: { cutoffDay: "Sunday", hour: 18, minute: 0 },
  Thursday: { cutoffDay: "Tuesday", hour: 18, minute: 0 },
  Saturday: { cutoffDay: "Thursday", hour: 18, minute: 0 },
};

const dublinFormatter = new Intl.DateTimeFormat("en-IE", {
  timeZone: KITCHEN_TZ,
  weekday: "long",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/**
 * Parses a delivery virtual_now timestamp strictly. Throws if missing or invalid.
 */
export function parseVirtualNow(virtualNow) {
  if (typeof virtualNow !== "string" || !virtualNow.trim()) {
    throw new Error("virtual_now must be a non-empty ISO timestamp string");
  }
  const ms = Date.parse(virtualNow);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid virtual_now timestamp: ${virtualNow}`);
  }
  return new Date(ms);
}

/**
 * Converts a virtual_now ISO string or Date to Europe/Dublin local date/time parts.
 */
export function toDublinParts(virtualNow) {
  const date = virtualNow instanceof Date ? virtualNow : parseVirtualNow(virtualNow);
  const parts = {};
  for (const part of dublinFormatter.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const year = Number.parseInt(parts.year, 10);
  const month = Number.parseInt(parts.month, 10);
  const day = Number.parseInt(parts.day, 10);
  let hour = Number.parseInt(parts.hour, 10);
  if (hour === 24) hour = 0;
  const minute = Number.parseInt(parts.minute, 10);
  const second = Number.parseInt(parts.second, 10);
  const weekday = parts.weekday;
  const weekdayIndex = WEEKDAY_MAP[weekday];
  const pad2 = (n) => String(n).padStart(2, "0");

  return {
    tz: KITCHEN_TZ,
    isoUtc: date.toISOString(),
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    weekdayIndex,
    localDate: `${year}-${pad2(month)}-${pad2(day)}`,
    localTime: `${pad2(hour)}:${pad2(minute)}`,
    minutesSinceMidnight: hour * 60 + minute,
    isoWeek: getIsoWeek(year, month, day),
  };
}

/**
 * Computes ISO-8601 week string (YYYY-Www) for a calendar date in local time.
 */
export function getIsoWeek(year, month, day) {
  const utc = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Adds a signed number of weeks to an ISO week string (YYYY-Www).
 */
export function shiftIsoWeek(isoWeek, deltaWeeks) {
  const match = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(String(isoWeek ?? ""));
  if (!match) throw new Error(`Invalid ISO week: ${isoWeek}`);
  const year = Number.parseInt(match[1], 10);
  const week = Number.parseInt(match[2], 10);
  // Jan 4 is always in ISO week 1.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86400000);
  const target = new Date(week1Monday.getTime() + (week - 1 + deltaWeeks) * 7 * 86400000);
  return getIsoWeek(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate());
}

/**
 * Returns the previous ISO week relative to virtual_now in Europe/Dublin (A-4).
 */
export function previousIsoWeek(virtualNow) {
  return shiftIsoWeek(toDublinParts(virtualNow).isoWeek, -1);
}

/**
 * Normalizes a delivery day name to 'Tuesday' | 'Thursday' | 'Saturday'.
 */
export function normalizeDeliveryDay(value) {
  if (typeof value !== "string") return null;
  const norm = value.trim().toLowerCase();
  if (norm.startsWith("tue")) return "Tuesday";
  if (norm.startsWith("thu")) return "Thursday";
  if (norm.startsWith("sat")) return "Saturday";
  return null;
}

/**
 * Evaluates whether virtual_now (in Europe/Dublin) is at or past the cutoff for the given delivery day (BR-1, BR-2).
 * Exact 18:00 inclusive is treated as closed (rolls to following week).
 */
export function evaluateCutoff(virtualNow, deliveryDay, cutoffsOverride = null) {
  const day = normalizeDeliveryDay(deliveryDay);
  if (!day) {
    throw new Error(`Unsupported delivery day: ${String(deliveryDay)}`);
  }
  const spec = cutoffsOverride?.[day] ?? DEFAULT_CUTOFFS[day];
  const now = toDublinParts(virtualNow);
  const deliveryIdx = WEEKDAY_MAP[day];
  const cutoffIdx = WEEKDAY_MAP[spec.cutoffDay];

  // Days until upcoming delivery day (0..6 inclusive of today).
  const daysToDelivery = (deliveryIdx - now.weekdayIndex + 7) % 7;

  const deliveryUtc = new Date(Date.UTC(now.year, now.month - 1, now.day + daysToDelivery));
  const deliveryWeek = getIsoWeek(
    deliveryUtc.getUTCFullYear(),
    deliveryUtc.getUTCMonth() + 1,
    deliveryUtc.getUTCDate(),
  );

  // Offset from delivery day back to cutoff day (e.g. Tue(2) -> Sun(0) = -2 days).
  let backDays = deliveryIdx - cutoffIdx;
  if (backDays <= 0) backDays += 7;
  const cutoffUtc = new Date(Date.UTC(
    deliveryUtc.getUTCFullYear(),
    deliveryUtc.getUTCMonth(),
    deliveryUtc.getUTCDate() - backDays,
  ));
  const nowUtcDate = new Date(Date.UTC(now.year, now.month - 1, now.day));
  const cutoffMinutes = spec.hour * 60 + spec.minute;

  const afterCutoff =
    nowUtcDate.getTime() > cutoffUtc.getTime() ||
    (nowUtcDate.getTime() === cutoffUtc.getTime() && now.minutesSinceMidnight >= cutoffMinutes);

  const effectiveWeek = afterCutoff ? shiftIsoWeek(deliveryWeek, 1) : deliveryWeek;

  return {
    deliveryDay: day,
    cutoffDay: WEEKDAY_NAMES[cutoffIdx],
    cutoffTime: `${String(spec.hour).padStart(2, "0")}:${String(spec.minute).padStart(2, "0")}`,
    localWeekday: now.weekday,
    localDate: now.localDate,
    localTime: now.localTime,
    afterCutoff,
    upcomingWeek: deliveryWeek,
    effectiveWeek,
    rolledOver: afterCutoff,
  };
}
