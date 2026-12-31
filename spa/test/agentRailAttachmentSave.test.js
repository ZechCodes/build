// @vitest-environment jsdom
// A chat's file is saved from the conversation it was posted in, whichever one
// the rail has open by the time the file answers.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

vi.mock("../src/core/agentCanvas.js", () => ({
  createPatternRenderer: () => ({ destroy() {}, isWorking: () => false, setDimmed() {}, setInk() {}, setWorking() {} }),
}));

const { resetApplication } = await import("../src/app.js");
const { adoptBridgeSelection, adoptDeviceSession, contextFor } = await import("../src/core/deviceContexts.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { wipeCache } = await import("../src/core/localCache.js");
const { writeRailThread, writeRailWorkItem } = await import("./railCacheFixture.js");

const DEVICE_ID = "device-1";
const FILE = { path: "/store/notes.bin", name: "notes.bin", mime: "application/octet-stream", size: 6 * 1024 * 1024 };
const agent = (id, ordinal) => ({
  id, ordinal, topic: id, conversation_id: `conversation-${id}`, thread_id: `thread-${id}`,
  provider: "claude_adk", state: "live", unread_count: 0, working: false,
});
const locatorOf = (id) => ({
  kind: "thread_attachment", entity_id: "run-1", agent_id: id,
  conversation_id: `conversation-${id}`, thread_id: `thread-${id}`, path: FILE.path,
});

const host = () => document.querySelector("#agent-rail");
const chip = () => host().querySelector(`button[data-attachment-path="${FILE.path}"]`);
const bubble = (id) => host().querySelector(`[data-bubble="agent"][data-agent="${id}"]`);
const openChat = () => host().querySelector(".rail-who")?.title;

/** Open one agent's chat. A press on the one already open would close it. */
async function showChat(id) {
  await vi.waitFor(() => expect(openChat()).toBeTruthy());
  if (openChat() !== id) bubble(id).click();
  await vi.waitFor(() => {
    expect(openChat()).toBe(id);
    expect(chip()).not.toBeNull();
  });
}

let rail;
let opened;
beforeEach(async () => {
  document.body.innerHTML = '<div id="agent-rail"></div>';
  localStorage.clear();
  resetAgentRailMemory();
  await wipeCache();
  opened = [];
  const assets = { open: (locator) => { opened.push({ locator }); return new Promise(() => {}); } };
  globalThis.showSaveFilePicker = vi.fn(() => new Promise((resolve) => { globalThis.choose = resolve; }));
  adoptBridgeSelection(adoptDeviceSession({ deviceId: DEVICE_ID, call: async () => ({}), assets }), { version: "3.24.0" }, null);
  await writeRailWorkItem({
    kind: "branch", project_id: "project-1", branch: "build/saves", run_id: "run-1", worktree_id: "worktree-1",
    agents: [agent("agent-a", 1), agent("agent-b", 2)],
    run: { run_id: "run-1", thread: { items: [], sessions: [] } },
  }, { deviceId: DEVICE_ID });
  for (const id of ["agent-a", "agent-b"]) {
    await writeRailThread("run-1", `conversation-${id}`, { thread_id: `thread-${id}`, sessions: [], items: [
      { type: "message", data: { sequence: 1, role: "agent", body: "Notes", attachments: [FILE] } },
    ] }, { deviceId: DEVICE_ID });
  }
  const { cacheScope, chatRepository } = contextFor(DEVICE_ID);
  rail = mountAgentRail(host(), {
    kind: "branch", deviceId: DEVICE_ID, projectId: "project-1", branch: "build/saves", cacheScope, chatRepository,
  });
  await vi.waitFor(() => expect(bubble("agent-b")).not.toBeNull());
});
afterEach(() => {
  rail.dispose();
  resetApplication();
  delete globalThis.showSaveFilePicker;
  delete globalThis.choose;
});

const output = () => ({ createWritable: async () => new WritableStream() });

it.each(["agent-a", "agent-b"])("names %s's own conversation and thread", async (id) => {
  await showChat(id);
  chip().click();
  globalThis.choose(output());
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  expect(opened[0].locator).toEqual(locatorOf(id));
});

it("does not point a save at the conversation opened while its place was chosen", async () => {
  await showChat("agent-a");
  chip().click();
  await showChat("agent-b");
  globalThis.choose(output());
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  expect(opened[0].locator).toEqual(locatorOf("agent-a"));
});
