// Ctrl+K and ⌘K: when the key means "search Build", and how to write it down.
//
// It works from an ordinary text field, so a drafted message is no obstacle.
// Editors and terminals keep it, and on a Mac so does plain Ctrl+K in any text
// field, where it deletes to the end of the line.

const NATIVE_KEYS = ".cm-editor, .monaco-editor, .xterm, .terminal, .term-screen, .console-pane, [data-terminal]";
const TEXT_FIELD = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

const onMac = () => /^mac/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? "");

export const searchShortcutLabel = () => (onMac() ? "⌘K" : "Ctrl K");

/** Whether the event, or the focus it came from, is inside `selector`. */
const standsIn = (event, selector) => Boolean(event.target?.closest?.(selector) || document.activeElement?.closest(selector));

const macDeletesLine = (event) => onMac() && event.ctrlKey && !event.metaKey && standsIn(event, TEXT_FIELD);

const isCommandK = (event) => event.key?.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;

export function isSearchShortcut(event) {
  return isCommandK(event) && !event.isComposing && !event.defaultPrevented
    && !standsIn(event, NATIVE_KEYS) && !macDeletesLine(event);
}
