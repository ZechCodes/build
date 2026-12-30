// One alert, read and answered in place (#425): the words, the choices, a
// custom answer and Clear. The panel above a composer shows one card at a
// time; a detached alert's card stands in its Needs you row.
//
// The parts are fixed and written in place, so a repaint never takes the caret
// or the scroll out of an answer being written.

import { answerAlert, clearAlert } from "./alertActions.js";
import { alertDraft, dropAlertDraft, editAlertDraft } from "./alertDrafts.js";
import { mountAlertSnoozeControl } from "./alertSnoozeControl.js";
import { answerOf, draftHasAnswer, endingText, isAsk, isOpen, resolutionWords, toggleOption } from "./alertModel.js";
import { markDrawn } from "./alertsDrawn.js";
import { alertWordsHtml } from "./alertText.js";
import { patchInnerHtml, setAttribute, setProps } from "./domPatch.js";
import { fieldTraits } from "./fieldTraits.js";
import { unsentText } from "./alertUnsent.js";
import { esc } from "./text.js";
import { ICON_CHECK, ICON_CHEVRON_DOWN, ICON_PENCIL, ICON_SEND } from "./icons.js";
import "../styles/alerts.css";

let cardsMounted = 0;

const frameHtml = (id) => `<p class="alert-card-unsent" data-alert-unsent hidden></p>
  <div class="alert-card-body" data-alert-body>
    <div class="alert-snooze-status" data-alert-snooze-status hidden></div>
    <div class="alert-card-text markdown" id="${id}-text" data-alert-text></div>
    <div class="alert-card-notes" data-alert-notes hidden></div>
    <div class="alert-card-options" data-alert-options hidden>
      <div data-alert-choices aria-labelledby="${id}-text" hidden></div>
      <button type="button" class="alert-option alert-option-custom" data-alert-custom aria-controls="${id}-words" hidden><span aria-hidden="true">${ICON_PENCIL}</span>Say something</button>
    </div>
    <textarea class="alert-card-words" id="${id}-words" data-alert-words rows="1" ${fieldTraits("prose")} aria-describedby="${id}-text" aria-label="Say something" placeholder="Say something" hidden></textarea>
    <div class="alert-card-ending" data-alert-ending role="status" hidden></div>
    <p class="alert-card-error" data-alert-error role="alert" hidden></p>
  </div>
  <div class="alert-card-actions">
    <button type="button" class="alert-snooze-action" data-alert-snooze hidden><span data-alert-snooze-label>Snooze</span><span class="alert-snooze-chevron" data-alert-snooze-chevron aria-hidden="true">${ICON_CHEVRON_DOWN}</span></button>
    <button type="button" class="btn mini ghost" data-alert-clear>Clear</button>
    <button type="button" class="btn mini primary" data-alert-send aria-label="Send answer" title="Send answer" hidden><span>Send answer</span>${ICON_SEND}</button>
    <button type="button" class="btn mini" data-alert-done hidden>Done</button>
  </div>`;

const PROBLEMS = Object.freeze({ "too-long": "This answer is too long. Shorten it to send." });

const TYPES = Object.freeze({ single: "radio", multi: "checkbox" });

const optionHtml = (alert, name, chosen) => ({ id, label }) => `<label class="alert-option">
    <input type="${TYPES[alert.selection] || TYPES.single}" autocomplete="off" autocapitalize="off" name="${esc(name)}" value="${esc(id)}"${chosen.includes(id) ? " checked" : ""}>
    <span class="alert-option-mark" aria-hidden="true">${ICON_CHECK}</span><span>${esc(label)}</span>
  </label>`;

/** What the agents that passed it up added (#579), each in its own name. */
const notesHtml = (alert, nameOf) => (alert.surfaced || []).filter(({ note }) => note)
  .map((by) => `<p><span class="sub">Note from ${esc(nameOf(by.agent_id) || by.name)}:</span> ${esc(by.note)}</p>`).join("");

const saidHtml = (label, words) => (words ? `<p><span class="sub">${label}</span> ${esc(words)}</p>` : "");

function endingHtml(alert, draft, nameOf) {
  const mine = resolutionWords({ ...alert, resolution: { option_ids: draft.optionIds, text: draft.text } });
  return `<p class="alert-card-ended">${esc(endingText(alert, nameOf))}</p>${saidHtml("Answer:", resolutionWords(alert))}
    ${draftHasAnswer(draft) ? saidHtml(draft.unsent ? "Yours:" : "Yours was not sent:", mine) : ""}`;
}

/** Grow the box with its words, up to the stylesheet's limit. */
function fit(field) {
  field.style.height = "auto";
  if (field.scrollHeight) field.style.height = `${field.scrollHeight + 2}px`;
}

/** `nameOf(agentId)` names an agent as this surface does, or answers nothing. */
export function mountAlertCard(host, { deviceId, nameOf = () => null, returnFocus }) {
  const id = `alert-card-${++cardsMounted}`;
  host.classList.add("alert-card");
  host.innerHTML = frameHtml(id);
  const part = (name) => host.querySelector(`[data-alert-${name}]`);
  const parts = Object.fromEntries(["unsent", "body", "text", "notes", "options", "choices", "custom", "words", "ending", "error", "clear", "send", "done"].map((name) => [name, part(name)]));
  const snooze = returnFocus ? mountAlertSnoozeControl(host, { id, deviceId, returnFocus }) : null;
  let alert = null;
  let shownId = null;
  let customOpened = false;
  let fitted = null; // the words and width the box was last sized for

  const draft = () => alertDraft(deviceId, alert.id);

  function paintNotes() {
    const notes = notesHtml(alert, nameOf);
    setProps(parts.notes, { hidden: !notes });
    patchInnerHtml(parts.notes, notes);
  }

  function paintOptions(open, chosen) {
    const shown = open && Boolean(alert.options?.length);
    const choices = parts.choices;
    setProps(choices, { hidden: !shown });
    setAttribute(choices, "role", alert.selection === "multi" ? "group" : "radiogroup");
    const name = `${id}-${alert.id}`;
    if (shownId !== alert.id) choices.innerHTML = "";
    patchInnerHtml(choices, shown ? alert.options.map(optionHtml(alert, name, chosen)).join("") : "");
    for (const input of choices.querySelectorAll("input")) input.checked = chosen.includes(input.value);
  }

  function paintWords(open, words, setAside) {
    const field = parts.words;
    const ask = open && isAsk(alert);
    const showField = ask && (customOpened || Boolean(words.trim()));
    setProps(field, { hidden: !showField, value: words });
    setProps(parts.custom, { hidden: !ask || showField });
    setProps(parts.options, { hidden: parts.choices.hidden && parts.custom.hidden });
    field.classList.toggle("is-set-aside", setAside);
    const fits = `${field.clientWidth} ${words}`;
    if (fits !== fitted) fit(field);
    fitted = fits;
  }

  function paintError(open, problem) {
    const said = (open && PROBLEMS[problem]) || "";
    setProps(parts.error, { hidden: !said, textContent: said });
  }

  /** Said aloud once when it happened (core/announcer.js), so it is not a live
   *  region, and how the alert ended is not one beside it. */
  function paintUnsent({ unsent }) {
    const said = unsentText(alert, unsent);
    setProps(parts.unsent, { hidden: !said, textContent: said });
    setAttribute(parts.ending, "role", said ? "group" : "status");
  }

  function paintActions(open, problem) {
    setProps(parts.clear, { hidden: !open });
    setProps(parts.send, { hidden: !(open && isAsk(alert)), disabled: Boolean(problem) });
    setProps(parts.done, { hidden: open });
  }

  function paint() {
    if (!alert) return;
    const open = isOpen(alert);
    const written = draft();
    const { problem, answer } = answerOf(alert, written);
    patchInnerHtml(parts.text, alertWordsHtml(deviceId, alert));
    markDrawn(parts.text, alert);
    paintNotes();
    paintOptions(open, written.optionIds || []);
    paintWords(open, written.text || "", Boolean(written.text?.trim() && answer && !answer.text));
    paintUnsent(written);
    setProps(parts.ending, { hidden: open });
    patchInnerHtml(parts.ending, open ? "" : endingHtml(alert, written, nameOf));
    paintError(open, problem);
    paintActions(open, problem);
    if (shownId !== alert.id) parts.body.scrollTop = 0;
    shownId = alert.id;
  }

  const edit = (next) => {
    void editAlertDraft(deviceId, alert.id, next);
    paint();
  };

  function onChange(event) {
    if (event.target.matches(".alert-option input")) edit(toggleOption(alert, draft(), event.target.value));
  }

  /** Words and a single choice answer in place of each other. */
  function onInput(event) {
    if (event.target !== parts.words) return;
    const optionIds = alert.selection === "multi" ? draft().optionIds : [];
    edit({ optionIds, text: parts.words.value });
  }

  function send() {
    const { answer } = answerOf(alert, draft());
    if (answer) void answerAlert(deviceId, alert.id, answer);
  }

  function onKeydown(event) {
    if (event.isComposing) return;
    if (event.key === "Escape" && !parts.words.value.trim()) {
      event.preventDefault();
      event.stopPropagation();
      closeCustom();
      parts.custom.focus();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      send();
    }
  }

  function closeCustom() {
    if (!customOpened) return;
    customOpened = false;
    paint();
  }

  parts.custom.addEventListener("click", () => {
    customOpened = true;
    paint();
    parts.words.focus();
    // Focus alone may reveal only the caret below a long list of choices.
    parts.words.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });
  parts.words.addEventListener("focus", () => { customOpened = true; });
  parts.words.addEventListener("blur", closeCustom);
  parts.words.addEventListener("input", onInput);
  parts.words.addEventListener("keydown", onKeydown);
  parts.options.addEventListener("change", onChange);
  parts.send.addEventListener("click", send);
  parts.clear.addEventListener("click", () => void clearAlert(deviceId, alert.id));
  parts.done.addEventListener("click", () => void dropAlertDraft(deviceId, alert.id));
  // A press here leaves the caret, and a phone's keyboard, where they were.
  host.addEventListener("mousedown", (event) => {
    if (event.target.closest("button, .alert-option")) event.preventDefault();
  });

  return {
    show(next, sources) {
      if (shownId !== next.id) {
        customOpened = false;
        parts.words.blur();
      }
      alert = next;
      snooze?.show(next, sources);
      paint();
    },
    closeMenu: () => snooze?.close(),
    dispose: () => snooze?.dispose(),
    /** Whether the reader is in one of its fields. */
    isInUse: () => document.activeElement?.matches("input, textarea") === true && host.contains(document.activeElement),
  };
}
