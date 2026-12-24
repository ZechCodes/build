let listener;
const SLOT = "[data-voice-toolbar]";

export function watchToolbarVoiceHost(attach) {
  listener = attach;
  listener(document.querySelector(`#toolbar ${SLOT}`));
  return () => {
    if (listener === attach) listener = undefined;
  };
}

export const detachToolbarVoice = () => listener?.(null);

export function replaceToolbarHtml(toolbar, html) {
  const active = document.activeElement;
  const action = active?.closest(SLOT) && active.dataset.voiceAction;
  detachToolbarVoice();
  toolbar.innerHTML = html;
  const host = toolbar.querySelector(SLOT);
  listener?.(host);
  if (action && document.activeElement === document.body && !host?.hidden) {
    [...host.querySelectorAll("[data-voice-action]")]
      .find(button => button.dataset.voiceAction === action && !button.closest("[hidden]"))
      ?.focus({ preventScroll: true });
  }
}
