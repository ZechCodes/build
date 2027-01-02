import { claimSurface, releaseSurface } from "../openSurface.js";
import { canShareVoiceSelection, shareVoiceSelection } from "./selectionShare.js";
import { voiceErrorMessage } from "./status.js";

const modifierCodes = /^(Alt|Control|Meta|Shift)(Left|Right)$/u;
const modifiers = [
  ["ctrlKey", "Ctrl"], ["altKey", "Alt"], ["shiftKey", "Shift"], ["metaKey", "⌘"],
];
export const OPEN_MIC_PROMPT = "Switch to open mic? Your microphone can send audio whenever this session is live.";

function shortcutName(shortcut) {
  if (!shortcut) return "Set shortcut";
  const parts = modifiers.filter(([property]) => shortcut[property]).map(([, label]) => label);
  return [...parts, shortcut.code.replace(/^(Key|Digit)(?=[A-Z0-9]$)/u, "")].join("+");
}

function menuButton(label, action, { pressed, primary = false } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = primary ? "btn primary" : "btn";
  button.textContent = label;
  if (pressed !== undefined) button.setAttribute("aria-pressed", String(pressed));
  button.onclick = action;
  return button;
}

function description(text) {
  const node = document.createElement("p");
  node.textContent = text;
  return node;
}

function providerDisclosure(destination) {
  if (!destination) return null;
  const model = destination.model ? ` (${destination.model})` : "";
  return description(`Voice uses ${destination.label}${model}. ${(trustOf[destination.trust] ?? trustOf.personal)(destination)}`);
}

const trustOf = {
  hosted: () => "On hosted HTTPS, voice audio and text are encrypted in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.",
  personal: ({ hostname }) =>
    `The personal HTTPS endpoint${hostname ? ` at ${hostname}` : ""} terminates TLS and can read voice audio and text.`,
  device: () => "Voice audio and text are encrypted between this browser and that device. A TURN server between them cannot read either.",
};

/** Above its button, unless there is more room below: a full console stands its
 *  bar at the top of the page. */
function place(element, trigger) {
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop || 0;
  const height = viewport?.height || window.innerHeight;
  const anchor = trigger.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const opensUp = anchor.top - top >= top + height - anchor.bottom;
  const targetTop = opensUp ? anchor.top - box.height - 8 : anchor.bottom + 8;
  element.style.maxHeight = `${Math.max(0, height - 16)}px`;
  element.style.left = `${Math.max(8, Math.min(anchor.right - box.width, window.innerWidth - box.width - 8))}px`;
  element.style.top = `${Math.max(top + 8, Math.min(targetTop, top + height - box.height - 8))}px`;
}

function changeOpenMode(panel, controller, close) {
  panel.replaceChildren(description(OPEN_MIC_PROMPT),
    menuButton("Switch to open mic", () => {
      controller.setMode("open");
      close(true);
    }, { primary: true }),
    menuButton("Cancel", () => close(true)));
  panel.querySelector("button").focus();
}

function addShortcutControls(row, controller, repaint) {
  const button = menuButton(shortcutName(controller.state().shortcut), () => {
    button.textContent = "Press a keyboard shortcut";
    button.dataset.recordingShortcut = "";
  });
  button.onkeydown = (event) => {
    if (!("recordingShortcut" in button.dataset) || !event.code || event.repeat || event.isComposing) return;
    if (event.key === "Escape" || event.key === "Tab" || modifierCodes.test(event.code)) return;
    event.stopPropagation();
    event.preventDefault();
    const shortcut = Object.fromEntries(modifiers.map(([property]) => [property, event[property]]));
    controller.setShortcut({ ...shortcut, code: event.code });
    repaint();
  };
  row.append(button);
  if (controller.state().shortcut) row.append(menuButton("Clear shortcut", () => {
    controller.setShortcut(null);
    repaint();
  }));
}

function inputMenu(panel, controller, close) {
  const { mode, muted } = controller.state();
  const modes = document.createElement("div");
  modes.className = "voice-menu-actions";
  const select = (next) => {
    if (mode === next) { close(true); return; }
    if (next === "open") { changeOpenMode(panel, controller, close); return; }
    controller.setMode(next);
    close(true);
  };
  modes.append(menuButton("Open mic", () => select("open"), { pressed: mode === "open" }),
    menuButton("Push to talk", () => select("ptt"), { pressed: mode === "ptt" }));
  const heading = description("Keyboard shortcut");
  heading.className = "voice-menu-heading";
  const row = document.createElement("div");
  row.className = "voice-menu-actions";
  addShortcutControls(row, controller, () => { inputMenu(panel, controller, close); panel.querySelector(".voice-menu-heading + div button").focus(); });
  panel.replaceChildren(modes, menuButton(muted ? "Unmute microphone" : "Mute microphone", () => {
    controller.setMuted(!muted);
    close(true);
  }), heading, row);
  if (canShareVoiceSelection()) panel.append(menuButton("Share selected text with voice", () => {
    void shareVoiceSelection();
    close(true);
  }));
}

const actionHtml = {
  start: ["Start voice", "Start voice"],
  error: ["Voice session", "Retry voice"],
  settings: ["Voice input settings", ""],
};

function startMenu(panel, controller, kind, close) {
  const state = controller.state();
  const disclosure = providerDisclosure(state.destination);
  if (kind === "error") panel.append(description(voiceErrorMessage(state.error) || "The voice session ended."));
  if (disclosure) panel.append(disclosure);
  const row = document.createElement("div");
  row.className = "voice-menu-actions";
  const start = (takeover = false) => {
    close(true);
    void controller.start({ takeover, destination: state.destination });
  };
  if (state.canStart !== false) row.append(menuButton(actionHtml[kind][1], () => start(), { primary: true }));
  if (state.canStart !== false && state.canTakeOver) row.append(menuButton("End the other session and start here", () => start(true)));
  row.append(menuButton("Cancel", () => close(true)));
  panel.append(row);
}

const focusable = (element) => element?.isConnected && !element.disabled && !element.closest("[hidden], [inert]");

/** The controller keeps one destination object until its details change, so a
 * routine reconnect is the same offer. */
const sameOffer = (first, next) => first.canStart === next.canStart && first.destination === next.destination;

/** Settings makes no offer, so it stays open whatever the machine offers. */
const offerShown = (kind, controller) => kind === "settings" ? null : controller.state();

export function createVoiceMenu(controller, allowed) {
  let panel;
  let anchor;
  let nextControl;
  let offer;
  let listeners;
  const surface = { element: () => panel, close: () => close() };

  function close(restoreFocus = false) {
    if (!panel) return;
    const canRestore = panel.contains(document.activeElement) || document.activeElement === document.body;
    listeners.abort();
    panel.remove();
    releaseSurface(surface);
    if (anchor.hasAttribute("aria-expanded")) anchor.setAttribute("aria-expanded", "false");
    if (restoreFocus && canRestore) [anchor, nextControl?.()].find(focusable)?.focus({ preventScroll: true });
    panel = anchor = nextControl = offer = null;
  }

  /** Close a dialog that voice has moved past: its button is gone, or the
   * machine it would start voice on no longer offers what the dialog says. */
  function closeIfStale() {
    if (anchor?.closest("[hidden]") || offer && !sameOffer(offer, controller.state())) close(true);
  }

  function outside(event) {
    if (!panel?.contains(event.target) && !anchor?.contains(event.target)) close();
  }

  function onKeyDown(event) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  }

  function open(kind, trigger, successor) {
    if (!allowed()) return;
    if (anchor === trigger) { close(true); return; }
    close();
    if (kind === "start" && !controller.state().destination) {
      void controller.start();
      return;
    }
    claimSurface(surface);
    anchor = trigger;
    nextControl = successor;
    offer = offerShown(kind, controller);
    if (anchor.hasAttribute("aria-expanded")) anchor.setAttribute("aria-expanded", "true");
    panel = document.createElement("div");
    panel.className = "voice-popup";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", actionHtml[kind][0]);
    panel.dataset.keepsPanel = "";
    if (kind === "settings") inputMenu(panel, controller, close);
    else startMenu(panel, controller, kind, close);
    document.body.append(panel);
    const opened = panel;
    const position = () => { if (panel === opened) place(opened, trigger); };
    position();
    panel.querySelector("button")?.focus({ preventScroll: true });
    listeners = new AbortController();
    const options = { signal: listeners.signal };
    const size = new ResizeObserver(position);
    size.observe(panel);
    listeners.signal.addEventListener("abort", () => size.disconnect(), { once: true });
    document.addEventListener("pointerdown", outside, options);
    document.addEventListener("keydown", onKeyDown, { ...options, capture: true });
    window.addEventListener("resize", position, options);
    window.visualViewport?.addEventListener("resize", position, options);
    window.visualViewport?.addEventListener("scroll", position, options);
  }

  return { open, close, closeIfStale, isOpen: () => Boolean(panel), contains: (target) => Boolean(panel?.contains(target)) };
}
