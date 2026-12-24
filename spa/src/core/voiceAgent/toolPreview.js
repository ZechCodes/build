import { modalDialogHtml, openModal } from "../modal.js";
import { notifyError } from "../notify.js";
import { esc } from "../text.js";
import { readVoiceSettings, watchVoiceSettings } from "./settings.js";

function actionMarkup({ title, target, detail, warning, choices }) {
  const buttons = choices
    ? choices.map((row, index) => `<button class="btn" data-voice-choice="${index}">${esc(row.qualified)}</button>`).join("")
    : '<button class="btn primary" data-voice-choice="0">Continue</button>';
  return `<h2 id="voice-action-title">${esc(title)}</h2>
    <p>${esc(target)}</p>${detail ? `<pre class="voice-action-text">${esc(detail)}</pre>` : ""}
    ${warning ? `<p>${esc(warning)}</p>` : ""}
    <div class="voice-action-buttons">${buttons}<button class="btn" data-voice-cancel>Cancel</button></div>`;
}

const samePolicy = (settings, revision) => settings?.enabled && !settings.policyPending && settings.revision === revision;

async function waitForTurn(account, lifetime, prepare, previous) {
  const scope = new AbortController();
  const cancel = () => scope.abort();
  const current = () => !scope.signal.aborted && lifetime.current();
  const reconsider = () => { if (!current()) cancel(); };
  const cancelled = Promise.withResolvers();
  const untilCancelled = (operation) => Promise.race([operation, cancelled.promise]);
  scope.signal.addEventListener("abort", cancelled.resolve, { once: true });
  let visible = false;
  const retire = () => {
    if (visible && lifetime.signal.reason === "expired") notifyError("Voice request expired");
    cancel();
  };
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
      try { return await show(scope.signal); }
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
    dialogHtml: modalDialogHtml(actionMarkup(plan), { className: "voice-action-preview", labelledBy: "voice-action-title" }),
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
