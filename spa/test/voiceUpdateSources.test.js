// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { DEVICES_ADDRESS, wipeCache, writeCached } from "../src/core/localCache.js";
import { noteBridgeClock, resetBridgeClocks } from "../src/core/bridgeClock.js";
import { stampProject, stampRow } from "../src/core/feedMerge.js";
import { startFeed, stopFeed } from "../src/core/taskFeed.js";
import { tasksAddress, tasksRecord } from "../src/core/trackerCache.js";
import { createUpdateLedger } from "../src/core/voiceAgent/updateModel.js";
import { spokenUpdateChoices } from "../src/core/voiceAgent/updateRows.js";
import { followWorkUpdates } from "../src/core/voiceAgent/updateSources.js";
import { startResolving, stopResolving, writeAlerts, writeOpenAlerts } from "../src/core/alertCache.js";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";

vi.mock("../src/core/cacheSync.js", () => ({ syncDevice: async () => true, routeChanged() {} }));

const deviceId = "laptop";
const all = spokenUpdateChoices({});
const task = (number, fields = {}) => ({ id: `task-${number}`, number, title: `Title ${number}`, status: "in_progress",
  state: "open", watched: true, unread_count: 1, ...fields });
const done = (number, fields) => task(number, { status: "done", state: "closed", done_at: new Date(startedAt + number).toISOString(), ...fields });
const writeTasks = (...tasks) => writeCached(tasksAddress(deviceId, "build"), tasksRecord(tasks, []));
const project = stampProject({ id: "build", name: "Build" }, deviceId);
const writeProjects = () => writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
const writeRow = (agent, row = {}) => writeCached({ deviceId, entityId: "run-1", kind: "row" }, stampRow({ kind: "branch",
  entity_id: "run-1", project_id: "build", branch: "work", ...row, agents: [{ id: "agent-1", ...agent }] }, deviceId));

const LONG_AGO = "2026-12-20T09:00:00Z";
const HOUR = 3_600_000;
const at = (offset = 0) => new Date(Date.now() + offset).toISOString();
const settled = () => new Promise((resolve) => { setTimeout(resolve, 50); });
let startedAt;
let ledger;
let recorded;
let stop;
beforeEach(async () => {
  startedAt = Date.now();
  App.devices = [{ id: deviceId, name: "Laptop" }];
  await writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], projects: [project], workspaces: [] });
  await writeProjects();
  await writeTasks(done(1));
  await writeRow({ unread_count: 0 });
  startFeed();
  ledger = createUpdateLedger(startedAt);
  recorded = vi.spyOn(ledger, "record");
  stop = followWorkUpdates(ledger);
  await vi.waitFor(() => expect([...sources()]).toEqual(expect.arrayContaining(["tasks:laptop/build", "agents:laptop"])));
});
afterEach(async () => { stop(); stopFeed(); App.devices = []; resetBridgeClocks(); await wipeCache(); });

const sources = () => new Set(recorded.mock.calls.map(([source]) => source));
const kinds = () => ledger.take(all).map(({ kind, detail }) => `${kind} ${detail}`);

it("hears about tasks and agents from the cache, and not about what was already there", async () => {
  expect(ledger.waiting()).toBe(false);
  await writeTasks(done(1), done(2));
  await vi.waitFor(() => expect(ledger.waiting()).toBe(true));
  expect(kinds()).toEqual(["finished Task 2: Title 2"]);
  await writeRow({ unread_count: 1, unread_reason: "run_failed", last_message_at: LONG_AGO, name: "Builder" }, { last_activity: at() });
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
  await settled();
  expect(recorded).not.toHaveBeenCalled();
});

describe("work from before voice started, arriving late", () => {
  const old = (number) => done(number, { done_at: LONG_AGO, updated_at: at() });

  it("stays silent when a stale list catches up, and says what finished since", async () => {
    await writeTasks(done(1), old(2), old(3), old(4), old(5));
    await settled();
    expect(ledger.waiting()).toBe(false);
    await writeTasks(done(1), old(2), old(3), old(4), old(5), done(6));
    await vi.waitFor(() => expect(kinds()).toEqual(["finished Task 6: Title 6"]));
  });

  it("stays silent as the pages of an uncached list arrive", async () => {
    await wipeCache();
    recorded.mockClear();
    await writeProjects();
    const pages = [[old(1), old(2)], [old(3), old(4)], [old(5), done(6)]];
    for (const [index] of pages.entries()) {
      recorded.mockClear();
      await writeTasks(...pages.slice(0, index + 1).flat());
      await vi.waitFor(() => expect(sources()).toContain("tasks:laptop/build"));
      expect(ledger.waiting()).toBe(index === 2);
    }
    expect(kinds()).toEqual(["finished Task 6: Title 6"]);
  });

  it("stays silent about an agent that ended or failed long ago", async () => {
    await writeRow({ unread_count: 1, unread_reason: "done", ended_at: LONG_AGO, last_message_at: LONG_AGO });
    await settled();
    await writeRow({ unread_count: 1, unread_reason: "run_failed", last_message_at: LONG_AGO }, { last_activity: LONG_AGO });
    await settled();
    expect(ledger.waiting()).toBe(false);
    await writeRow({ unread_count: 1, unread_reason: "done", ended_at: at(), last_message_at: at(), name: "Builder" });
    await vi.waitFor(() => expect(ledger.waiting()).toBe(true));
    expect(kinds()).toEqual(["finished Builder"]);
  });

  it.each([["behind", -2 * HOUR], ["ahead", 2 * HOUR]])(
    "judges a second device on its own clock, %s this one", async (_name, offset) => {
      const tower = stampProject({ id: "tower", name: "Tower" }, "tower");
      const writeTower = (...tasks) => writeCached(tasksAddress("tower", "tower"), tasksRecord(tasks, []));
      App.devices = [...App.devices, { id: "tower", name: "Tower" }];
      await writeCached(DEVICES_ADDRESS, App.devices);
      await writeCached({ deviceId: "tower", entityId: "", kind: "projects" }, [tower]);
      await writeTower(old(1));
      await vi.waitFor(() => expect(sources()).toContain("tasks:tower/tower"));
      noteBridgeClock("tower", Date.now() + offset);
      const beforeVoice = done(2, { done_at: at(offset - 60_000) });
      await writeTower(old(1), beforeVoice);
      await settled();
      expect(ledger.waiting()).toBe(false);
      await writeTower(old(1), beforeVoice, done(3, { done_at: at(offset + 1000) }));
      await vi.waitFor(() => expect(kinds()).toEqual(["finished Task 3: Title 3"]));
    });
});

describe("asks, on a device that keeps alerts", () => {
  const ask = (fields = {}) => alertOf({ created_at: at(1000), ...fields });
  const heard = async () => { await settled(); return kinds(); };
  beforeEach(async () => {
    await cacheAlertSupport(deviceId);
    await vi.waitFor(() => expect(sources()).toContain("asks:laptop"));
  });

  it("hears each one the user holds, once", async () => {
    await writeAlerts(deviceId, [ask({ title: "Builder" })]);
    expect(await heard()).toEqual(["decision Builder"]);
    await writeAlerts(deviceId, [ask({ title: "Second" })]);
    expect(await heard()).toEqual(["decision Second"]);
  });

  it("drops a pending announcement for one snoozed ask without silencing the next", async () => {
    const waiting = ask();
    await writeAlerts(deviceId, [waiting]);
    await vi.waitFor(() => expect(ledger.waiting()).toBe(true));
    await writeAlerts(deviceId, [{ ...waiting, revision: waiting.revision + 1, snooze: { until: null } }, ask({ title: "Second" })]);
    expect(await heard()).toEqual(["decision Second"]);
  });

  it("leaves out updates, what an owner holds and what a snooze holds back", async () => {
    await writeRow({ unread_count: 0, snooze: { until: at(HOUR) } });
    await settled();
    await writeAlerts(deviceId, [ask({ kind: "update", source: { kind: "agent", agent_id: "agent-3" } }),
      ask({ holder: { kind: "agent", agent_id: "agent-2" }, source: { kind: "agent", agent_id: "agent-3" } }), ask()]);
    expect(await heard()).toEqual([]);
  });

  it("leaves out one from a muted agent, as the bubbles do", async () => {
    const fromBuilder = { source: { kind: "agent", agent_id: "agent-1" }, place: { agent_id: "agent-1", project_id: "build", task_ids: [] } };
    await writeRow({ unread_count: 0, level: "muted" });
    await settled();
    await writeAlerts(deviceId, [ask(fromBuilder)]);
    expect(await heard()).toEqual([]);
    await writeRow({ unread_count: 0, level: "alerts" });
    await writeAlerts(deviceId, [ask({ ...fromBuilder, title: "Builder" })]);
    expect(await heard()).toContain("decision Builder");
  });

  it("tells of one that agents passed up from a muted agent, as the bubbles do", async () => {
    await writeRow({ unread_count: 0, level: "muted" });
    await settled();
    await writeAlerts(deviceId, [ask({ title: "Builder", source: { kind: "agent", agent_id: "agent-1" },
      place: { agent_id: "agent-1", project_id: "build", task_ids: [] },
      surfaced: [{ agent_id: "agent-2", name: "Lead", at: new Date().toISOString() }] })]);
    expect(await heard()).toContain("decision Builder");
  });

  it.each([["after voice started, when they do", 1000, ["decision Builder"]], ["before that, not at all", LONG_AGO, []]])(
    "tells of an old one passed up %s", async (_when, passedUp, told) => {
      await writeRow({ unread_count: 0, level: "muted" });
      await settled();
      const held = ask({ title: "Builder", source: { kind: "agent", agent_id: "agent-1" }, created_at: LONG_AGO, revision: 100,
        place: { agent_id: "agent-1", project_id: "build", task_ids: [] }, holder: { kind: "agent", agent_id: "agent-2" } });
      await writeAlerts(deviceId, [held]);
      expect(await heard()).toEqual([]);
      await writeAlerts(deviceId, [{ ...held, holder: { kind: "user" }, revision: 101,
        surfaced: [{ agent_id: "agent-2", name: "Lead", at: passedUp === LONG_AGO ? LONG_AGO : at(passedUp) }] }]);
      expect(await heard()).toEqual(told);
    });

  it("stays silent about old ones when their list arrives late", async () => {
    await writeOpenAlerts(deviceId, { revision: 9000, alerts: [ask({ created_at: LONG_AGO }), ask({ created_at: LONG_AGO, title: "Two" })] });
    expect(await heard()).toEqual([]);
  });

  it("drops one being answered, and does not say it again if the answer fails", async () => {
    const waiting = ask();
    await writeAlerts(deviceId, [waiting]);
    await settled();
    expect(ledger.waiting()).toBe(true);
    await startResolving(deviceId, waiting.id, { verb: "answer", operationId: "op-1", answer: { text: "Yes" } });
    expect(await heard()).toEqual([]);
    await stopResolving(deviceId, waiting.id, "op-1");
    expect(await heard()).toEqual([]);
  });

  it("does not also take a task's ask from its row", async () => {
    await writeTasks(done(1), task(2, { has_pending_asks: true, updated_at: at(1000) }));
    expect(await heard()).toEqual([]);
  });

  it("holds none once voice stops following the device", async () => {
    await writeAlerts(deviceId, [ask()]);
    await settled();
    expect(ledger.waiting()).toBe(true);
    stop();
    expect(ledger.waiting()).toBe(false);
  });

  it("starts over silently after the cache is cleared", async () => {
    await wipeCache();
    await settled();
    await writeProjects();
    await cacheAlertSupport(deviceId);
    await writeAlerts(deviceId, [ask({ created_at: LONG_AGO })]);
    expect(await heard()).toEqual([]);
  });
});

it("hears an older bridge's request from its task, as before", async () => {
  await writeTasks(done(1), task(2, { has_pending_asks: true, updated_at: at(1000) }));
  await settled();
  expect(kinds()).toEqual(["decision Task 2: Title 2"]);
});
