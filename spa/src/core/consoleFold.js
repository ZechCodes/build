import { consoleKey, consoleSize, DEFAULT_OPEN_SIZE, toggledConsoleSize } from "./consoleModel.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { hide, reveal } from "./motion.js";

// Both consoles keep the last open height when the roster closes the panel.
// Only the committed fold is painted, just as for a manual collapse.
export function watchConsoleFold(host, context, paint) {
  let size = "collapsed";
  let reopenSize = DEFAULT_OPEN_SIZE;
  let creating = 0;
  let emptyHandled = false;
  let collapsing = false;
  const record = watchUiState(uiAddress({
    deviceId: context.deviceId, entityId: consoleKey(context), view: "console", kind: "fold",
  }), (saved) => {
    size = consoleSize(saved?.size);
    const lastOpen = size === "collapsed" ? saved?.reopenSize : size;
    reopenSize = lastOpen === "full" ? "full" : DEFAULT_OPEN_SIZE;
    paint();
  });

  const setSize = (next) => record.write({ size: next, reopenSize: next === "collapsed" ? reopenSize : next });

  return {
    ready: record.ready, dispose: record.dispose, setSize,
    get size() { return size; },
    get reopenSize() { return reopenSize; },
    toggle({ showEmpty = false } = {}) {
      if (showEmpty && size === "collapsed") emptyHandled = true;
      return setSize(toggledConsoleSize(size, reopenSize));
    },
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
    // Repair a stale fold on the first confirmed empty roster, then only
    // fold again after a tab appears. A repeated read must not undo a
    // deliberate empty open, including one made in another window.
    collapseIfEmpty(empty, confirmed) {
      if (!empty) {
        emptyHandled = false;
        return false;
      }
      focusBarBeforeRemoval(host);
      if (!confirmed || creating || emptyHandled) return false;
      if (size === "collapsed") {
        emptyHandled = true;
        return false;
      }
      if (!collapsing) {
        collapsing = true;
        void setSize("collapsed").finally(() => { collapsing = false; });
      }
      return true;
    },
  };
}

function focusBarBeforeRemoval(host) {
  const focused = host.ownerDocument.activeElement;
  if (!host.contains(focused) || !focused.closest(".console-body, .console-tab")) return;
  const bar = host.closest("#phone-bottom-bar");
  // A visible phone panel can hide both ways into the console.
  const target = bar?.hasAttribute("data-console-controls-hidden")
    ? host.ownerDocument.querySelector("#side-panel > :is(#inbox-rail, #conversation-host):not([inert])")
    : host.closest("[data-consoles-folded]")?.querySelector(".phone-console-count") || host.querySelector("#console-toggle");
  target?.focus({ preventScroll: true });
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
