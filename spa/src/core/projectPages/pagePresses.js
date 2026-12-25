// Whether the reader has just pressed something on a page (#1957). The browser
// says only that something in the window was pressed, and a page can take the
// focus for itself, so the page's own window reports its presses
// (`pressReporter.js`) and the app decides which of them count.

import REPORTER from "./pressReporter.js?raw";

/** What goes in front of a page's document. */
export const PRESS_REPORTER = `<script>${REPORTER}</script>`;
export const PRESSES_HELLO = "build.page-presses";

const PRESS_LASTS_MS = 5_000;
const TAB_LANDS_MS = 500;

/**
 * Follow the presses on the page in `frame`. A key counts only where the page
 * was given the keyboard: by a press on it, by Tab into it, or as a dialog of
 * its own closed. Returns `{ connect, pressed, focusReturn, dispose }`.
 * `connect(port)` takes the reporter's port, once. `focusReturn` stands for the
 * frame as what such a dialog gives the focus back to, and is for those alone:
 * a focus from anywhere else in the app may only repeat one the page took.
 */
export function followPresses(frame) {
  const document = frame.ownerDocument;
  const window = document.defaultView;
  const listening = new AbortController();
  const asked = [];
  let port = null;
  let pressedAt = -Infinity;
  let tabbedAt = -Infinity;
  let keyboardGiven = false;

  const inFrame = () => document.activeElement === frame;
  const listen = (type, act) => window.addEventListener(type, act, { capture: true, signal: listening.signal });
  const press = () => { pressedAt = window.performance.now(); };
  const reported = new Map([
    ["pointer", () => { keyboardGiven = true; press(); }],
    ["key", () => { if (keyboardGiven) press(); }],
    ["heard", () => asked.shift()?.()],
  ]);

  // Of the window itself, or of anything in it: a Tab led there, not here.
  listen("focus", () => {
    if (inFrame()) return;
    keyboardGiven = false;
    tabbedAt = -Infinity;
  });
  listen("keydown", (event) => {
    if (event.key !== "Tab" || inFrame()) return;
    tabbedAt = window.performance.now();
    // One that a control kept for itself leads nowhere.
    window.setTimeout(() => { if (event.defaultPrevented) tabbedAt = -Infinity; });
  });
  // The browser moves the focus into a frame a little after the Tab.
  listen("blur", () => {
    if (inFrame() && window.performance.now() - tabbedAt < TAB_LANDS_MS) keyboardGiven = true;
  });
  const focusReturn = {
    ownerDocument: document,
    get isConnected() { return frame.isConnected; },
    focus(options) {
      frame.focus(options);
      if (inFrame()) keyboardGiven = true;
    },
  };

  return {
    focusReturn,
    connect(reporterPort) {
      if (port) return;
      port = reporterPort;
      port.onmessage = ({ data }) => reported.get(data)?.();
    },
    async pressed() {
      if (!port) return false;
      await new Promise((resolve) => { asked.push(resolve); port.postMessage("pressed?"); });
      return window.performance.now() - pressedAt < PRESS_LASTS_MS
        && Boolean(window.navigator.userActivation?.isActive);
    },
    dispose() {
      listening.abort();
      port?.close();
    },
  };
}
