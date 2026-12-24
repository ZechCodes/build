// What an Inbox row's menu offers (#343): Done, Close, the row's level (Watch
// on a bridge without levels), the lock of the agent's own workspace, and
// Snooze with its presets.
//
// `support` says what the row's device serves, from the cache:
// `{ snooze, completeChat, lock, level }`, where `lock` is the row's workspace
// lock state (core/workspaceLock.js) or null, and `level` is the level the row
// shows (core/levelChanges.js), or null where the device keeps none. An action
// an older bridge does not serve is not offered.
//
// Pure: no DOM, no app imports.

import { levelMenuGroup } from "./attentionLevel.js";
import { SNOOZE_PRESETS, snoozeActive, snoozeLabel } from "./snooze.js";

const SNOOZE_PREFIX = "snooze:";

/** The preset a chosen option names, or null for any other option. */
export const presetOf = (action) => (action.startsWith(SNOOZE_PREFIX) ? action.slice(SNOOZE_PREFIX.length) : null);

const WATCH_ON = "Turn off to remove this from your Inbox";
const WATCH_ON_SNOOZED = "Turn off to remove this when the snooze ends";
const WATCH_OFF = "Turn on to keep this in your Inbox";

function watchOption(row, now) {
  if (row.watched === false) return { id: "watch", label: "Watch", toggled: false, description: WATCH_OFF };
  const description = snoozeActive(row, now) ? WATCH_ON_SNOOZED : WATCH_ON;
  return { id: "unwatch", label: "Watch", toggled: true, description };
}

/** The level replaces Watch, and stands on finished work too: an alert can
 *  still arrive there. */
const levelOptions = ({ level }) => (level ? [levelMenuGroup(level)] : []);
const offersWatch = (row, kind, { level }) => !level && kind.watches(row);

const PRESET_GROUP = Object.freeze({
  id: "snooze", label: "Snooze",
  options: SNOOZE_PRESETS.map(({ id, label }) => ({ id: `${SNOOZE_PREFIX}${id}`, label, description: "" })),
});

function snoozeOptions(row, support, now) {
  if (!support.snooze) return [];
  if (snoozeActive(row, now)) return [{ id: "unsnooze", label: "Unsnooze", description: snoozeLabel(row, now) }];
  return [PRESET_GROUP];
}

/** A task that stands for a pull request ends with it, not from a menu. */
const taskEndings = (row) => row.pullRequest ? [] : [
  { id: "done", label: "Done", description: "" },
  { id: "close", label: "Close", description: "" },
];

const taskOptions = (row) => (row.done || row.closed ? [] : taskEndings(row));

function agentDone(row, { completeChat }) {
  if (!completeChat || row.done) return [];
  return [{ id: "done", label: "Done", disabled: Boolean(row.working),
    description: row.working ? "Available when the agent stops working" : "" }];
}

function lockOption(row, { lock }) {
  if (!lock) return [];
  return [{ id: lock.locked ? "unlock" : "lock", label: lock.locked ? "Unlock workspace" : "Lock workspace",
    disabled: lock.pending, description: row.detail || "" }];
}

const KINDS = Object.freeze({
  task: { endings: taskOptions, extras: () => [], watches: (row) => !row.done && !row.closed },
  chat: { endings: agentDone, extras: lockOption, watches: () => true },
});

/** The menu's rows and groups for one Inbox row, empty when it offers none. */
export function inboxRowOptions(row, support, now = Date.now()) {
  const kind = KINDS[row.kind] || KINDS.chat;
  return [
    ...kind.endings(row, support),
    ...(offersWatch(row, kind, support) ? [watchOption(row, now)] : []),
    ...kind.extras(row, support),
    ...levelOptions(support),
    ...snoozeOptions(row, support, now),
  ];
}
