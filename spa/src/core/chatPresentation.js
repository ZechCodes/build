// A conversation's furniture (#1664): the day line, the unread line, the time
// on a message, and the face and name above it.
//
// The transcript was a column of bubbles, and a bubble says who spoke by which
// side it sits on. The redesign (#1661) lays every message down one column —
// avatar, name, time, then the words — so who and when are written out, and
// this is the one place they are written. Agent chat draws its rows with these;
// task discussion (#1665) keeps the same labels and measures under its own
// classes.
//
// Every builder here is pure: HTML out of plain values, and `now` handed in.
// The clock refreshers advance labels without rebuilding the surrounding
// rows (ARCHITECTURE.md, "Render from cache").

import { ICON_USER } from "./icons.js";
import { esc } from "./text.js";
import { agentIconHtml } from "./harnessIcon.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** How long one speaker may pause before the next message names them again. */
export const CHAT_RUN_GAP_MS = 10 * MINUTE_MS;

const dateOf = (value) => {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const twoDigits = (value) => String(value).padStart(2, "0");

/** The reader's own calendar day a moment falls on, as `YYYY-MM-DD`; nothing
 *  for a moment nobody recorded. Local, because "today" is the reader's. */
export function chatDayKey(value) {
  const date = dateOf(value);
  if (!date) return "";
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

/// Noon, so a daylight-saving shift cannot move the day either way.
const dayFromKey = (dayKey) => {
  const [year, month, day] = String(dayKey).split("-").map(Number);
  return new Date(year, month - 1, day, 12);
};

const DAY_WORDS = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
const DAY_WORDS_WITH_YEAR = new Intl.DateTimeFormat("en-US", {
  weekday: "short", month: "short", day: "numeric", year: "numeric",
});

/** What a day is called on its line: Today, Yesterday, then the date — with
 *  its year once that is not this one. */
export function chatDateLabel(dayKey, now = new Date()) {
  const today = dateOf(now) || new Date();
  if (dayKey === chatDayKey(today)) return "Today";
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12);
  if (dayKey === chatDayKey(yesterday)) return "Yesterday";
  const day = dayFromKey(dayKey);
  return (day.getFullYear() === today.getFullYear() ? DAY_WORDS : DAY_WORDS_WITH_YEAR).format(day);
}

/** The line between two days of a conversation. It carries its day, so the
 *  label can turn from Today to Yesterday without the row being rebuilt. */
export const chatDateDividerHtml = (dayKey, now = new Date()) =>
  `<div class="thread-date-line chat-divider chat-divider-date" role="separator" data-chat-day="${esc(dayKey)}"><span>${esc(chatDateLabel(dayKey, now))}</span></div>`;

/** The line above the first thing the reader has not read. `thread-unread-line`
 *  is the name the scroll finds it by (core/thread.js). */
export const chatUnreadDividerHtml = () =>
  '<div class="thread-unread-line chat-divider chat-divider-unread" role="separator"><span>Unread</span></div>';

const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const FULL_TIME = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** The time a message wears beside its speaker: minutes inside the hour, the
 *  clock after it. The day line above already says which day. */
export function chatClockLabel(value, now = new Date()) {
  const date = dateOf(value);
  const current = dateOf(now);
  if (!date || !current) return "";
  const elapsed = current.getTime() - date.getTime();
  if (elapsed < 0 || elapsed >= HOUR_MS) return CLOCK.format(date);
  if (elapsed < MINUTE_MS) return "Now";
  return `${Math.floor(elapsed / MINUTE_MS)}m`;
}

/** A message's time, as an element that knows its own instant. */
export function chatTimeHtml(createdAt, now = new Date()) {
  const label = chatClockLabel(createdAt, now);
  if (!label) return "";
  return `<time class="chat-time" data-chat-clock datetime="${esc(createdAt)}" title="${esc(FULL_TIME.format(dateOf(createdAt)))}">${esc(label)}</time>`;
}

const DAY_MS = 24 * HOUR_MS;
const MONTH_DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const MONTH_DAY_YEAR = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const ROW_TIME_STEPS = [
  [MINUTE_MS, () => "Now"],
  [HOUR_MS, (elapsed) => `${Math.floor(elapsed / MINUTE_MS)}m`],
  [DAY_MS, (elapsed) => `${Math.floor(elapsed / HOUR_MS)}h`],
  [7 * DAY_MS, (elapsed) => `${Math.floor(elapsed / DAY_MS)}d`],
];

/** How long ago a past action was, in the room a one-line row has for it
 *  (#630): Now, 4m, 3h, 2d, then the date. */
export function rowTimeLabel(value, now = new Date()) {
  const date = dateOf(value);
  const current = dateOf(now);
  if (!date || !current) return "";
  const elapsed = current.getTime() - date.getTime();
  const step = ROW_TIME_STEPS.find(([limit]) => elapsed < limit);
  if (step) return step[1](elapsed);
  return (date.getFullYear() === current.getFullYear() ? MONTH_DAY : MONTH_DAY_YEAR).format(date);
}

/** A past action's time, with the whole of it on hover. */
export function rowTimeHtml(createdAt, now = new Date()) {
  const label = rowTimeLabel(createdAt, now);
  if (!label) return "";
  return `<time data-row-clock datetime="${esc(createdAt)}" title="${esc(FULL_TIME.format(dateOf(createdAt)))}">${esc(label)}</time>`;
}

const setOnlyText = (element, label) => {
  // The builders above give each of these one text child and nothing else.
  if (element.textContent !== label) element.firstChild.nodeValue = label;
};

// Custom expirations can include seconds and fall in a repeated local hour.
const SECRET_TIME = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" });

function secretClock(date, fixedStatus, now) {
  const current = new Date(now);
  const status = fixedStatus || (date <= current ? "Expired" : "Expires");
  const day = date.getFullYear() === current.getFullYear() ? MONTH_DAY : MONTH_DAY_YEAR;
  const prefix = chatDayKey(date) === chatDayKey(current) ? "" : `${day.format(date)} at `;
  return { status, label: `${status} ${prefix}${CLOCK.format(date)}` };
}

/** Inventory status follows the bridge clock. Only a frozen reference without
 *  inventory needs to cross its deadline on the reader's clock. */
export function secretTimeHtml(value, fixedStatus = "", now = Date.now()) {
  const date = dateOf(typeof value === "number" ? value * 1000 : value);
  if (!date) return "";
  const { status, label } = secretClock(date, fixedStatus, now);
  const full = SECRET_TIME.format(date);
  return `<time data-secret-clock="${esc(fixedStatus)}" datetime="${date.toISOString()}" title="${esc(full)}" aria-label="${esc(status + " " + full)}">${esc(label)}</time>`;
}

export function refreshSecretTimes(root, now = Date.now()) {
  for (const element of root.querySelectorAll("time[data-secret-clock]")) {
    const date = dateOf(element.dateTime);
    if (!date) continue;
    const { status, label } = secretClock(date, element.dataset.secretClock, now);
    if (element.textContent === label) continue;
    setOnlyText(element, label);
    element.setAttribute("aria-label", `${status} ${element.title}`);
  }
}

/** Advance the times and day names already on the page, touching nothing
 *  whose words have not changed. */
export function refreshChatTimes(root, now = Date.now()) {
  refreshSecretTimes(root, now);
  for (const element of root.querySelectorAll("time[data-chat-clock]")) {
    setOnlyText(element, chatClockLabel(element.getAttribute("datetime"), now));
  }
  for (const element of root.querySelectorAll("time[data-row-clock]")) {
    setOnlyText(element, rowTimeLabel(element.getAttribute("datetime"), now));
  }
  for (const line of root.querySelectorAll("[data-chat-day]")) {
    setOnlyText(line.firstElementChild, chatDateLabel(line.dataset.chatDay, now));
  }
}

/** The sticky line shared by every authored chat row. Its content and
 *  controls are already rendered HTML, including any escaped labels. */
export const chatSpeakerHtml = (content, actions = "") =>
  `<div class="thread-speaker">${content}${actions}</div>`;

/** Who is speaking and when, above their words. */
export const chatMessageHeadHtml = ({ name, timeHtml = "" }) =>
  `<header class="chat-msg-head"><span class="chat-author">${esc(name)}</span>${timeHtml}</header>`;

const initialOf = (text) => String(text || "").trim().slice(0, 1).toUpperCase();

const titleAttribute = (title) => (title ? ` title="${esc(title)}"` : "");

const AVATAR_DEFAULTS = Object.freeze({ kind: "initial", initial: "", provider: "", isProjectAgent: false, projectBadge: null, title: "" });

/**
 * The face beside a message.
 *
 * `harness` is an agent, drawn as the harness it runs on — the mark the rest
 * of the app already gives it (core/harnessIcon.js). With no provider known
 * there is nothing to draw one from, and the initial says as much as a guess
 * would. The project's own agent is one of these, and wears its
 * project's badge.
 * `project` is a sender known only by its project's name, its initial squared
 * off. `user` draws the person glyph for an identified user.
 * Everything else is an initial in a circle.
 */
export function chatAvatarHtml(given = {}) {
  const { kind, initial, provider, isProjectAgent, projectBadge, title } = { ...AVATAR_DEFAULTS, ...given };
  if (kind === "user") {
    return `<span class="thread-avatar chat-avatar is-user"${titleAttribute(title)} aria-hidden="true">${ICON_USER}</span>`;
  }
  if (kind === "harness" && (provider || isProjectAgent)) {
    return `<span class="thread-avatar chat-avatar is-harness"${titleAttribute(title)} aria-hidden="true">${agentIconHtml({ provider, isProjectAgent, projectBadge, agentId: given.agentId })}</span>`;
  }
  const shape = kind === "project" ? " is-project" : "";
  const letter = esc(initialOf(initial));
  const mark = given.speaker ? `${agentIconHtml(given.speaker, "empty")}<span class="chat-initial">${letter}</span>` : letter;
  return `<span class="thread-avatar chat-avatar${shape}"${titleAttribute(title)} aria-hidden="true">${mark}</span>`;
}

/**
 * Whether a message goes on from the one before it without naming its speaker
 * again: the same speaker, the same day, and less than ten minutes on.
 *
 * Each side is `{ speaker, createdAt }`. An unknown time on either starts a
 * new run — a head that is shown costs a line, and one wrongly left off loses
 * the reader the time the message was said at.
 */
export function continuesSpeakerRun(previous, current) {
  if (!previous || !current || previous.speaker !== current.speaker) return false;
  const before = dateOf(previous.createdAt);
  const after = dateOf(current.createdAt);
  if (!before || !after) return false;
  const gap = after.getTime() - before.getTime();
  return gap >= 0 && gap < CHAT_RUN_GAP_MS && chatDayKey(before) === chatDayKey(after);
}
