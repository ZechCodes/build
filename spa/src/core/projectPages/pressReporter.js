// Reports the reader's presses on a page to the app (#1957). `pagePresses.js`
// puts it in the page's document as text, ahead of everything the page brings,
// so nothing of the page's has run yet. The page shares this window and may
// change it later, so what is needed then is taken now, and an event is asked
// only for `isTrusted`, which no script can change or forge.
(() => {
  "use strict";
  const { port1, port2 } = new MessageChannel();
  const tell = port1.postMessage.bind(port1);
  const { apply } = Reflect;
  const repeats = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, "repeat").get;
  const on = (type, act) => addEventListener(type, (event) => {
    if (event.isTrusted) act(event);
  }, { capture: true, passive: true });

  // A mouse presses as it goes down. A finger does as it lifts, unless it
  // scrolled, and only where it also went down.
  let down = false;
  on("pointerdown", () => { down = true; });
  on("pointercancel", () => { down = false; });
  on("pointerup", () => {
    if (down) tell("pointer");
    down = false;
  });
  on("mousedown", () => tell("pointer"));
  // A key held since before the page had the keyboard only repeats here.
  on("keydown", (event) => { if (!apply(repeats, event, [])) tell("key"); });

  // The app asks before it acts. The answer follows every press already told.
  port1.onmessage = () => tell("heard");
  // The app takes the port from the frame it made; the message holds nothing.
  // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration
  parent.parent.postMessage({ type: "build.page-presses" }, "*", [port2]);
})();
