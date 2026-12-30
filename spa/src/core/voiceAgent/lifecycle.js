import { PHONE_UP_TO } from "../layoutModel.js";

const SHORTCUT_EXCLUDED = 'button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, .monaco-editor, .xterm, .terminal, .term-screen, .console-pane, [data-terminal]';
const MODIFIERS = ["altKey", "ctrlKey", "metaKey", "shiftKey"];
const belongsTo = (event, selector) => Boolean(event.target?.closest?.(selector));

const phoneQuery = `(max-width: ${PHONE_UP_TO}px)`;

export function voicePhoneDetector(windowRef = window, viewport = windowRef.matchMedia(phoneQuery)) {
  const handheld = /\b(?:iPhone|iPod|Android.*Mobile)\b/u.test(windowRef.navigator.userAgent);
  return () => viewport.matches || handheld;
}

export function mountVoiceLifecycle(controller, { windowRef = window, documentRef = document } = {}) {
  const phone = windowRef.matchMedia(phoneQuery);
  const isPhone = voicePhoneDetector(windowRef, phone);
  let shortcutPress;
  let title;

  function updateTitle() {
    const show = !isPhone() && documentRef.hidden && controller.state().mic === "ready";
    if (show && title === undefined) {
      title = documentRef.title;
      documentRef.title = `Listening · ${title}`;
    } else if (!show && title !== undefined) {
      documentRef.title = title;
      title = undefined;
    }
  }

  function endPress() {
    shortcutPress = null;
    controller.release();
  }

  function hidden() {
    if (!documentRef.hidden) { updateTitle(); return; }
    endPress();
    if (isPhone()) controller.interrupt("audio_interrupted");
    updateTitle();
  }

  function widthChanged() {
    if (shortcutPress) endPress();
    hidden();
  }

  function freeze() {
    endPress();
    if (isPhone()) controller.interrupt("audio_interrupted");
  }

  const pagehide = () => { endPress(); controller.stop(); };

  function keydown(event) {
    const { shortcut } = controller.state();
    if (!shortcut || !canUseShortcut(event, documentRef) || !matchesShortcut(event, shortcut)) return;
    const owner = { shortcut };
    if (!controller.press(owner)) return;
    shortcutPress = owner;
    event.preventDefault();
  }

  function keyup(event) {
    const owner = shortcutPress;
    if (!owner) return;
    if (event.code !== owner.shortcut.code && matchModifiers(event, owner.shortcut)) return;
    shortcutPress = null;
    controller.release(owner);
  }

  const escape = (event) => { if (event.key === "Escape") endPress(); };
  const focusout = () => { if (shortcutPress) endPress(); };

  const listeners = [
    [windowRef, "keydown", escape, true],
    [windowRef, "keydown", keydown, false],
    [windowRef, "keyup", keyup, true],
    [windowRef, "blur", endPress, false],
    [windowRef, "pagehide", pagehide, false],
    [documentRef, "visibilitychange", hidden, false],
    [documentRef, "freeze", freeze, false],
    [documentRef, "focusout", focusout, false],
    [phone, "change", widthChanged, false],
  ];
  for (const [target, event, listener, capture] of listeners) target.addEventListener(event, listener, capture);
  const unsubscribe = controller.subscribe((state) => {
    if (!state.pressed) shortcutPress = null;
    updateTitle();
  });

  return () => {
    unsubscribe();
    for (const [target, event, listener, capture] of listeners) target.removeEventListener(event, listener, capture);
    endPress();
    if (title !== undefined) documentRef.title = title;
  };
}

function canUseShortcut(event, documentRef) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return false;
  if (documentRef.hidden || !documentRef.hasFocus()) return false;
  if (belongsTo(event, SHORTCUT_EXCLUDED) || documentRef.activeElement?.closest(SHORTCUT_EXCLUDED)) return false;
  return !documentRef.querySelector('#scrim.show, dialog[open], [aria-modal="true"]:not([hidden])');
}

const matchModifiers = (event, shortcut) => MODIFIERS.every((key) => event[key] === Boolean(shortcut[key]));
const matchesShortcut = (event, shortcut) => event.code === shortcut.code && matchModifiers(event, shortcut);
