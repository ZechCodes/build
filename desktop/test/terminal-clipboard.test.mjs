import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { launch } from "./helpers/main-auth-harness.mjs";

function loadPreload(platform) {
  const messages = [];
  const listeners = new Map();
  const window = { addEventListener: (type, listener) => listeners.set(type, listener) };
  runInNewContext(readFileSync(new URL("../src/preload.cjs", import.meta.url), "utf8"), {
    process: { platform, isMainFrame: true },
    window,
    require: () => ({
      contextBridge: { exposeInMainWorld() {} },
      ipcRenderer: { send: (channel) => messages.push(channel) },
    }),
  });
  return {
    messages,
    keydown(overrides = {}) {
      let prevented = false;
      let stopped = false;
      listeners.get("keydown")?.({
        key: "v", code: "KeyV", ctrlKey: true, isTrusted: true,
        target: { closest: (selector) => selector === ".term-screen" },
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
        ...overrides,
      });
      assert.equal(prevented, stopped);
      return prevented;
    },
  };
}

test("macOS preload routes only real Ctrl paste shortcuts in the terminal", () => {
  const mac = loadPreload("darwin");
  assert.equal(mac.keydown(), true);
  assert.equal(mac.keydown({ key: "V", shiftKey: true }), true);
  assert.equal(mac.keydown({ repeat: true }), true);
  assert.equal(mac.keydown({ ctrlKey: false, metaKey: true }), false);
  assert.equal(mac.keydown({ key: "c" }), false);
  assert.equal(mac.keydown({ altKey: true }), false);
  assert.equal(mac.keydown({ isComposing: true }), false);
  assert.equal(mac.keydown({ isTrusted: false }), false);
  assert.equal(mac.keydown({ target: { closest: () => null } }), false);
  assert.deepEqual(mac.messages, ["build:terminal-paste", "build:terminal-paste"]);
  assert.equal(loadPreload("linux").keydown(), false);
});

test("desktop uses native paste for Dvorak and Cyrillic clipboard chords", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const preload = loadPreload(platform);
    const modifiers = platform === "darwin" ? { ctrlKey: false, metaKey: true } : {};
    assert.equal(preload.keydown({ key: "v", code: "Period", ...modifiers }), true);
    assert.equal(preload.keydown({ key: "м", code: "KeyV", ...modifiers }), true);
    assert.equal(preload.keydown({ key: "k", code: "KeyV", ...modifiers }), false);
    assert.equal(preload.keydown({ key: "é", code: "KeyV", ...modifiers }), false);
    assert.equal(preload.keydown({ key: "v", code: "KeyV", ...modifiers }), false);
    assert.deepEqual(preload.messages, ["build:terminal-paste", "build:terminal-paste"]);
  }
});

test("desktop only requests native paste for the focused hosted main frame", async (t) => {
  const { calls } = await launch(t);
  const [{ webContents: contents }] = calls.windows;
  let pasted = 0;
  contents.paste = () => pasted++;
  contents.isFocused = () => true;
  const send = (senderFrame, channel = "build:terminal-paste") =>
    contents.emit("ipc-message", { senderFrame }, channel);

  send(contents.mainFrame, "some-other-channel");
  send({ url: contents.mainFrame.url });
  assert.equal(pasted, 0);
  send(contents.mainFrame);
  assert.equal(pasted, 1);

  contents.isFocused = () => false;
  send(contents.mainFrame);
  contents.isFocused = () => true;
  contents.mainFrame.url = "https://getbuild.ing/app/";
  send(contents.mainFrame);
  assert.equal(pasted, 1);
});
