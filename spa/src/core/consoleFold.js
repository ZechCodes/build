import { consoleKey, consoleSize, DEFAULT_OPEN_SIZE } from "./consoleModel.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { hide, reveal } from "./motion.js";

// Both consoles keep the last open height when the roster closes the panel.
// Only the committed fold is painted, just as for a manual collapse.
export function watchConsoleFold(host, context, paint) {
  let size = "collapsed";
  let reopenSize = DEFAULT_OPEN_SIZE;
  let creating = 0;
  let collapsing = false;
  const record = watchUiState(uiAddress({
    deviceId: context.deviceId, entityId: consoleKey(context), view: "console", kind: "fold",
  }), (saved) => {
    size = consoleSize(saved?.size);
    reopenSize = (size === "collapsed" ? saved?.reopenSize : size) === "full" ? "full" : DEFAULT_OPEN_SIZE;
    paint();
  });

  const setSize = (next) => record.write({ size: next, reopenSize: next === "collapsed" ? reopenSize : next });

  return {
    ready: record.ready, dispose: record.dispose, setSize,
    get size() { return size; },
    get reopenSize() { return reopenSize; },
    // Cover the cache write and readback as well as the RPC. A push may
    // remove the old shell before the new shell has reached the strip.
    async create(open) {
      creating++;
      try { await open(); }
      finally {
        creating--;
        if (!creating) paint();
      }
    },
    collapseIfEmpty(empty) {
      if (!empty || creating) return false;
      focusBarBeforeRemoval(host);
      if (size === "collapsed") return false;
      if (!collapsing) {
        collapsing = true;
        void setSize("collapsed").finally(() => { collapsing = false; });
      }
      return true;
    },
  };
}

function focusBarBeforeRemoval(host) {
  const focused = document.activeElement;
  if (!host.contains(focused) || !focused.closest(".console-body, .console-tab, .console-grow")) return;
  const trigger = host.closest("[data-consoles-folded]")?.querySelector(".phone-console-count");
  (trigger || host.querySelector("#console-toggle"))?.focus({ preventScroll: true });
}

export function revealConsoleBody(region, size) {
  // On phones the body is the drawer. Keep its height available to hide()
  // after the region has already changed to the collapsed bar.
  region.dataset.openSize = size;
  reveal(region, { axis: "height" });
}

export function hideConsoleBody(region, stillClosed, disposePane) {
  hide(region, { axis: "height" }).then(() => {
    if (!stillClosed()) return;
    disposePane();
    region.innerHTML = "";
  });
}
