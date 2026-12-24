// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { stampProject, stampRow } from "../src/core/feedMerge.js";
import { startFeed, stopFeed } from "../src/core/taskFeed.js";
import { tasksAddress, tasksRecord } from "../src/core/trackerCache.js";
import { createUpdateLedger } from "../src/core/voiceAgent/updateModel.js";
import { spokenUpdateChoices } from "../src/core/voiceAgent/updateRows.js";
import { followWorkUpdates } from "../src/core/voiceAgent/updateSources.js";

vi.mock("../src/core/cacheSync.js", () => ({ syncDevice: async () => true, routeChanged() {} }));

const deviceId = "laptop";
const all = spokenUpdateChoices({});
const task = (number, fields = {}) => ({ id: `task-${number}`, number, title: `Title ${number}`, status: "in_progress",
  state: "open", watched: true, unread_count: 1, ...fields });
const done = (number) => task(number, { status: "done", state: "closed", done_at: `day ${number}` });
const writeTasks = (...tasks) => writeCached(tasksAddress(deviceId, "build"), tasksRecord(tasks, []));
const project = stampProject({ id: "build", name: "Build" }, deviceId);
const writeProjects = () => writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
const writeRow = (agent) => writeCached({ deviceId, entityId: "run-1", kind: "row" }, stampRow({ kind: "branch",
  entity_id: "run-1", project_id: "build", branch: "work", agents: [{ id: "agent-1", ...agent }] }, deviceId));

let ledger;
let recorded;
let stop;
beforeEach(async () => {
  App.devices = [{ id: deviceId, name: "Laptop" }];
  await writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], projects: [project], workspaces: [] });
  await writeProjects();
  await writeTasks(done(1));
  await writeRow({ unread_count: 0 });
  startFeed();
  ledger = createUpdateLedger();
  recorded = vi.spyOn(ledger, "record");
  stop = followWorkUpdates(ledger);
  await vi.waitFor(() => expect(sources()).toEqual(new Set(["tasks:laptop/build", "agents:laptop"])));
});
afterEach(async () => { stop(); stopFeed(); App.devices = []; await wipeCache(); });

const sources = () => new Set(recorded.mock.calls.map(([source]) => source));
const kinds = () => ledger.take(all).map(({ kind, detail }) => `${kind} ${detail}`);

it("hears about tasks and agents from the cache, and not about what was already there", async () => {
  expect(ledger.waiting()).toBe(false);
  await writeTasks(done(1), done(2));
  await vi.waitFor(() => expect(ledger.waiting()).toBe(true));
  expect(kinds()).toEqual(["finished Task 2: Title 2"]);
  await writeRow({ unread_count: 1, unread_reason: "run_failed", last_message_at: "now", name: "Builder" });
  await vi.waitFor(() => expect(ledger.waiting()).toBe(true));
  expect(kinds()).toEqual(["blocker Builder"]);
});

it("treats a cleared cache as a new start and stops with its owner", async () => {
  await wipeCache();
  recorded.mockClear();
  await writeProjects();
  await writeTasks(done(1), done(2), done(3));
  await vi.waitFor(() => expect(sources()).toContain("tasks:laptop/build"));
  expect(ledger.waiting()).toBe(false);
  stop();
  recorded.mockClear();
  await writeTasks(done(4));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(recorded).not.toHaveBeenCalled();
});
