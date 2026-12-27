// One page in its frame (#410). The document runs inside the sandboxed shell
// that HTML previews use: an opaque origin with no network, no storage and no
// view of the app. The only way out is one message port, and everything that
// arrives on it goes through `answer`. A second port, held by the app's own
// script in the page, says when the reader pressed something there.

import RUNTIME from "../../../../bridge/runtime/pages/runtime.js?raw";
import BASE from "../../../../bridge/runtime/pages/base.css?raw";
import { PAGE_API } from "./methods.js";
import { followPresses, PRESS_REPORTER, PRESSES_HELLO } from "./pagePresses.js";

const SHELL = "/app/static/html-preview-shell-v2.html";
/** Where a published page holds the place of the API (bridge/src/project_library). */
const RUNTIME_MARKER = "<!--build:page-runtime-->";

/** The page with the API and the base styles in front of its own. */
export function documentOf(html, starting) {
  const initial = JSON.stringify(starting).replaceAll("<", "\\u003c");
  return html.replace(RUNTIME_MARKER, () => `<style>${BASE}</style><script>${RUNTIME}(${initial})</script>`);
}

const isCall = (data) => Number.isInteger(data?.id) && typeof data.method === "string";

function servePort(port, answer) {
  port.onmessage = async ({ data }) => {
    if (!isCall(data)) return;
    try {
      port.postMessage({ id: data.id, result: await answer(data.method, data.params) });
    } catch (error) {
      const reply = { id: data.id, error: error?.message || "Build could not do that." };
      if (error?.code === "NOT_FOUND") reply.code = error.code;
      if (error?.code === "CONFLICT") Object.assign(reply, { code: error.code, current: error.current });
      port.postMessage(reply);
    }
  };
}

const refuseReloaded = async () => { throw new Error("This page reloaded itself. Open it again to use it."); };

/** Who a message from an opaque frame is: the shell, the page inside it, or
 *  neither. */
function senderIn(frame, { origin, source, ports }) {
  const shell = frame.contentWindow;
  if (!shell || origin !== "null" || ports.length !== 1) return null;
  if (source === shell) return "shell";
  return source === shell.frames[0] ? "page" : null;
}

/**
 * Put a page in `host`. `starting` is what its API begins with, and
 * `answer(method, params)` answers its calls. Returns
 * `{ send, pressed, focusReturn, dispose }`: `send(event, value)` tells the page
 * of a change, `pressed()` resolves to whether the reader has just pressed
 * something on it, and `focusReturn` takes the focus back from a dialog the
 * page opened (`pagePresses.js`).
 */
export function mountPageFrame(host, { title, html, starting, answer }) {
  const frame = host.ownerDocument.createElement("iframe");
  frame.className = "project-page-frame";
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.src = SHELL;
  const window = host.ownerDocument.defaultView;
  const presses = followPresses(frame);
  let written = false;
  let port = null;

  const received = {
    shell({ data, ports: [shellPort] }) {
      if (written || data !== "build.html-preview-ready") return;
      written = true;
      shellPort.postMessage(PRESS_REPORTER + documentOf(html, starting()));
      shellPort.close();
    },
    // The first hello of each kind only: a page has one line to the app, and
    // the press reporter speaks before the page can.
    page({ data, ports: [pagePort] }) {
      if (data?.type === PRESSES_HELLO) return presses.connect(pagePort);
      if (data?.type !== "build.page-hello" || data.api !== PAGE_API) return;
      if (port) return servePort(pagePort, refuseReloaded);
      port = pagePort;
      servePort(port, answer);
    },
  };
  const receive = (event) => received[senderIn(frame, event)]?.(event);
  // `senderIn` checks the origin and the very window each message came from.
  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation
  window.addEventListener("message", receive);
  host.append(frame);
  return {
    send: (event, value) => port?.postMessage({ event, value }),
    pressed: presses.pressed,
    focusReturn: presses.focusReturn,
    dispose() {
      presses.dispose();
      window.removeEventListener("message", receive);
      port?.close();
      frame.remove();
    },
  };
}
