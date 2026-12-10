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

function pasteEvent(screen, text) {
  const event = new Event("paste", { cancelable: true, bubbles: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  screen.dispatchEvent(event);
  return event;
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
    ["Ctrl+V", "v", { ctrlKey: true, code: "KeyV" }],
    ["Ctrl+Shift+V", "V", { ctrlKey: true, shiftKey: true, code: "KeyV" }],
    ["Cmd+V", "v", { metaKey: true, code: "KeyV" }],
  ])("routes %s once, with or without a selection", async (_label, key, modifiers) => {
    for (const selection of ["selected", ""]) {
      const { api, press, screen, terminal, dispose } = setup({ platform, selection });
      const native = platform === "MacIntel" ? modifiers.metaKey === true : modifiers.ctrlKey === true;
      expect(press(key, modifiers)).toBe(!native);
      if (native) {
        expect(pasteEvent(screen, "pasted").defaultPrevented).toBe(true);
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
  let focusedDuringCopy;
  const execCommand = vi.fn(() => {
    document.querySelector("textarea[readonly]").focus();
    focusedDuringCopy = document.activeElement;
    return true;
  });
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  try {
    const { press, screen } = setup({ clipboard: null, selection: "selected" });
    press("c", { ctrlKey: true });
    await Promise.resolve();
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
    expect(focusedDuringCopy).toBeInstanceOf(HTMLTextAreaElement);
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

describe.each(["native paste event", "clipboard API"])("%s strips embedded terminal control bytes", (route) => {
  it("allows only the emulator to frame the paste and preserves text whitespace", async () => {
    const marker = "\x1b[201~";
    const clipboardText = `alpha${marker}beta\x9b201~gamma\x03\tδ\nε\r`;
    const clipboard = { readText: vi.fn().mockResolvedValue(clipboardText) };
    const { press, screen, terminal } = setup({ clipboard, platform: "MacIntel" });
    const writes = [];
    terminal.paste.mockImplementation((text) => writes.push(`\x1b[200~${text}${marker}`));
    if (route === "native paste event") {
      pasteEvent(screen, clipboardText);
    } else {
      press("v", { ctrlKey: true, code: "KeyV" });
    }
    await Promise.resolve();
    expect(writes).toEqual([`\x1b[200~alpha[201~beta201~gamma\tδ\nε\r${marker}`]);
  });
});

it.each([
  ["Dvorak", "c", "KeyI", "v", "Period"],
  ["Cyrillic", "с", "KeyC", "м", "KeyV"],
])("recognizes %s copy and paste", async (_layout, copy, copyCode, paste, pasteCode) => {
  const { api, press, terminal } = setup({ selection: "selected" });
  expect(press(copy, { ctrlKey: true, code: copyCode })).toBe(true);
  expect(api.writeText).toHaveBeenCalledExactlyOnceWith("selected");
  expect(press(paste, { ctrlKey: true, code: pasteCode })).toBe(true);
  await Promise.resolve();
  expect(terminal.paste).toHaveBeenCalledExactlyOnceWith("pasted");
});

it("honors unrelated Latin letters on the physical C and V keys", () => {
  const { api, press } = setup({ selection: "selected" });
  expect(press("j", { ctrlKey: true, code: "KeyC" })).toBe(false);
  expect(press("k", { ctrlKey: true, code: "KeyV" })).toBe(false);
  expect(press("é", { ctrlKey: true, code: "KeyV" })).toBe(false);
  expect(api.writeText).not.toHaveBeenCalled();
  expect(api.readText).not.toHaveBeenCalled();
});
