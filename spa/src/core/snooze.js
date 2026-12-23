// What a snooze says about an agent or a task (#343).
//
// The bridge stores `snooze: { until }` on the row: an RFC3339 time, or null
// for "until I say otherwise". A stored end that has passed means the snooze is
// over; nothing arrives to mark that moment, so every reader compares the end
// with its own clock.
//
// No DOM, no app imports.

const HOUR_MS = 3_600_000;
const MORNING_HOUR = 9;

/** When the item's snooze ends: null when it has none (or one that cannot be
 *  read), Infinity when it holds until it is lifted. */
export function snoozeEndMs(item) {
  const snooze = item?.snooze;
  if (!snooze || typeof snooze !== "object") return null;
  if (snooze.until === null) return Infinity;
  const end = typeof snooze.until === "string" ? Date.parse(snooze.until) : NaN;
  return Number.isFinite(end) ? end : null;
}

export function snoozeActive(item, now = Date.now()) {
  const end = snoozeEndMs(item);
  return end !== null && end > now;
}

/** The next moment one of the items stops being snoozed, or null. */
export function nextSnoozeEnd(items, now = Date.now()) {
  let next = Infinity;
  for (const item of items) {
    const end = snoozeEndMs(item);
    if (end !== null && end > now && end < next) next = end;
  }
  return next === Infinity ? null : next;
}

const inHours = (hours) => (now) => new Date(now + hours * HOUR_MS);

/** Nine on the reader's own clock tomorrow, whatever the clocks do overnight. */
function tomorrowMorning(now) {
  const today = new Date(now);
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, MORNING_HOUR);
}

export const SNOOZE_PRESETS = Object.freeze([
  { id: "hour", label: "1 hour", end: inHours(1) },
  { id: "six-hours", label: "6 hours", end: inHours(6) },
  { id: "twelve-hours", label: "12 hours", end: inHours(12) },
  { id: "tomorrow", label: "Tomorrow morning", end: tomorrowMorning },
  { id: "indefinite", label: "Until I unsnooze", end: () => null },
].map(Object.freeze));

/** The `until` a preset asks for when pressed at `now`; undefined for a preset
 *  that does not exist. */
export function presetUntil(id, now = Date.now()) {
  const preset = SNOOZE_PRESETS.find((candidate) => candidate.id === id);
  if (!preset) return undefined;
  return preset.end(now)?.toISOString() ?? null;
}

const dayNumber = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (24 * HOUR_MS);

function dayPart(days) {
  if (days === 0) return {};
  return days < 7 ? { weekday: "short" } : { month: "short", day: "numeric" };
}

/** An end as the reader's clock names it: the time alone today, with the day
 *  beside it otherwise. */
export function snoozeTimeText(endMs, now = Date.now()) {
  const end = new Date(endMs);
  const days = dayNumber(end) - dayNumber(new Date(now));
  return new Intl.DateTimeFormat(undefined, { ...dayPart(days), hour: "numeric", minute: "2-digit" }).format(end);
}

/** "Snoozed until 9:00 AM", or "" for an item that is not snoozed. */
export function snoozeLabel(item, now = Date.now()) {
  if (!snoozeActive(item, now)) return "";
  const end = snoozeEndMs(item);
  return end === Infinity ? "Snoozed until you unsnooze" : `Snoozed until ${snoozeTimeText(end, now)}`;
}
