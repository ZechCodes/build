// The sentences above the history charts: why there are none, or why the ones
// shown may be old. Read off what the cache
// holds, never off the connection.

import { ageText, STALE_AFTER } from "./metricHistoryModel.js";

const STATUS_TEXT = {
  unsupported: "This device does not support CPU, memory and drive readings.",
  storage_failed: "This device cannot save its history right now. Recent readings may be missing.",
};

function problemText(record) {
  if (record.problem) return `History could not be updated: ${record.problem}`;
  return STATUS_TEXT[record.reply?.status] || "";
}

function ageNotice(record, now) {
  const age = now - record.savedAt;
  return record.reply && age > STALE_AFTER ? `Last updated ${ageText(age)} ago.` : "";
}

function emptyNotice(record) {
  if (!record?.reply) return "No history saved in this browser yet. It appears once this device answers.";
  const { series, processor_series } = record.reply;
  return series.length || processor_series?.length ? "" : "No readings yet. The first ones appear within a minute.";
}

const UPDATE_NEEDED = "Update this device's bridge to record history.";

/** Everything to say about `record`, most important first. `supported` is
 *  false once the bridge has said it does not serve history. */
export function historyNotices(record, supported, now = Date.now()) {
  if (supported === false) return [UPDATE_NEEDED];
  if (!record) return [emptyNotice(null)];
  const problem = problemText(record);
  return [problem, ageNotice(record, now), problem ? "" : emptyNotice(record)].filter(Boolean);
}
