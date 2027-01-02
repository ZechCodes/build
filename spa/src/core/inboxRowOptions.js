// What an Inbox row offers on hover, focus or a long press (#639):
// Notifications (Watch on a bridge without levels), Pin, Rename on a chat, Snooze, Done
// and, on a task, Close.
//
// `support` says what the row's device serves, from the cache:
// `pin` is the shown boolean or null without support. `snooze`, `rename` and `completeChat`
// are flags. `level` is the level the row shows
// (core/levelChanges.js), or null where the device keeps none. An action an
// older bridge does not serve is not offered.
//
// An action with `options` opens a list of them, one with `confirm` asks first
// in those words, and any other acts at once.
//
// Pure: no DOM, no app imports.

import { LEVEL_ICONS, LEVEL_LABELS, levelMenuGroup } from "./attentionLevel.js";
import { ICON_BELL, ICON_BELL_OFF, ICON_CLOCK, ICON_INBOX_PIN, ICON_PENCIL, ICON_SQUARE_CHECK, ICON_SQUARE_SLASH } from "./icons.js";
import { SNOOZE_PRESETS, snoozeActive, snoozeLabel } from "./snooze.js";

const SNOOZE_PREFIX = "snooze:";

/** The preset a chosen option names, or null for any other option. */
export const presetOf = (action) => (action.startsWith(SNOOZE_PREFIX) ? action.slice(SNOOZE_PREFIX.length) : null);

const WATCH_ON = "Turn off to remove this from your Inbox";
const WATCH_ON_SNOOZED = "Turn off to remove this when the snooze ends";
const WATCH_OFF = "Turn on to keep this in your Inbox";

function watchOption(row, now) {
  if (row.watched === false) return { id: "watch", label: "Watch", icon: ICON_BELL_OFF, description: WATCH_OFF };
  return { id: "unwatch", label: "Stop watching", icon: ICON_BELL, description: snoozeActive(row, now) ? WATCH_ON_SNOOZED : WATCH_ON };
}

const levelOption = (level) => ({ id: "notifications", label: "Notifications", icon: LEVEL_ICONS[level],
  description: LEVEL_LABELS[level], options: [levelMenuGroup(level)] });

/** The level replaces Watch, and stands on finished work too: an alert can
 *  still arrive there. */
function notificationOptions(row, kind, { level }, now) {
  if (level) return [levelOption(level)];
  return kind.watches(row) ? [watchOption(row, now)] : [];
}

function pinOptions({ pin }) {
  if (typeof pin !== "boolean") return [];
  return [{ id: pin ? "unpin" : "pin", label: pin ? "Unpin" : "Pin", icon: ICON_INBOX_PIN }];
}

const SNOOZE = Object.freeze({
  id: "snooze", label: "Snooze", icon: ICON_CLOCK, description: "",
  options: [{ id: "snooze", label: "Snooze",
    options: SNOOZE_PRESETS.map(({ id, label }) => ({ id: `${SNOOZE_PREFIX}${id}`, label, description: "" })) }],
});

function snoozeOptions(row, support, now) {
  if (!support.snooze) return [];
  if (snoozeActive(row, now)) return [{ id: "unsnooze", label: "Unsnooze", icon: ICON_CLOCK, description: snoozeLabel(row, now) }];
  return [SNOOZE];
}

const RENAME = Object.freeze({ id: "rename", label: "Edit agent", icon: ICON_PENCIL, description: "" });
const doneOption = (working) => ({ id: "done", label: "Done", icon: ICON_SQUARE_CHECK, confirm: "Mark done", disabled: working,
  description: working ? "Available when the agent stops working" : "" });
const CLOSE = Object.freeze({ id: "close", label: "Close", icon: ICON_SQUARE_SLASH, confirm: "Close task", disabled: false, description: "" });

/** A task that stands for a pull request ends with it, not from here. */
const taskEndings = (row) => (row.done || row.closed || row.pullRequest ? [] : [doneOption(false), CLOSE]);
const agentEndings = (row, { completeChat }) => (!completeChat || row.done ? [] : [doneOption(Boolean(row.working))]);

const KINDS = Object.freeze({
  task: { endings: taskEndings, watches: (row) => !row.done && !row.closed },
  chat: { endings: agentEndings, watches: () => true },
});

/** The actions of one Inbox row, empty when it offers none. */
export function inboxRowOptions(row, support, now = Date.now()) {
  const kind = KINDS[row.kind] || KINDS.chat;
  return [
    ...notificationOptions(row, kind, support, now),
    ...pinOptions(support),
    ...(row.kind === "chat" && support.rename ? [RENAME] : []),
    ...snoozeOptions(row, support, now),
    ...kind.endings(row, support),
  ];
}
