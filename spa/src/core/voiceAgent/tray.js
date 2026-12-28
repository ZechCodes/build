import { keyboardInset } from "../../terminal/touchKeys.js";
import { ignoredHtml, mountControlView } from "./controlView.js";

const stripStatus = (state) => {
  if (state.connection === "off") return "stopped";
  if (state.connection === "opening") return "starting";
  if (state.connection === "failed") return "ended";
  if (state.hold) return "held";
  if (state.opening) return "starting";
  if (state.playback === "playing") return "speaking";
  if (state.mic === "muted") return "muted";
  return "listening";
};

const markup = `<button type="button" class="voice-strip" aria-controls="voice-tray" aria-expanded="false">
    <span class="voice-strip-track" aria-hidden="true"></span>
  </button>
  ${ignoredHtml}
  <section id="voice-tray" class="voice-tray" role="dialog" aria-label="Voice controls" hidden>
    <button type="button" class="voice-tray-grip" aria-label="Close voice controls"><span aria-hidden="true"></span></button>
    <div class="voice-tray-content"></div>
  </section>`;

function swipe(element, distance, action, signal) {
  let origin;
  const options = { signal };
  element.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    origin = { x: event.clientX, y: event.clientY, id: event.pointerId };
    try { element.setPointerCapture(event.pointerId); } catch { /* A tap still works without capture. */ }
  }, options);
  const clear = (event) => { if (origin?.id === event.pointerId) origin = null; };
  element.addEventListener("lostpointercapture", clear, options);
  element.addEventListener("pointercancel", clear, options);
  element.addEventListener("pointerup", (event) => {
    if (origin?.id !== event.pointerId) return;
    const dy = event.clientY - origin.y;
    const moved = Math.abs(event.clientX - origin.x) < Math.abs(dy);
    clear(event);
    if (moved && Math.sign(dy) === Math.sign(distance) && Math.abs(dy) >= Math.abs(distance)) action();
  }, options);
}

export function mountVoiceTray(host, controller, menu, allowed) {
  host.innerHTML = markup;
  const strip = host.querySelector(".voice-strip");
  const tray = host.querySelector(".voice-tray");
  const ignored = host.querySelector(".voice-strip + .voice-ignored");
  const grip = host.querySelector(".voice-tray-grip");
  const view = mountControlView(tray.querySelector(".voice-tray-content"), controller, {
    phone: true, openMenu: menu.open,
  });
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  function close(restoreFocus = false) {
    if (tray.hidden) return;
    const hadFocus = tray.contains(document.activeElement) || menu.contains(document.activeElement);
    controller.release();
    menu.close();
    tray.hidden = true;
    strip.setAttribute("aria-expanded", "false");
    if (restoreFocus && hadFocus && !host.inert) strip.focus({ preventScroll: true });
  }

  function open() {
    if (!tray.hidden || !allowed()) return;
    tray.hidden = false;
    strip.setAttribute("aria-expanded", "true");
    if ([strip, document.body].includes(document.activeElement)) {
      (view.firstControl() || grip).focus({ preventScroll: true });
    }
  }

  const setInset = () => document.body.style.setProperty("--voice-keyboard-inset", `${keyboardInset(window)}px`);
  setInset();
  window.visualViewport?.addEventListener("resize", setInset, options);
  window.visualViewport?.addEventListener("scroll", setInset, options);
  window.addEventListener("resize", setInset, options);
  strip.addEventListener("click", open, options);
  ignored.querySelector("button").addEventListener("click", () => controller.answerIgnored(), options);
  grip.addEventListener("click", () => close(true), options);
  swipe(strip, -28, open, options.signal);
  swipe(grip, 28, () => close(true), options.signal);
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
    paint(state, blocked) {
      host.inert = blocked;
      if (blocked) close();
      const status = stripStatus(state);
      if (host.dataset.status !== status) {
        host.dataset.status = status;
        strip.setAttribute("aria-label", `Voice ${status}. Open voice controls`);
      }
      const focused = ignored.contains(document.activeElement);
      ignored.hidden = !state.ignored;
      if (focused && ignored.hidden) strip.focus({ preventScroll: true });
      view.paint(state);
    },
    dispose() {
      close();
      view.dispose();
      listeners.abort();
      host.replaceChildren();
      host.hidden = true;
      host.inert = false;
      delete host.dataset.status;
      document.body.style.removeProperty("--voice-keyboard-inset");
    },
  };
}
