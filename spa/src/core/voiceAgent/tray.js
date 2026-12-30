/** The extra controls hang from the voice status in the phone's shared bar. */
export function mountVoiceDetails(host, trigger, controller, firstControl) {
  const tray = host.querySelector("#voice-tray");
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const modes = tray.querySelector(".voice-tray-modes");
  const openMic = modes.querySelector('[data-voice-mode="open"]');
  const ptt = modes.querySelector('[data-voice-mode="ptt"]');
  const confirmation = tray.querySelector(".voice-open-mic-confirm");
  const cancel = confirmation.querySelector("[data-voice-cancel-open]");

  function confirmOpenMic(show) {
    modes.hidden = show;
    confirmation.hidden = !show;
  }

  openMic.addEventListener("click", () => {
    if (controller.state().mode === "open") return;
    confirmOpenMic(true);
    cancel.focus({ preventScroll: true });
  }, options);
  ptt.addEventListener("click", () => controller.setMode("ptt"), options);
  cancel.addEventListener("click", () => {
    confirmOpenMic(false);
    openMic.focus({ preventScroll: true });
  }, options);
  confirmation.querySelector("[data-voice-confirm-open]").addEventListener("click", () => {
    confirmOpenMic(false);
    controller.setMode("open");
    openMic.focus({ preventScroll: true });
  }, options);

  function close(restoreFocus = false) {
    if (tray.hidden) return;
    const hadFocus = tray.contains(document.activeElement);
    tray.hidden = true;
    confirmOpenMic(false);
    trigger.setAttribute("aria-expanded", "false");
    controller.release();
    if (restoreFocus && hadFocus) {
      const target = trigger.disabled || trigger.closest("[hidden]") ? firstControl() : trigger;
      target?.focus({ preventScroll: true });
    }
  }

  trigger.addEventListener("click", () => {
    if (!tray.hidden) { close(true); return; }
    tray.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    (controller.state().mode === "ptt" ? ptt : openMic).focus({ preventScroll: true });
  }, options);

  document.addEventListener("pointerdown", (event) => {
    if (!host.contains(event.target)) close();
  }, options);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || tray.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  }, { ...options, capture: true });

  return {
    paint(state, available) {
      if (!available) close(true);
      const pushToTalk = state.mode === "ptt";
      openMic.setAttribute("aria-pressed", String(!pushToTalk));
      ptt.setAttribute("aria-pressed", String(pushToTalk));
      openMic.disabled = ptt.disabled = state.connection === "opening";
    },
    dispose() { close(); listeners.abort(); },
  };
}
