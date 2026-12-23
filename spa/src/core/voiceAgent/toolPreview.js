import { modalDialogHtml, openModal } from "../modal.js";
import { esc } from "../text.js";
import { watchVoiceSettings } from "./settings.js";

function actionMarkup({ title, target, detail, warning, choices }) {
  const buttons = choices
    ? choices.map((row, index) => `<button class="btn" data-voice-choice="${index}">${esc(row.qualified)}</button>`).join("")
    : '<button class="btn primary" data-voice-choice="0">Continue</button>';
  return `<h2 id="voice-action-title">${esc(title)}</h2>
    <p>${esc(target)}</p>${detail ? `<pre class="voice-action-text">${esc(detail)}</pre>` : ""}
    ${warning ? `<p>${esc(warning)}</p>` : ""}
    <div class="voice-action-buttons">${buttons}<button class="btn" data-voice-cancel>Cancel</button></div>`;
}

export function createVoicePreview(account) {
  let active = null;
  return (plan, lifetime) => {
    if (active || !lifetime.current()) return Promise.resolve(false);
    const answer = Promise.withResolvers();
    const origin = document.activeElement;
    let chosen = false;
    const { body, close, setVisible } = openModal({
      dialogHtml: modalDialogHtml(actionMarkup(plan), { className: "voice-action-preview", labelledBy: "voice-action-title" }),
      scrimId: "voice-action-scrim", trap: true, initialFocus: "[data-voice-cancel]",
      restoreFocus: () => origin,
      onClose: () => settle(chosen),
    });
    active = close;
    const cancel = () => {
      setVisible(false);
      void close();
      settle(false);
    };
    const reconsider = () => { if (!lifetime.current()) cancel(); };
    const unsubscribe = watchVoiceSettings(account, (settings) => {
      if (!settings?.enabled || settings.policyPending || settings.revision !== lifetime.policyRevision) cancel();
    });
    const timer = setInterval(reconsider, 120);
    lifetime.signal.addEventListener("abort", cancel, { once: true });

    function settle(result) {
      if (active !== close) return;
      active = null;
      unsubscribe();
      clearInterval(timer);
      lifetime.signal.removeEventListener("abort", cancel);
      answer.resolve(lifetime.current() ? result : false);
    }

    body.querySelector("[data-voice-cancel]").onclick = cancel;
    for (const button of body.querySelectorAll("[data-voice-choice]")) {
      button.onclick = () => {
        if (!lifetime.current()) return cancel();
        chosen = plan.choices ? plan.choices[Number(button.dataset.voiceChoice)] : true;
        void close();
      };
    }
    reconsider();
    return answer.promise;
  };
}
