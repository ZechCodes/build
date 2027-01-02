// The icon buttons for an Inbox row or a project's heading (#639, #830).
// They stand in the page all the time, so Tab and a screen reader reach them,
// and core/inboxRowReveal.js shows them. Pure markup.

import { esc } from "./text.js";

const WORDS = Object.freeze({
  rename: (name) => `Edit agent ${name}`,
  notifications: (name) => `Notifications for ${name}`,
  watch: (name) => `Watch ${name}`,
  unwatch: (name) => `Stop watching ${name}`,
  pin: (name) => `Pin ${name} to Inbox`,
  unpin: (name) => `Unpin ${name} from Inbox`,
  snooze: (name) => `Snooze ${name}`,
  unsnooze: (name) => `Unsnooze ${name}`,
  done: (name) => `Mark ${name} done`,
  close: (name) => `Close ${name}`,
});

const withNote = (label, note) => (note ? `${label}: ${note}` : label);

/** What a row draws of its actions: never what a list of theirs holds. */
export const stripPresentation = (options) => options.map(({ id, label, icon, description, confirm, disabled, options: listed }) => ({
  id, icon, description, confirm, tip: withNote(label, description), disabled: Boolean(disabled), listed: Boolean(listed),
}));

const describedBy = ({ description }) => (description ? ` aria-description="${esc(description)}"` : "");

const buttonHtml = (action, name) => `<button type="button" class="row-action" data-row-action="${esc(action.id)}"
  aria-label="${esc(WORDS[action.id](name))}" title="${esc(action.tip)}"${describedBy(action)}${
  action.listed ? ' aria-haspopup="menu" aria-expanded="false"' : ""}${action.disabled ? ' aria-disabled="true"' : ""}>${action.icon}</button>`;

/** The strip itself, for a row or a heading. */
export const stripHtml = (name, buttons) => `<div class="row-actions" role="group" aria-label="Actions for ${esc(name)}" data-row-actions>${buttons}</div>`;

/** While a strip asks, it shows the answer that acts and Cancel. Cancel
 *  covers the pressed icon's slot so a double press changes nothing.
 *  An unavailable action says why instead. */
function confirmationHtml(asked, actions) {
  const { confirm, disabled, description } = asked;
  if (disabled) return `<span class="row-actions-reason" role="status">${esc(description)}</span>
    <button type="button" class="row-answer" data-row-action="cancel" aria-description="${esc(description)}">OK</button>`;
  const compact = asked === actions[1] ? " row-answer-compact" : "";
  const wide = actions.length > 4 ? " row-answer-wide" : "";
  return `<button type="button" class="row-answer row-answer-act${compact}${wide}" data-row-action="confirm">${esc(confirm)}</button>
    <button type="button" class="row-answer" data-row-action="cancel">Cancel</button>`;
}

/** A row's strip, or nothing for a row that offers no action. `asking` names
 *  the action it asks about. */
export function rowActionsHtml({ name, actions, asking }) {
  if (!actions.length) return "";
  const asked = actions.find(({ id }) => id === asking);
  return stripHtml(name, asked ? confirmationHtml(asked, actions) : actions.map((action) => buttonHtml(action, name)).join(""));
}
