// What an agent or a task brings to the reader: its level (planning/v2/Alerts
// and Levels Contract.md). One list of the levels, their words and the menu
// rows every picker draws.
//
// Pure: no DOM, and only the icons imported.

import { ICON_BELL, ICON_BELL_ALERT, ICON_BELL_OFF, ICON_EYE_OFF } from "./icons.js";

/** In the order a picker offers them, most first. */
export const LEVELS = Object.freeze(["messages", "alerts", "muted"]);

/** Where the picker starts for an agent or task the reader creates. */
export const STARTING_LEVEL = "messages";

export const LEVEL_COPY = Object.freeze({
  messages: Object.freeze({ label: "Messages", description: "New messages and alerts" }),
  alerts: Object.freeze({ label: "Alerts", description: "Only questions and updates for you" }),
  muted: Object.freeze({ label: "Muted", description: "Nothing, except work assigned to you" }),
});

/** The bell each level wears wherever it is shown or picked (#506). The eye is
 *  for things that show or hide. */
export const LEVEL_ICONS = Object.freeze({
  messages: ICON_BELL, alerts: ICON_BELL_ALERT, muted: ICON_BELL_OFF,
});

export const isLevel = (value) => LEVELS.includes(value);

/** The level a cached record carries. A record written before its bridge kept
 *  levels has none, and its watch says the nearest one. */
export function levelOf(record) {
  if (isLevel(record?.level)) return record.level;
  return record?.watched === false ? "muted" : STARTING_LEVEL;
}

/** What a mark says of an agent that brings the reader nothing. */
export const quietWord = (record) => (isLevel(record?.level) ? LEVEL_COPY.muted.label : "Not watching");

/** That mark's icon: the muted bell, or Watch's eye where there are no levels. */
export const quietIcon = (record) => (isLevel(record?.level) ? LEVEL_ICONS.muted : ICON_EYE_OFF);

const OPTION_PREFIX = "level:";

/** The levels as a radio set, the standing one marked. */
const levelMenuOptions = (level) => LEVELS.map((name) => ({
  id: `${OPTION_PREFIX}${name}`, ...LEVEL_COPY[name], iconHtml: LEVEL_ICONS[name], selected: name === level,
}));

export const levelMenuGroup = (level) => ({ id: "level", label: "Notify me about", options: levelMenuOptions(level) });

/** The level a menu row stands for, or null for any other row. */
export function levelOfOptionId(optionId) {
  const id = String(optionId || "");
  const level = id.startsWith(OPTION_PREFIX) ? id.slice(OPTION_PREFIX.length) : null;
  return isLevel(level) ? level : null;
}
