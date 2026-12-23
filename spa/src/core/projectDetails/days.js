// Local calendar days, and commit counts folded into them.
//
// A bridge counts commits in quarter hours of UTC and never learns where the
// reader is. Every offset in use is a whole number of quarter hours, so a
// bucket always falls inside one local day, on the days the clocks change too.
//
// A day is named by its local date, `2026-12-22`. Dates are stepped by the
// calendar and never by 24 hours: a day can last 23 or 25.

export const CALENDAR_WEEKS = 52;
const DAYS_PER_WEEK = 7;

const two = (number) => String(number).padStart(2, "0");

/** The local day an instant falls on. */
export function dayOf(instant) {
  const date = new Date(instant);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** The first instant of a local day. */
export function startOfDay(day) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date);
}

export function addDays(day, count) {
  const date = startOfDay(day);
  return dayOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() + count));
}

export const isDay = (value) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value || "") && dayOf(startOfDay(value)) === value;

/** The instants a run of local days covers, `to` not included. */
export const daysRange = (first, last = first) => ({
  from: wireInstant(startOfDay(first)),
  to: wireInstant(startOfDay(addDays(last, 1))),
});

/** RFC 3339 in whole seconds, as the bridge writes it back. */
const wireInstant = (date) => date.toISOString().replace(/\.\d+Z$/, "Z");

/** The Sunday a day's week starts on. */
const weekStart = (day) => addDays(day, -startOfDay(day).getDay());

/** The days in one window of the calendar, oldest first, in whole weeks.
 *  Window 0 ends with today's week; each later one is the `weeks` before. */
export function windowDays(today, weeks, window) {
  const first = addDays(weekStart(today), -DAYS_PER_WEEK * (weeks * (window + 1) - 1));
  return Array.from({ length: weeks * DAYS_PER_WEEK }, (_, index) => addDays(first, index));
}

/** Which 52-week page of counts holds a window. Window sizes divide 52, so a
 *  window never straddles two. */
export const pageOfWindow = (weeks, window) => Math.floor((window * weeks) / CALENDAR_WEEKS);

/** The window holding a day, or null for a day still to come. */
export function windowOfDay(today, weeks, day) {
  if (day > today) return null;
  const elapsed = startOfDay(weekStart(today)) - startOfDay(weekStart(day));
  return Math.floor(Math.round(elapsed / (DAYS_PER_WEEK * 24 * 60 * 60 * 1000)) / weeks);
}

/** What to ask for one page: whole local days, never past today. */
export function pageRange(today, page) {
  const days = windowDays(today, CALENDAR_WEEKS, page);
  const last = days.at(-1);
  return daysRange(days[0], last < today ? last : today);
}

/** Commits per local day. */
export function commitsByDay(buckets) {
  const days = new Map();
  for (const { at, commits } of buckets || []) {
    const day = dayOf(at);
    days.set(day, (days.get(day) || 0) + commits);
  }
  return days;
}

/** Whether a reading covers the whole of a local day. Today is covered up to
 *  the moment it was read. */
export function readingCovers(reading, day) {
  if (!reading) return false;
  const { from, to } = daysRange(day);
  return Date.parse(reading.from) <= Date.parse(from) && Date.parse(reading.to) >= Date.parse(to);
}

/** How strongly a day is shaded, 0 to 4, against the busiest day shown. */
export function shadeOf(commits, busiest) {
  if (!commits) return 0;
  return Math.max(1, Math.ceil((commits / Math.max(busiest, 4)) * 4));
}
