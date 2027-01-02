// Reusable terminal pane — a ghostty-web terminal wired to one keyed PTY on the
// shared terminal socket (§6). Mounts into any host element; dispose() tears down
// the client-side view ONLY. It never closes the server PTY — terminals persist
// across tab switches and reloads; an explicit close is term.close (the tab's ×).

import { defineChunk } from "../core/loadChunk.js";
import { createTouchScroll, createWheelQuantizer } from "./touchScroll.js";
import { createWheelReporter } from "./mouseWheel.js";
import { mountTerminalClipboard } from "./clipboard.js";
import { terminalTheme } from "../core/theme.js";
import { coarsePointer, mountKeyBar } from "./keyBar.js";
import { applyModifiers, createStickyModifiers } from "./touchKeys.js";

const loadTerminal = defineChunk("ghostty-web", () => import("ghostty-web"), { onDemand: true });
let ghosttyReady = null; // module-level: boot ghostty-web (wasm inlined) once per page.
function loadGhostty() {
  ghosttyReady ??= loadTerminal().then(async (m) => { await m.init(); return m; }).catch(error => {
    ghosttyReady = null;
    throw error;
  });
  return ghosttyReady;
}

// Setup can stop at any resource, including while attach is pending. Each
// acquisition records its teardown immediately, so failed mounts and ordinary
// disposal release the same resources exactly once.
function createPaneCleanup() {
  const releases = [];
  let disposed = false;
  return {
    add(release) { releases.push(release); },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const release of releases.reverse()) {
        try { release(); } catch { /* finish releasing the remaining resources */ }
      }
    },
  };
}

function mountTerminalFailure(host) {
  const notice = document.createElement("div");
  notice.className = "term-conn";
  notice.setAttribute("role", "status");
  const message = document.createElement("span");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry";
  notice.append(message, retry);
  return {
    paint(failure) {
      if (!failure) { notice.remove(); return; }
      message.textContent = failure.message;
      retry.hidden = !failure.retry;
      retry.onclick = failure.retry;
      host.append(notice);
    },
    dispose() { retry.onclick = null; notice.remove(); },
  };
}

function terminalPaneCallbacks(term, failure, onExit) {
  return {
    cols: term.cols,
    rows: term.rows,
    afterRender: true,
    onSnapshot: (bytes, applied) => {
      term.clearSelection();
      // Ghostty's JS reset replaces the WASM terminal and leaves the selection
      // manager pointing at the freed instance. Reset the emulator in place.
      term.write("\x18\x1bc"); // CAN cancels an incomplete escape sequence, then RIS resets.
      term.write(bytes, applied);
    },
    onOutput: (bytes, applied) => term.write(bytes, applied),
    onClosed: (reason) => onExit?.(reason),
    onFailure: failure.paint,
  };
}

/**
 * mountTerminalPane(host, { attach, input, resize, onExit }) → { dispose, fit, terminal }
 *   attach — (opts) => attach promise: the manager's attachTerminal/attachAgent,
 *            bound with the term_id/task_id (the caller may fold in its own onLive).
 *            The pane supplies onSnapshot/onOutput/onClosed via `opts`.
 *   input  — (data) => promise (term.input)
 *   resize — (cols, rows) => promise (term.resize)
 *   onExit — (reason) => void: tab-level reaction (close the tab / show a quiet chip).
 *   onInputError — (err) => void (optional): a rejected input RPC. Defaults to a
 *            no-op (user terminals swallow it). The agent pane passes a handler
 *            so a keystroke into a dead session surfaces "no active agent
 *            session" instead of silently doing nothing.
 *   isTouchDevice — () => bool (optional): whether to grow the touch key bar.
 *            Defaults to the pointer type; injected by tests.
 *   isCurrent / signal — ownership checks after the shared WASM load settles,
 *            before acquiring resources or replacing the host's content.
 */
export async function mountTerminalPane(host, { attach, input, resize, onExit, onInputError, isTouchDevice = coarsePointer, isCurrent = () => true, signal }) {
  const { Terminal, FitAddon } = await loadGhostty();
  if (signal?.aborted || !isCurrent()) throw new Error("This terminal pane closed.");
  const cleanup = createPaneCleanup();
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    cleanup.add(() => target.removeEventListener(type, handler, options));
  };
  try {
    host.innerHTML = "";
    // The terminal gets its own box rather than the whole host, so the touch key
    // bar can be a sibling below it: a bar overlaid on the screen would cover the
    // bottom rows, which is exactly where a shell's prompt lives.
    const screen = document.createElement("div");
    cleanup.add(() => screen.remove());
    screen.className = "term-screen";
    host.appendChild(screen);
    const term = new Terminal({ fontSize: 13, theme: terminalTheme() });
    cleanup.add(() => term.dispose?.());
    term.open(screen);
    cleanup.add(mountTerminalClipboard(screen, term));

    // A PTY app that tracks the mouse (Claude Code: DECSET 1000 + SGR 1006) gets
    // real scroll reports; without this, ghostty's alt-screen fallback turns the
    // wheel into arrow keys, which such apps reject ("use PgUp/PgDn to scroll").
    const wheelReporter = createWheelReporter({
      hasMouseTracking: () => term.hasMouseTracking?.() ?? false,
      isSgr: () => term.getMode?.(1006) ?? false,
      getCellSize: () => {
        const metrics = term.renderer?.getMetrics?.();
        return { width: metrics?.width ?? 9, height: metrics?.height ?? 20 };
      },
      send: (data) => input(data).catch(() => {}), // a dead session drops scrolls quietly
    });
    term.attachCustomWheelEventHandler?.((event) => wheelReporter(event, screen.getBoundingClientRect()));

    // ghostty-web registers only mouse/wheel listeners on the host, so on touch
    // devices a drag does nothing. Translate one-finger drags into synthetic
    // pixel-mode wheel events at the host — ghostty's own handleWheel then scrolls
    // scrollback on the normal screen and emits arrow keys on the alternate screen.
    // touch-action:none set here (not CSS) so it travels with every mount site.
    screen.style.touchAction = "none";
    const touchScroll = createTouchScroll({
      dispatchWheel: createWheelQuantizer({
        isAltScreen: () => term.buffer.active.type === "alternate",
        // Same fallback as ghostty's own pixel→line conversion when metrics are absent.
        getCellHeight: () => term.renderer?.getMetrics?.()?.height ?? 20,
        emit: (deltaY) => screen.dispatchEvent(new WheelEvent("wheel", {
          deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL, bubbles: true, cancelable: true,
        })),
      }),
      requestFrame: (cb) => window.requestAnimationFrame(cb),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
    });
    cleanup.add(() => touchScroll.dispose());
    listen(screen, "touchstart", touchScroll.onTouchStart, { passive: true });
    listen(screen, "touchmove", touchScroll.onTouchMove, { passive: false });
    // Capture: after a scroll drag, onTouchEnd stops propagation before ghostty's
    // canvas touchend handler focuses the textarea (which would pop the keyboard).
    listen(screen, "touchend", touchScroll.onTouchEnd, { capture: true });
    listen(screen, "touchcancel", touchScroll.onTouchCancel);

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    fitAddon.fit();

    // Refit the terminal (and the PTY) to the host's current box. We compute the
    // target grid with proposeDimensions() but apply it with a direct term.resize()
    // rather than the addon's fit(): fit() carries a _lastCols cache and a 50ms
    // _isResizing guard that, when several triggers fire close together, can swallow
    // the real update. A direct resize is deterministic and idempotent (skipped when
    // the grid is unchanged), and still emits the terminal's onResize → the PTY.
    const fit = () => {
      const dims = fitAddon.proposeDimensions();
      if (!dims || !(dims.cols > 0) || !(dims.rows > 0)) return;
      if (dims.cols !== term.cols || dims.rows !== term.rows) term.resize(dims.cols, dims.rows);
    };

    // The sticky Ctrl/Alt latch. It is shared with the key bar rather than owned
    // by it, because a modifier armed on the bar has to apply to the keystroke
    // that follows — and that keystroke comes from the SOFT KEYBOARD, through
    // onData, which the bar never sees. Armed on the bar, spent here.
    const sticky = createStickyModifiers();
    const send = (data) => input(data).catch((err) => onInputError && onInputError(err));

    // A rejected input RPC on a live session is unexpected; on a DEAD session it
    // means the keystroke hit an ended agent — surface it (onInputError) rather
    // than swallow, so the caller can show the idle state. No handler → swallow
    // (a user terminal's transient failures self-heal on the next re-attach).
    const dataSubscription = term.onData((data) => {
      send(applyModifiers(data, sticky.pressed()));
      sticky.consume();
    });
    cleanup.add(() => dataSubscription?.dispose());
    // A resize RPC that the bridge rejects on a healthy connection leaves the PTY
    // grid diverged from the rendering, so don't swallow it silently — log it
    // (disconnect/timeout failures still self-heal on the next reconnect's re-attach).
    const resizeSubscription = term.onResize(({ cols, rows }) => resize(cols, rows).catch((err) => console.warn("terminal resize failed:", err)));
    cleanup.add(() => resizeSubscription?.dispose());

    // Esc, Tab and the modifiers are simply absent from a phone's soft keyboard,
    // so a touch device gets them as a bar under the screen. A pointer device has
    // a real keyboard and gets nothing.
    const keyBar = isTouchDevice()
      ? mountKeyBar(host, { send, sticky, applicationCursor: () => term.getMode?.(1) ?? false })
      : null;
    cleanup.add(() => keyBar?.dispose());

    // Expose the most-recently-mounted/focused pane for the QA harness.
    const claim = () => { window.__buildTerminal = term; };
    cleanup.add(() => { if (window.__buildTerminal === term) delete window.__buildTerminal; });
    claim();
    listen(screen, "focusin", claim);

    const failure = mountTerminalFailure(host);
    cleanup.add(failure.dispose);
    await attach(terminalPaneCallbacks(term, failure, onExit));

    const resizeObserver = new ResizeObserver(() => fit());
    cleanup.add(() => resizeObserver.disconnect());
    resizeObserver.observe(screen);
    listen(window, "resize", fit);

    return {
      terminal: term,
      fit,
      dispose: cleanup.dispose,
    };
  } catch (error) {
    cleanup.dispose();
    throw error;
  }
}
