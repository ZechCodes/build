// The Inbox row clock (#1666): "Now", "8m", "3h", "2d", then a short date.
// Pure. Each reading also says when its label next changes, so the list
// redraws exactly then instead of on a timer.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const UNITS = Object.freeze([
  { below: HOUR, size: MINUTE, suffix: "m" },
  { below: DAY, size: HOUR, suffix: "h" },
  { below: WEEK, size: DAY, suffix: "d" },
]);

/** `{ label, nextAt }` for a message at `at`, or null when it has no time.
 *  A message stamped ahead of this clock reads as Now. */
export function inboxClock(at, now) {
  if (!Number.isFinite(at)) return null;
  const age = Math.max(0, now - at);
  if (age < MINUTE) return { label: "Now", nextAt: at + MINUTE };
  const unit = UNITS.find((one) => age < one.below);
  if (!unit) return { label: shortDate.format(new Date(at)), nextAt: null };
  const count = Math.floor(age / unit.size);
  return { label: `${count}${unit.suffix}`, nextAt: at + (count + 1) * unit.size };
}
