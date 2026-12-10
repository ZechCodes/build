// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountTerminalClipboard } from "../src/terminal/clipboard.js";

function setup({ platform = "Linux x86_64", selection = "", clipboard } = {}) {
  const screen = document.createElement("div");
  screen.tabIndex = 0;
  document.body.append(screen);
  screen.focus();
  const terminal = {
    getSelection: () => selection,
    hasSelection: () => Boolean(selection),
    clearSelection: vi.fn(() => { selection = ""; }),
    paste: vi.fn(),
  };
  const api = clipboard === undefined
    ? { writeText: vi.fn().mockResolvedValue(), readText: vi.fn().mockResolvedValue("pasted") }
    : clipboard;
  const dispose = mountTerminalClipboard(screen, terminal, { platform, clipboard: api });
  const press = (key, modifiers) => {
    const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...modifiers });
    screen.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { api, dispose, press, screen, terminal };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe.each(["MacIntel", "Linux x86_64", "Win32"])("terminal copy on %s", (platform) => {
  it.each([
    ["Ctrl+C", "c", { ctrlKey: true }, true],
    ["Ctrl+Shift+C", "C", { ctrlKey: true, shiftKey: true }, false],
    ["Cmd+C", "c", { metaKey: true }, false],
  ])("%s copies a selection and only plain Ctrl+C clears it", (_label, key, modifiers, clears) => {
    const { api, press, terminal } = setup({ platform, selection: "selected" });
    expect(press(key, modifiers)).toBe(true);
    expect(api.writeText).toHaveBeenCalledExactlyOnceWith("selected");
    expect(terminal.clearSelection).toHaveBeenCalledTimes(Number(clears));
  });

  it.each([
    ["Ctrl+C", "c", { ctrlKey: true }, false],
    ["Ctrl+Shift+C", "C", { ctrlKey: true, shiftKey: true }, true],
    ["Cmd+C", "c", { metaKey: true }, true],
  ])("handles %s with an empty selection", (_label, key, modifiers, handled) => {
    const { api, press } = setup({ platform });
    expect(press(key, modifiers)).toBe(handled);
    expect(api.writeText).not.toHaveBeenCalled();
  });
});

describe.each(["MacIntel", "Linux x86_64", "Win32"])("terminal paste on %s", (platform) => {
  it.each([
    ["Ctrl+V", "v", { ctrlKey: true }],
    ["Ctrl+Shift+V", "V", { ctrlKey: true, shiftKey: true }],
    ["Cmd+V", "v", { metaKey: true }],
  ])("routes %s once, with or without a selection", async (_label, key, modifiers) => {
    for (const selection of ["selected", ""]) {
      const { api, press, screen, terminal, dispose } = setup({ platform, selection });
      const native = platform === "MacIntel" ? modifiers.metaKey === true : modifiers.ctrlKey === true;
      expect(press(key, modifiers)).toBe(!native);
      if (native) {
        const event = new Event("paste", { cancelable: true, bubbles: true });
        Object.defineProperty(event, "clipboardData", { value: { getData: () => "pasted" } });
        screen.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
      await Promise.resolve();
      expect(api.readText).toHaveBeenCalledTimes(Number(!native));
      expect(terminal.paste).toHaveBeenCalledExactlyOnceWith("pasted");
      expect(terminal.clearSelection).not.toHaveBeenCalled();
      expect(press(key, { ...modifiers, repeat: true })).toBe(true);
      expect(terminal.paste).toHaveBeenCalledTimes(1);
      dispose();
      expect(press(key, modifiers)).toBe(false);
    }
  });
});

it("uses the shared copy fallback and restores terminal focus", async () => {
  const execCommand = vi.fn(() => true);
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  try {
    const { press, screen } = setup({ clipboard: null, selection: "selected" });
    press("c", { ctrlKey: true });
    await Promise.resolve();
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
    expect(document.activeElement).toBe(screen);
  } finally {
    delete document.execCommand;
  }
});

it("drops a refused clipboard read without changing the terminal", async () => {
  const clipboard = { readText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) };
  const { press, terminal } = setup({ platform: "MacIntel", selection: "selected", clipboard });
  expect(press("v", { ctrlKey: true })).toBe(true);
  await Promise.resolve();
  expect(clipboard.readText).toHaveBeenCalledOnce();
  expect(terminal.paste).not.toHaveBeenCalled();
  expect(terminal.clearSelection).not.toHaveBeenCalled();
});

it("discards a clipboard read that completes after disposal", async () => {
  const { dispose, press, terminal } = setup({ platform: "MacIntel" });
  press("v", { ctrlKey: true });
  dispose();
  await Promise.resolve();
  expect(terminal.paste).not.toHaveBeenCalled();
});

it.each([
  ["c", {}],
  ["c", { ctrlKey: true, altKey: true }],
  ["v", { ctrlKey: true, metaKey: true }],
  ["v", { ctrlKey: true, isComposing: true }],
])("leaves unrelated input alone", (key, modifiers) => {
  const { api, press } = setup({ selection: "selected" });
  expect(press(key, modifiers)).toBe(false);
  expect(api.writeText).not.toHaveBeenCalled();
  expect(api.readText).not.toHaveBeenCalled();
});

it("ignores the character at a click without a drag selection", () => {
  const { api, press, terminal } = setup();
  terminal.getSelection = () => "x";
  expect(press("c", { metaKey: true })).toBe(true);
  expect(api.writeText).not.toHaveBeenCalled();
});

it("copies the canvas selection for a native Edit menu copy command", () => {
  const { api, screen, terminal } = setup({ selection: "selected" });
  const event = new Event("copy", { cancelable: true, bubbles: true });
  screen.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(api.writeText).toHaveBeenCalledExactlyOnceWith("selected");
  expect(terminal.clearSelection).not.toHaveBeenCalled();
});
