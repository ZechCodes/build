import { agentIconHtml } from "../harnessIcon.js";
import { modalDialogHtml, openModal } from "../modal.js";
import { notifyError, notifyUpdate } from "../notify.js";
import { esc } from "../text.js";
import { readVoiceSettings, watchVoiceSettings } from "./settings.js";

// Keep the full qualifier, including any extra location or activity used to
// distinguish namesakes. The name can itself contain the separator.
function agentMarkup({ name, qualified, target }) {
  const prefix = name + " · ";
  const place = qualified.startsWith(prefix) ? qualified.slice(prefix.length) : qualified;
  return `<span class="voice-agent-identity">${agentIconHtml(target)}
    <span><span class="voice-agent-name">${esc(name)}</span><span class="sub">${esc(place)}</span></span></span>`;
}

function choiceMarkup(row, index) {
  const label = row.kind === "agent" ? agentMarkup(row) : esc(row.qualified);
  return `<button class="btn" data-voice-choice="${index}">${label}</button>`;
}

function headingMarkup({ title, target, recipient, choices }) {
  if (recipient) return `<h3 id="voice-action-title"><span class="sr-only">Send message to </span>${agentMarkup(recipient)}</h3>`;
  const subtitle = choices ? "" : `<div class="sub">${esc(target)}</div>`;
  return `<h3 id="voice-action-title">${esc(title)}</h3>${subtitle}`;
}

/** Every task a change is for. The list scrolls with the dialog. */
const statusChangesMarkup = (tasks) => `<ul class="voice-status-changes">${tasks.map(({ title, from }) =>
  `<li><span>${esc(title)}</span><span class="sub">${esc(from)}</span></li>`).join("")}</ul>`;

function contentMarkup({ choices, statusChanges, detail, ...plan }) {
  if (choices) return `<div class="voice-destinations">${choices.map(choiceMarkup).join("")}</div>`;
  const details = detail ? `<div class="voice-action-detail">${esc(detail)}</div>` : "";
  return (statusChanges ? statusChangesMarkup(statusChanges) : wordsMarkup(plan)) + details;
}

/** What is asked, and the user's own words for it. */
function wordsMarkup({ question, message, answerLabel, taskTitle }) {
  const request = question ? `<div class="voice-question">${esc(question)}</div>` : "";
  const label = answerLabel ? `<div class="sub voice-answer-label">${esc(answerLabel)}</div>` : "";
  const heading = taskTitle ? `<strong>${esc(taskTitle)}</strong>` : "";
  const text = message ? `<div class="voice-action-text">${esc(message)}</div>` : "";
  const outgoing = heading || text ? `<div class="thread-body voice-outgoing">${heading}${text}</div>` : "";
  return request + label + outgoing;
}

function actionMarkup(plan) {
  const warning = plan.warning ? `<div class="sub voice-action-note">${esc(plan.warning)}</div>` : "";
  const action = plan.choices ? "" : `<button class="btn primary" data-voice-choice="0">${esc(plan.confirmLabel ?? plan.title)}</button>`;
  return `<div class="confirm-preview-body" tabindex="0">${headingMarkup(plan)}${contentMarkup(plan)}${warning}</div>
    <div class="row"><button class="btn" data-voice-cancel>Cancel</button>${action}</div>`;
}

const samePolicy = (settings, revision) => settings?.enabled && !settings.policyPending && settings.revision === revision;

let dismissCancelled = () => {};
function notifyCancelled(why) {
  dismissCancelled();
  dismissCancelled = notifyUpdate(`Cancelled because ${why}. Nothing was done, so ask again if you still want it.`);
}

/** Why an open dialog closed by itself. Stop, Hold and a changed setting are
 * the user's own doing, so they need no notice. */
const closedNotices = new Map([
  ["expired", () => notifyError("Voice request expired")],
  ["interrupted", () => notifyCancelled("Build heard you speak")],
  ["moved", () => notifyCancelled("the page changed")],
]);

function permissionDecision(current, answer) {
  if (!current() || answer == null) return "withdrawn";
  return answer === false || answer.confirmed?.confirmed === false ? "declined" : "approved";
}

async function showPermission(lifetime, show, signal, current, reconsider) {
  lifetime.debugPermission?.("asked");
  let answer;
  try {
    answer = await show(signal);
    if (answer) reconsider();
    return answer;
  } finally { lifetime.debugPermission?.(permissionDecision(current, answer)); }
}

async function waitForTurn(account, lifetime, prepare, previous) {
  const scope = new AbortController();
  const cancel = () => scope.abort();
  const current = () => !scope.signal.aborted && lifetime.current();
  const cancelled = Promise.withResolvers();
  const untilCancelled = (operation) => Promise.race([operation, cancelled.promise]);
  scope.signal.addEventListener("abort", cancelled.resolve, { once: true });
  let visible = false;
  const closeFor = (reason) => {
    if (visible && !scope.signal.aborted) closedNotices.get(reason)?.();
    cancel();
  };
  const retire = () => closeFor(lifetime.signal.reason);
  // A live call that is no longer current was asked for on another page.
  const reconsider = () => { if (!current()) closeFor(lifetime.isCurrent() ? "moved" : null); };
  const unsubscribe = watchVoiceSettings(account, (settings) => {
    if (!samePolicy(settings, lifetime.policyRevision)) cancel();
  });
  const timer = setInterval(reconsider, 120);
  lifetime.signal.addEventListener("abort", retire, { once: true });

  try {
    await lifetime.waitForUser(() => untilCancelled(previous));
    if (!current()) return null;
    const show = await untilCancelled(prepare());
    if (!current()) return null;
    const settings = await untilCancelled(readVoiceSettings(account).catch(() => null));
    if (!current() || !samePolicy(settings, lifetime.policyRevision)) return null;
    if (typeof show !== "function") return show;
    const choice = await lifetime.waitForUser(async () => {
      visible = true;
      try { return await showPermission(lifetime, show, scope.signal, current, reconsider); }
      finally { visible = false; }
    });
    return current() ? choice : null;
  } finally {
    unsubscribe();
    clearInterval(timer);
    lifetime.signal.removeEventListener("abort", retire);
    scope.signal.removeEventListener("abort", cancelled.resolve);
  }
}

function showVoicePreview(plan, signal) {
  const answer = Promise.withResolvers();
  const origin = document.activeElement;
  let chosen = false;
  const { body, close, setVisible } = openModal({
    dialogHtml: modalDialogHtml(actionMarkup(plan), { className: "confirm-preview voice-action-preview", labelledBy: "voice-action-title" }),
    scrimId: "voice-action-scrim", trap: true, initialFocus: "[data-voice-cancel]",
    restoreFocus: () => origin,
    onClose: () => {
      signal.removeEventListener("abort", cancel);
      answer.resolve(chosen);
    },
  });
  const cancel = () => {
    chosen = false;
    setVisible(false);
    void close();
  };
  signal.addEventListener("abort", cancel, { once: true });
  body.querySelector("[data-voice-cancel]").onclick = cancel;
  for (const button of body.querySelectorAll("[data-voice-choice]")) {
    button.onclick = () => {
      chosen = plan.choices ? plan.choices[Number(button.dataset.voiceChoice)] : true;
      void close();
    };
  }
  return answer.promise;
}

export function createVoiceConfirmations(account) {
  let tail = Promise.resolve();
  async function confirm(lifetime, prepare) {
    if (!lifetime.current()) return null;
    const previous = tail;
    const done = Promise.withResolvers();
    // A cancelled waiter releases its own place without overtaking the
    // dialog ahead of it, which still owns the modal through its close.
    tail = previous.then(() => done.promise);
    try { return await waitForTurn(account, lifetime, prepare, previous); }
    finally { done.resolve(); }
  }
  return {
    confirm,
    preview: (plan, lifetime) => confirm(lifetime, async () => {
      if (plan.revalidate && !await plan.revalidate()) return null;
      return (signal) => showVoicePreview(plan, signal);
    }),
  };
}
