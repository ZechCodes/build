// The icon buttons at the end of an Inbox row or a project's heading (#639).
// They stand in the page all the time, so Tab and a screen reader reach them,
// and core/inboxRowReveal.js shows them. Pure markup.

import { esc } from "./text.js";

const WORDS = Object.freeze({
  notifications: (name) => `Notifications for ${name}`,
  watch: (name) => `Watch ${name}`,
  unwatch: (name) => `Stop watching ${name}`,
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

/** What a strip holds while it asks: the answer that acts, then Cancel, which
 *  lies where the pressed icon was, so a double press changes nothing. An
 *  action that cannot be taken says why instead. */
function confirmationHtml({ confirm, disabled, description }) {
  if (disabled) return `<span class="row-actions-reason" role="status">${esc(description)}</span>
    <button type="button" class="row-answer" data-row-action="cancel" aria-description="${esc(description)}">OK</button>`;
  return `<button type="button" class="row-answer row-answer-act" data-row-action="confirm">${esc(confirm)}</button>
    <button type="button" class="row-answer" data-row-action="cancel">Cancel</button>`;
}

/** A row's strip, or nothing for a row that offers no action. `asking` names
 *  the action it asks about. */
export function rowActionsHtml({ name, actions, asking }) {
  if (!actions.length) return "";
  const asked = actions.find(({ id }) => id === asking);
  return stripHtml(name, asked ? confirmationHtml(asked) : actions.map((action) => buttonHtml(action, name)).join(""));
}
