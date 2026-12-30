/** The extra controls hang from the voice status in the phone's shared bar. */
export function mountVoiceDetails(host, trigger, controller, menu, firstControl) {
  const tray = host.querySelector("#voice-tray");
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  function close(restoreFocus = false) {
    if (tray.hidden) return;
    const hadFocus = tray.contains(document.activeElement) || menu.contains(document.activeElement);
    tray.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    controller.release();
    menu.close();
    if (restoreFocus && hadFocus) {
      const target = trigger.disabled || trigger.closest("[hidden]") ? firstControl() : trigger;
      target?.focus({ preventScroll: true });
    }
  }

  trigger.addEventListener("click", () => {
    if (!tray.hidden) { close(true); return; }
    tray.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
  }, options);

  document.addEventListener("pointerdown", (event) => {
    if (!host.contains(event.target) && !menu.contains(event.target)) close();
  }, options);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || tray.hidden || menu.isOpen()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  }, { ...options, capture: true });

  return {
    paint(available) {
      if (!available) close(true);
    },
    dispose() { close(); listeners.abort(); },
  };
}
