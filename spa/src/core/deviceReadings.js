// A cached machine reading in the words the menu and the dashboard say it in.
//
// A number that was not measured is never written as zero: it is absent, and
// `note` says why. A number the bridge could not read again keeps its last
// value with the note beside it.

import { sampleAgeMs } from "./deviceMetrics.js";

/** Past this a reading is the last one, not the current one. */
export const STALE_AFTER_MS = 60_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const NOTES = Object.freeze({
  warming_up: "Not measured yet",
  read_failed: "Couldn’t be read",
  unsupported: "Not available on this device",
});

const DRIVE_NOTES = Object.freeze({ slow: "Drive is responding slowly", unavailable: "Drive unavailable" });

export function agoText(ms) {
  if (ms < MINUTE) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ago`;
  return `${Math.floor(ms / DAY)}d ago`;
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

const inUnit = (bytes, unit) => {
  const amount = bytes / unit;
  return amount < 10 ? String(Math.round(amount * 10) / 10) : String(Math.round(amount));
};

/** Memory is sold in powers of 1024 and drives in powers of 1000, and both are
 *  labelled GB; each is written the way its own label reads. */
const MEMORY_GB = 1024 ** 3;
const memoryText = (bytes) => inUnit(bytes, MEMORY_GB);
export const driveSizeText = (bytes) => (bytes >= 1e12 ? `${inUnit(bytes, 1e12)} TB` : `${inUnit(bytes, 1e9)} GB`);

/** The share of a drive that is taken, out of what can be used at all. Not
 *  rounded, so that two nearly equal drives still compare. */
function shareTaken({ used_bytes: used, available_bytes: available }) {
  if (!isNumber(used) || !isNumber(available) || used + available <= 0) return null;
  return used / (used + available);
}

const olderNote = (age) => (age > STALE_AFTER_MS ? `Last measured ${agoText(age)}` : "");

const joined = (...parts) => parts.filter(Boolean).join(" · ");

/** One of the readings: `percent` and `text` are null when there is no number. */
function measured(percent, text, reason, age) {
  const known = percent !== null;
  return { percent, text: known ? text : null, age, note: joined(NOTES[reason] || (known ? "" : NOTES.warming_up), known && olderNote(age)) };
}

function cpuOf(held, now) {
  const { busy_percent: busy, sampled_at: at, unavailable } = held.reading.cpu || {};
  const percent = isNumber(busy) ? Math.round(busy) : null;
  return measured(percent, `${percent}%`, unavailable, sampleAgeMs(held, at, now));
}

function memoryOf(held, now) {
  const { used_bytes: used, total_bytes: total, sampled_at: at, unavailable } = held.reading.memory || {};
  const percent = isNumber(used) && total > 0 ? Math.round((used / total) * 100) : null;
  return measured(percent, `${memoryText(used)}/${memoryText(total)} GB`, unavailable, sampleAgeMs(held, at, now));
}

function driveOf(drive, held, now) {
  const share = shareTaken(drive);
  const age = sampleAgeMs(held, drive.sampled_at, now);
  const known = share !== null;
  const percent = known ? Math.round(share * 100) : null;
  return {
    id: drive.id,
    label: drive.label,
    share,
    percent,
    age,
    text: known ? `${percent}%` : null,
    detail: known ? `${driveSizeText(drive.used_bytes)} used, ${driveSizeText(drive.available_bytes)} free` : "",
    note: joined(DRIVE_NOTES[drive.status] || (known ? "" : NOTES.warming_up), known && olderNote(age)),
  };
}

const fullestOf = (drives) =>
  drives.filter(({ share }) => share !== null).reduce((fullest, drive) => (!fullest || drive.share > fullest.share ? drive : fullest), null);

const uncomparedNote = (count) => {
  if (!count) return "";
  return count === 1 ? "1 other drive has no reading" : `${count} other drives have no reading`;
};

/** The one line that stands for every drive: the fullest, with what it could
 *  not be compared with, or why there is no number at all. */
function diskSummary(drives, fullest, drivesNote) {
  const unread = drives.filter(({ share }) => share === null);
  if (fullest) return { label: fullest.label, text: fullest.text, note: joined(fullest.note, uncomparedNote(unread.length), drivesNote) };
  const reasons = new Set([...unread.map(({ note }) => note), drivesNote]);
  return { label: unread.length === 1 ? unread[0].label : "", text: null, note: joined(...reasons) };
}

const newestAge = (ages) => {
  const known = ages.filter((age) => age !== null);
  return known.length ? Math.min(...known) : null;
};

const ageText = (age) => (age > STALE_AFTER_MS ? `Last reading ${agoText(age)}` : `Updated ${agoText(age)}`);

function drivesOf(held, now) {
  const { drives: listed = [], partial, unavailable } = held.reading.disks || {};
  const drives = listed.map((drive) => driveOf(drive, held, now));
  const reason = NOTES[unavailable] || (drives.length ? "" : NOTES.warming_up);
  const drivesNote = joined(reason, partial && "Some storage couldn’t be matched to a drive");
  const fullest = fullestOf(drives);
  return { drives, fullest, drivesNote, disk: diskSummary(drives, fullest, drivesNote) };
}

/**
 * `held` is `deviceMetricsOf(deviceId)`, `served` whether its bridge serves the
 * method (undefined when not known). Answers `{ message }` when there is
 * nothing to show but words, or the readings.
 */
export function deviceReadings(held, served, now = Date.now()) {
  if (!held) return { message: served === false ? "Update the bridge to see usage" : "No reading yet" };
  const cpu = cpuOf(held, now);
  const memory = memoryOf(held, now);
  const disks = drivesOf(held, now);
  const age = newestAge([cpu.age, memory.age, ...disks.drives.map((drive) => drive.age)]);
  return {
    message: null,
    cpu,
    memory,
    ...disks,
    stale: age === null || age > STALE_AFTER_MS,
    updated: age === null ? "No reading yet" : ageText(age),
    outdated: served === false ? "Update the bridge to refresh usage" : "",
  };
}
