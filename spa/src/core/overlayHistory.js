// Back closes what covers the page (#582). A phone's Back is how a full-screen
// view is left, and without this it would leave the chat behind it instead.
//
// The overlay gets a history entry of its own at the same address, so the
// router, which listens for the address changing, never hears of it. The entry
// carries the page's own state along with the overlay's mark.

/** How long a new overlay waits for the last one's entry to be taken off. */
const UNWIND_MAX_MS = 500;

let serial = 0;
let unwinding = Promise.resolve();

const markOf = (win) => win.history.state?.overlay;

/** Go back past an entry, and say when that has happened. */
function unwind(win) {
  unwinding = new Promise((resolve) => {
    const settled = () => {
      win.removeEventListener("popstate", settled);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(settled, UNWIND_MAX_MS);
    win.addEventListener("popstate", settled);
  });
  win.history.back();
}

/** Leave the entry to the chat that was opened in it: a chat writes over the
 *  current address, and going back would undo that. */
function unmark(win) {
  const { overlay: _mark, ...state } = win.history.state;
  win.history.replaceState(state, "");
}

/**
 * Call `close` when the reader goes back, or when a link moves the page on.
 * Answers what to call once the overlay has closed, for any reason: it takes
 * the entry off again if it is still the current one.
 */
export function closeOnBack(close, win = window) {
  // Marked by time too: an entry can outlive a reload, and the count does not.
  const mark = `${Date.now()}-${++serial}`;
  let open = true;
  let covered = null; // the address beneath, once the entry is there

  const stop = () => {
    open = false;
    win.removeEventListener("popstate", moved);
    win.removeEventListener("hashchange", moved);
  };
  const moved = () => {
    if (markOf(win) === mark) return;
    stop();
    close();
  };
  // Pushed now, unless the last overlay's entry is still coming off, which
  // would take this one with it.
  const cover = () => {
    if (!open) return;
    win.history.pushState({ ...win.history.state, overlay: mark }, "");
    covered = win.location.href;
    win.addEventListener("popstate", moved);
    win.addEventListener("hashchange", moved);
  };
  void unwinding.then(cover);

  return () => {
    if (!open) return;
    stop();
    if (!covered || markOf(win) !== mark) return;
    if (win.location.href === covered) unwind(win);
    else unmark(win);
  };
}
