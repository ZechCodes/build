// @vitest-environment jsdom
// #345: what an Inbox row's menu does, from the press to the cached row every
// surface paints. Real cache, feed, device registry and rail; the session's
// `call` is the only stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { chatRowKey } from "../src/core/inboxConversations.js";
import { taskInboxKey } from "./inboxTaskFixture.js";
import { task as wireTask } from "./trackerWireFixture.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const HOUR = 3_600_000;
const DEVICE = "menu-device";
const PROJECT = "proj-1";
const PROJECT_KEY = `${DEVICE}/${PROJECT}`;
const WORKSPACE = "ws-1";
const RUN = "run-1";
const AGENT = "agent-1";
const WAIT = { timeout: 5000, interval: 20 };
const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const at = (ms) => new Date(NOW + ms).toISOString();
const until = (ms) => ({ until: ms === null ? null : at(ms) });
const TASK = wireTask({ id: "task-7", number: 7, title: "Menu task", project_id: PROJECT, watched: true,
  status: "in_progress", unread_count: 2, created_at: at(-9 * HOUR), updated_at: at(-HOUR) });
const agentFact = (over = {}) => ({ id: AGENT, name: "Menu agent", watched: true, working: false, unread_count: 3,
  last_message_at: at(-HOUR), ...over });
const TASK_KEY = taskInboxKey(PROJECT_KEY, TASK.id);
const AGENT_KEY = chatRowKey(PROJECT_KEY, AGENT);
const GREETING = { api_version: "3.62.0", push_events: true,
  capabilities: ["tasks.watching", "workspace.set_locked", "inbox.snooze", "inbox.completeChat"],
  tasks: { watching: true }, workspaces: { setLocked: true } };
const OLDER = { ...GREETING, api_version: "3.61.0", capabilities: ["tasks.watching"], workspaces: {} };

let modules, answers, greeting;
const call = vi.fn((method, params) => {
  if (method === "session.hello") return Promise.resolve(greeting);
  return answers[method] ? answers[method](params) : new Promise(() => {});
});
/** Polling moves the faked clock on a little, so an end is near its preset. */
function expectUntil(actual, ms) {
  if (ms === null) expect(actual).toBe(null);
  else expect(Math.abs(Date.parse(actual) - NOW - ms)).toBeLessThan(WAIT.timeout);
}
const sent = (method) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

const rowFor = (key) => document.querySelector(`#inbox-list .conversation-row[data-key=${JSON.stringify(key)}]`);
const groupOf = (key) => rowFor(key)?.closest("[data-inbox-group]")?.dataset.inboxGroup;
let unreadTotal; // what the Inbox badge is told
const notices = () => document.body.textContent;
const option = (action) => document.querySelector(`.inbox-row-menu [data-action="${action}"]`);
const shownActions = () => [...document.querySelectorAll(".inbox-row-menu [data-action]")].map((el) => el.dataset.action);
const openMenu = (key) => rowFor(key).querySelector("[data-row-menu]").click();
const closeMenu = (key) => openMenu(key);

/** Opens the row's menu once it offers `action`, and takes it. */
async function choose(key, action) {
  await vi.waitFor(() => {
    if (!option(action)) openMenu(key);
    expect(option(action)).toBeTruthy();
  }, WAIT);
  option(action).click();
}

/** Takes `action` if the row's menu offers it at this moment. */
function pressIfOffered(key, action) {
  if (!option(action)) openMenu(key);
  option(action)?.click();
}

const agentRow = (agent) => ({ kind: "branch", project_id: PROJECT, projectKey: PROJECT_KEY, run_id: RUN, entity_id: RUN, agents: [agent] });
const rowAddress = { deviceId: DEVICE, entityId: RUN, kind: "row" };
const landAgent = (agent) => modules.cache.writeCached(rowAddress, agentRow(agent));
const cachedAgent = async () => (await modules.cache.readCached(rowAddress)).value.agents[0];
const cachedTask = async () => (await modules.tracker.readTasksRecord(DEVICE, PROJECT)).tasks.find(({ id }) => id === TASK.id);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  answers = {};
  unreadTotal = null;
  call.mockClear();
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }],
    selectedDeviceId: DEVICE, deviceFilter: null });
  modules = {
    cache: await import("../src/core/localCache.js"),
    tracker: await import("../src/core/trackerCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    contexts: await import("../src/core/deviceContexts.js"),
    connection: await import("../src/connection.js"),
  };
  const { subscribeInboxAttentionCount } = await import("../src/core/inboxAttention.js");
  subscribeInboxAttentionCount((count) => { unreadTotal = count; });
});

afterEach(() => {
  modules.inboxView.unmountInboxList();
  modules.taskFeed.stopFeed();
  modules.contexts.resetDeviceContexts();
  vi.useRealTimers();
});

/** A greeted device whose Inbox lists one task and one workspace's agent. */
async function boot({ task = TASK, agent = agentFact(), hello = GREETING, workspace = {} } = {}) {
  greeting = hello;
  const address = (kind) => ({ deviceId: DEVICE, entityId: "", kind });
  const project = { id: PROJECT, project_id: PROJECT, name: "Build", deviceId: DEVICE, projectKey: PROJECT_KEY, path: "/source" };
  const workspaces = [{ id: WORKSPACE, workspace_id: WORKSPACE, name: "Menu workspace", project_id: PROJECT, projectKey: PROJECT_KEY,
    deviceId: DEVICE, entity_id: RUN, run_id: RUN, path: "/source/ws-1", managed: true, locked: false, ...workspace }];
  await modules.cache.writeCached(address("projects"), [project]);
  await modules.cache.writeCached(address("workspaces"), workspaces);
  await modules.cache.writeCached(address("feed"), { items: [], runs: [], projects: [project], workspaces });
  await landAgent(agent);
  await modules.tracker.writeTasksRecord(DEVICE, PROJECT, modules.tracker.tasksRecord([task], []));
  const context = modules.contexts.adoptDeviceSession({
    deviceId: DEVICE, call, close: () => {}, peer: () => {}, onCarrier: () => {},
    installAdapter: (selection) => selection.create(call),
  });
  await modules.connection.greetLiveBridge(context);
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList(() => {});
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(document.querySelectorAll("#inbox-list [data-inbox-group]").length).toBeGreaterThan(0), WAIT);
  for (const heading of document.querySelectorAll('#inbox-list .conversation-heading[aria-expanded="false"]')) heading.click();
  await vi.waitFor(() => expect(rowFor(TASK_KEY) && rowFor(AGENT_KEY)).toBeTruthy(), WAIT);
}

describe("a task's menu", () => {
  it.each([["hour", HOUR], ["six-hours", 6 * HOUR], ["twelve-hours", 12 * HOUR], ["indefinite", null]])(
    "snoozes for %s, moves the row to Snoozed and leaves the total", async (preset, ms) => {
      answers["tasks.snooze"] = async ({ until: end }) => ({ task: { ...TASK, snooze: { until: end } } });
      await boot();
      await vi.waitFor(() => expect(unreadTotal).toBe(5), WAIT);
      await choose(TASK_KEY, `snooze:${preset}`);
      await vi.waitFor(() => expect(groupOf(TASK_KEY)).toBe("snoozed"), WAIT);
      const [params, ...more] = sent("tasks.snooze");
      expect([params.task_id, more]).toEqual([TASK.id, []]);
      expectUntil(params.until, ms);
      expect(await cachedTask()).toMatchObject({ watched: true, unread_count: 2, snooze: { until: params.until } });
      expect(rowFor(TASK_KEY).querySelector(".conversation-count")).toBe(null);
      await vi.waitFor(() => expect(unreadTotal).toBe(3), WAIT);
    });

  it("lifts a snooze and brings the row and its unread back", async () => {
    const lifted = { ...TASK };
    answers["tasks.unsnooze"] = async () => ({ task: lifted });
    await boot({ task: { ...TASK, snooze: until(HOUR) } });
    expect(groupOf(TASK_KEY)).toBe("snoozed");
    await choose(TASK_KEY, "unsnooze");
    await vi.waitFor(() => expect(groupOf(TASK_KEY)).toBe("unread"), WAIT);
    expect(sent("tasks.unsnooze")).toEqual([{ task_id: TASK.id }]);
    expect((await cachedTask()).snooze).toBeUndefined();
  });

  it("changes nothing when the device refuses", async () => {
    answers["tasks.snooze"] = async () => { throw Object.assign(new Error("disk is full"), { code: "internal" }); };
    await boot();
    await choose(TASK_KEY, "snooze:hour");
    await vi.waitFor(() => expect(notices()).toContain("Could not snooze this"), WAIT);
    expect(groupOf(TASK_KEY)).toBe("unread");
    expect((await cachedTask()).snooze).toBeUndefined();
  });

  it.each([["done", "done"], ["close", "closed"]])("sends %s as the Tasks page does", async (action, status) => {
    answers["tasks.update"] = async () => ({ task: { ...TASK, status, state: status === "closed" ? "closed" : "open" } });
    answers["tasks.close"] = answers["tasks.update"];
    await boot();
    await choose(TASK_KEY, action);
    await vi.waitFor(() => expect(sent("tasks.update").length + sent("tasks.close").length).toBe(1), WAIT);
    await vi.waitFor(async () => expect(await cachedTask()).toMatchObject({ status }), WAIT);
  });

  it("keeps a snoozed task listed after its watch is turned off, and can turn it on again", async () => {
    const asleep = { ...TASK, snooze: until(HOUR) };
    answers["tasks.unwatch"] = async () => ({ task: { ...asleep, watched: false } });
    answers["tasks.watch"] = async () => ({ task: { ...asleep, watched: true } });
    await boot({ task: asleep });
    await choose(TASK_KEY, "unwatch");
    await vi.waitFor(async () => expect((await cachedTask()).watched).toBe(false), WAIT);
    expect(groupOf(TASK_KEY)).toBe("snoozed");
    // The list says the change before the answer lands, and a press is dropped until then.
    await vi.waitFor(() => {
      if (!sent("tasks.watch").length) pressIfOffered(TASK_KEY, "watch");
      expect(sent("tasks.watch").length).toBe(1);
    }, WAIT);
    await vi.waitFor(async () => expect((await cachedTask()).watched).toBe(true), WAIT);
    expect(sent("tasks.watch")).toEqual([{ task_id: TASK.id }]);
  });
});

describe("an agent's menu", () => {
  const address = { entity_id: RUN, agent_id: AGENT };

  it("snoozes and unsnoozes exactly this conversation", async () => {
    answers["conversation.snooze"] = async ({ agent_id, until: end }) => ({ agent_id, snooze: { until: end } });
    answers["conversation.unsnooze"] = async ({ agent_id }) => ({ agent_id });
    await boot();
    await choose(AGENT_KEY, "snooze:six-hours");
    await vi.waitFor(() => expect(groupOf(AGENT_KEY)).toBe("snoozed"), WAIT);
    const [{ until: end, ...target }] = sent("conversation.snooze");
    expect(target).toEqual(address);
    expectUntil(end, 6 * HOUR);
    expect(await cachedAgent()).toMatchObject({ watched: true, unread_count: 3, snooze: { until: end } });
    await choose(AGENT_KEY, "unsnooze");
    await vi.waitFor(() => expect(groupOf(AGENT_KEY)).toBe("unread"), WAIT);
    expect(await cachedAgent()).not.toHaveProperty("snooze");
  });

  it("marks the chat done without removing the agent", async () => {
    answers["conversation.complete"] = async ({ agent_id }) => ({ agent_id, ended_at: at(0) });
    await boot();
    await choose(AGENT_KEY, "done");
    await vi.waitFor(() => expect(groupOf(AGENT_KEY)).toBe("done"), WAIT);
    expect(sent("conversation.complete")).toEqual([address]);
    expect(sent("agent.remove")).toEqual([]);
    expect(await cachedAgent()).toMatchObject({ watched: true, unread_count: 3 });
  });

  it("does not offer Done to press while the agent works", async () => {
    await boot({ agent: agentFact({ working: true }) });
    await vi.waitFor(() => { if (!option("done")) openMenu(AGENT_KEY); expect(option("done")).toBeTruthy(); }, WAIT);
    expect(option("done").getAttribute("aria-disabled")).toBe("true");
    option("done").click();
    expect(sent("conversation.complete")).toEqual([]);
  });

  it("refuses an answer about another agent", async () => {
    answers["conversation.snooze"] = async ({ until: end }) => ({ agent_id: "agent-2", snooze: { until: end } });
    await boot();
    await choose(AGENT_KEY, "snooze:hour");
    await vi.waitFor(() => expect(notices()).toContain("Could not snooze this"), WAIT);
    expect(await cachedAgent()).not.toHaveProperty("snooze");
  });

  it("locks the row's own workspace, and repaints only from the cache", async () => {
    answers["workspace.set_locked"] = async (params) => params;
    await boot();
    await choose(AGENT_KEY, "lock");
    await vi.waitFor(() => expect(sent("workspace.set_locked")).toEqual([{ workspace_id: WORKSPACE, locked: true }]), WAIT);
    expect(option("unlock")).toBe(null);
  });

  it("offers Unlock where the cached workspace is locked", async () => {
    answers["workspace.set_locked"] = async (params) => params;
    await boot({ workspace: { locked: true } });
    await choose(AGENT_KEY, "unlock");
    await vi.waitFor(() => expect(sent("workspace.set_locked")).toEqual([{ workspace_id: WORKSPACE, locked: false }]), WAIT);
  });
});

it("an older bridge is offered only what it serves", async () => {
  await boot({ hello: OLDER });
  openMenu(TASK_KEY);
  expect(shownActions()).toEqual(["done", "close", "unwatch"]);
  closeMenu(TASK_KEY);
  openMenu(AGENT_KEY);
  expect(shownActions()).toEqual(["unwatch"]);
});

it("a snooze ends on its own: rows, badges and totals come back with nothing sent or written", async () => {
  const snooze = until(60_000);
  await boot({ task: { ...TASK, snooze }, agent: agentFact({ snooze }) });
  expect([groupOf(TASK_KEY), groupOf(AGENT_KEY)]).toEqual(["snoozed", "snoozed"]);
  await vi.waitFor(() => expect(unreadTotal).toBe(0), WAIT);
  const calls = call.mock.calls.length;
  vi.setSystemTime(NOW + 60_000);
  window.dispatchEvent(new Event("pageshow"));
  await vi.waitFor(() => expect([groupOf(TASK_KEY), groupOf(AGENT_KEY)]).toEqual(["unread", "unread"]), WAIT);
  await vi.waitFor(() => expect(unreadTotal).toBe(5), WAIT);
  expect(call.mock.calls.length).toBe(calls);
});

it("news for snoozed items arrives quietly and stays unread", async () => {
  await boot({ task: { ...TASK, snooze: until(null) }, agent: agentFact({ snooze: until(null) }) });
  await landAgent(agentFact({ snooze: until(null), unread_count: 8 }));
  await vi.waitFor(async () => expect((await cachedAgent()).unread_count).toBe(8), WAIT);
  expect(groupOf(AGENT_KEY)).toBe("snoozed");
  expect(rowFor(AGENT_KEY).querySelector(".conversation-count")).toBe(null);
  expect(unreadTotal).toBe(0);
});

describe("levels", () => {
  const LEVELLED = { ...GREETING, api_version: "3.64.0", capabilities: [...GREETING.capabilities, "alerts.v1"], events: ["alerts.changed"] };
  const pick = (key, level) => choose(key, `level:${level}`);
  const shown = (key) => {
    if (!option("level:messages")) openMenu(key);
    return document.querySelector('.inbox-row-menu [data-action^="level:"][aria-checked="true"]')?.dataset.action;
  };
  const start = (over = {}) => {
    answers["alerts.list"] = async () => ({ alerts: [], revision: 1 });
    return boot({ hello: LEVELLED, task: { ...TASK, level: "messages" }, agent: agentFact({ level: "messages" }), ...over });
  };

  it("replaces Watch on tasks and chats", async () => {
    await start();
    for (const key of [TASK_KEY, AGENT_KEY]) {
      await vi.waitFor(() => expect(shown(key)).toBe("level:messages"), WAIT);
      expect(shownActions()).not.toContain("unwatch");
      closeMenu(key);
    }
  });

  it("caches a chat's new level, which stops its number", async () => {
    await start();
    answers["conversation.set_level"] = async ({ level }) => ({ agent_id: AGENT, level });
    await pick(AGENT_KEY, "alerts");
    await vi.waitFor(async () => expect(await cachedAgent()).toMatchObject({ level: "alerts", watched: true }), WAIT);
    expect(sent("conversation.set_level")).toEqual([{ entity_id: RUN, agent_id: AGENT, level: "alerts" }]);
    await vi.waitFor(() => expect(unreadTotal).toBe(2), WAIT);
  });

  it("caches a task's new level, and its row leaves the Inbox", async () => {
    await start();
    answers["tasks.set_level"] = async ({ level }) => ({ task: { ...TASK, level, watched: false } });
    await pick(TASK_KEY, "muted");
    await vi.waitFor(async () => expect(await cachedTask()).toMatchObject({ level: "muted", watched: false }), WAIT);
    expect(sent("tasks.set_level")).toEqual([{ task_id: TASK.id, level: "muted" }]);
    await vi.waitFor(() => expect(rowFor(TASK_KEY)).toBeFalsy(), WAIT);
  });

  it("puts the level back when the device refuses", async () => {
    await start();
    answers["conversation.set_level"] = async () => { throw new Error("disk is full"); };
    await pick(AGENT_KEY, "muted");
    await vi.waitFor(() => expect(notices()).toContain("disk is full"), WAIT);
    expect(await cachedAgent()).toMatchObject({ level: "messages", watched: true });
    expect(shown(AGENT_KEY)).toBe("level:messages");
  });

  it("sends Muted again for a chat already muted", async () => {
    await start({ agent: agentFact({ level: "muted", watched: false, snooze: until(HOUR) }) });
    answers["conversation.set_level"] = async ({ level }) => ({ agent_id: AGENT, level });
    await vi.waitFor(() => expect(shown(AGENT_KEY)).toBe("level:muted"), WAIT);
    await pick(AGENT_KEY, "muted");
    await vi.waitFor(() => expect(sent("conversation.set_level")).toHaveLength(1), WAIT);
  });
});
