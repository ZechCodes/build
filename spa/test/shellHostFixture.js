// The page a shell test stands on: the regions the shell mounts into and the
// panel the layout controller reads, over a fresh UI cache.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

export const PHONE = 390;
export const MEDIUM = 1000;
export const DESKTOP = 1400;

export const SHELL_PAGE = `
  <button id="inbox-open" aria-expanded="false"></button>
  <div id="side-panel">
    <aside id="inbox-rail"><button id="row">A conversation</button></aside>
    <section id="conversation-host"><aside id="agent-rail"></aside><div id="task-chat"></div></section>
  </div>
  <div id="view"><div id="console-region"></div><div id="root"></div></div>`;

/** Lay the page out afresh. Call before the layout controller mounts. */
export function resetShellPage(width = DESKTOP) {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = SHELL_PAGE;
  document.body.className = "";
  for (const key of Object.keys(document.body.dataset)) delete document.body.dataset[key];
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

/** Resize the window the way a browser does: the width, then the event. */
export function widthIs(px) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: px });
  window.dispatchEvent(new Event("resize"));
}

/** A feed with nothing in it, for a shell that only needs one to exist. */
export const EMPTY_FEED = {
  subscribeFeed: (fn) => {
    fn({ items: [], plans: [], runs: [], externalWorktrees: [], projects: [], workspaces: [], devices: {} });
    return () => {};
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: async () => [],
  deliverFeed: () => {},
  joinFeed: () => {},
  dropFeedDevice: () => {},
};

export const adoptDevice = (adoptDeviceSession, deviceId = "dev-1") =>
  adoptDeviceSession({ deviceId, call: async () => ({}), close: () => {}, peer: () => {}, onCarrier: () => {} });
