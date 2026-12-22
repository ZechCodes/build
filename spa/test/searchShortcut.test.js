// @vitest-environment jsdom
// When Ctrl+K and ⌘K mean "search Build", and when they stay with whatever has
// the focus.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSearchShortcut, searchShortcutLabel } from "../src/core/searchShortcut.js";

const onPlatform = (platform) => vi.stubGlobal("navigator", { platform });
/** Whether the shortcut answers a key pressed in `html`'s [data-here]. */
function answers(html, init = {}, { handled = false } = {}) {
  document.body.innerHTML = html;
  const target = document.querySelector("[data-here]") || document.body;
  let answer = null;
  const listen = (event) => {
    if (handled) event.preventDefault();
    answer = isSearchShortcut(event);
  };
  document.addEventListener("keydown", listen, { once: true });
  target.focus();
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true, ...init }));
  return answer;
}

beforeEach(() => onPlatform("Linux x86_64"));
afterEach(() => vi.unstubAllGlobals());

describe("the search shortcut", () => {
  it.each([
    ["the page", ""],
    ["a chat composer", "<textarea data-here></textarea>"],
    ["a rich composer", '<div contenteditable="true" tabindex="0" data-here></div>'],
    ["a task's title", '<input data-here type="text">'],
  ])("answers Ctrl+K and ⌘K from %s", (_place, html) => {
    expect(answers(html)).toBe(true);
    expect(answers(html, { ctrlKey: false, metaKey: true })).toBe(true);
    expect(answers(html, { key: "K" })).toBe(true);
  });

  it.each(["cm-editor", "monaco-editor", "xterm", "terminal", "term-screen", "console-pane"])("leaves the key to a .%s", (name) => {
    const html = `<div class="${name}"><textarea data-here></textarea></div>`;
    expect(answers(html)).toBe(false);
    expect(answers(html, { ctrlKey: false, metaKey: true })).toBe(false);
  });

  it("leaves the key to a focused terminal when the event is aimed at the page", () => {
    document.body.innerHTML = '<div data-terminal><textarea></textarea></div>';
    document.querySelector("textarea").focus();
    const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true });
    expect(isSearchShortcut(event)).toBe(false);
  });

  it.each([
    ["another letter", { key: "n" }], ["no modifier", { ctrlKey: false }], ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }], ["an input method", { isComposing: true }],
  ])("ignores %s", (_what, init) => {
    expect(answers("<textarea data-here></textarea>", init)).toBe(false);
  });

  it("ignores a key somebody else has handled", () => {
    expect(answers("", {}, { handled: true })).toBe(false);
  });

  it("leaves a Mac's Ctrl+K in a text field to delete the line", () => {
    onPlatform("MacIntel");
    const field = "<textarea data-here></textarea>";
    expect(answers(field)).toBe(false);
    expect(answers(field, { ctrlKey: false, metaKey: true })).toBe(true);
    expect(answers("")).toBe(true);
  });

  it("is written the way the machine writes it", () => {
    expect(searchShortcutLabel()).toBe("Ctrl K");
    onPlatform("MacIntel");
    expect(searchShortcutLabel()).toBe("⌘K");
  });
});
