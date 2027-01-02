// @vitest-environment jsdom
// #345: what an Inbox row's buttons do, from the press to the cached row every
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
const LISTS = { snooze: "snooze", level: "notifications" }; // whose list holds "snooze:hour", "level:muted"
const button = (key, action) => rowFor(key)?.querySelector(`[data-row-action="${action}"]`);
const choice = (action) => document.querySelector(`.inbox-row-menu [data-action="${action}"]`);
const shownActions = (key) => [...rowFor(key).querySelectorAll("[data-row-action]")].map((el) => el.dataset.rowAction);

/** Presses the row's button for `action` once it is offered: the choice in
 *  its list where it has one, and Yes to the question where it asks one. */
async function choose(key, action) {
  const [name, picked] = action.split(":");
  const opener = picked ? LISTS[name] : action;
  await vi.waitFor(() => expect(button(key, opener)).toBeTruthy(), WAIT);
  if (picked && !choice(action)) button(key, opener).click();
  if (picked) return choice(action).click();
  button(key, action).click();
  button(key, "confirm")?.click();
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
  const { subscribeUnreadConversations } = await import("../src/core/inboxAttention.js");
  subscribeUnreadConversations((count) => { unreadTotal = count; });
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

describe("a task's buttons", () => {
  it.each([["hour", HOUR], ["six-hours", 6 * HOUR], ["twelve-hours", 12 * HOUR], ["indefinite", null]])(
    "snoozes for %s, moves the row to Snoozed and leaves the total", async (preset, ms) => {
      answers["tasks.snooze"] = async ({ until: end }) => ({ task: { ...TASK, snooze: { until: end } } });
      await boot();
      await vi.waitFor(() => expect(unreadTotal).toBe(2), WAIT);
      await choose(TASK_KEY, `snooze:${preset}`);
      await vi.waitFor(() => expect(groupOf(TASK_KEY)).toBe("snoozed"), WAIT);
      const [params, ...more] = sent("tasks.snooze");
      expect([params.task_id, more]).toEqual([TASK.id, []]);
      expectUntil(params.until, ms);
      expect(await cachedTask()).toMatchObject({ watched: true, unread_count: 2, snooze: { until: params.until } });
      expect(rowFor(TASK_KEY).querySelector(".conversation-count")).toBe(null);
      await vi.waitFor(() => expect(unreadTotal).toBe(1), WAIT);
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

  it.each([["task", TASK_KEY], ["agent", AGENT_KEY]])("sends nothing for Done on a %s until it is confirmed", async (_kind, key) => {
    await boot();
    await vi.waitFor(() => expect(button(key, "done")).toBeTruthy(), WAIT);
    button(key, "done").click();
    expect(shownActions(key)).toEqual(["confirm", "cancel"]);
    button(key, "cancel").click();
    expect(shownActions(key)).toContain("done");
    expect([...sent("tasks.update"), ...sent("conversation.complete")]).toEqual([]);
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
      if (!sent("tasks.watch").length) button(TASK_KEY, "watch")?.click();
      expect(sent("tasks.watch").length).toBe(1);
    }, WAIT);
    await vi.waitFor(async () => expect((await cachedTask()).watched).toBe(true), WAIT);
    expect(sent("tasks.watch")).toEqual([{ task_id: TASK.id }]);
  });
});

describe("an agent's buttons", () => {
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
    await vi.waitFor(() => expect(button(AGENT_KEY, "done")).toBeTruthy(), WAIT);
    expect(button(AGENT_KEY, "done").getAttribute("aria-disabled")).toBe("true");
    button(AGENT_KEY, "done").click();
    expect(rowFor(AGENT_KEY).querySelector(".row-actions-reason").textContent).toBe("Available when the agent stops working");
    expect(button(AGENT_KEY, "confirm")).toBeNull();
    expect(sent("conversation.complete")).toEqual([]);
  });

  it("refuses an answer about another agent", async () => {
    answers["conversation.snooze"] = async ({ until: end }) => ({ agent_id: "agent-2", snooze: { until: end } });
    await boot();
    await choose(AGENT_KEY, "snooze:hour");
    await vi.waitFor(() => expect(notices()).toContain("Could not snooze this"), WAIT);
    expect(await cachedAgent()).not.toHaveProperty("snooze");
  });
});

it("an older bridge is offered only what it serves", async () => {
  await boot({ hello: OLDER });
  expect(shownActions(TASK_KEY)).toEqual(["unwatch", "done", "close"]);
  expect(shownActions(AGENT_KEY)).toEqual(["unwatch"]);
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
  await vi.waitFor(() => expect(unreadTotal).toBe(2), WAIT);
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
    if (!choice("level:messages")) button(key, "notifications")?.click();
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
      expect(shownActions(key)).not.toContain("unwatch");
      button(key, "notifications").click();
    }
  });

  it("caches a chat's new level, which stops its number", async () => {
    await start();
    answers["conversation.set_level"] = async ({ level }) => ({ agent_id: AGENT, level });
    await pick(AGENT_KEY, "alerts");
    await vi.waitFor(async () => expect(await cachedAgent()).toMatchObject({ level: "alerts", watched: true }), WAIT);
    expect(sent("conversation.set_level")).toEqual([{ entity_id: RUN, agent_id: AGENT, level: "alerts" }]);
    await vi.waitFor(() => expect(unreadTotal).toBe(1), WAIT);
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

describe("Edit agent from the Inbox", () => {
  const hello = { ...GREETING, api_version: "3.94.0", capabilities: [...GREETING.capabilities, "inbox.pin", "agent.rename"] };
  const input = () => document.querySelector("#edit-agent-name");
  const save = (value) => {
    const field = input();
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.form.requestSubmit();
  };

  it("keeps Pin but hides Rename on 3.93 even if both methods were advertised", async () => {
    await boot({ hello: { ...hello, api_version: "3.93.0" } });
    await vi.waitFor(() => expect(button(AGENT_KEY, "pin")).toBeTruthy(), WAIT);
    expect(button(AGENT_KEY, "rename")).toBeNull();
  });

  async function chooseProjectIcon() {
    const { refreshIcons } = await import("../src/core/identityIcons.js");
    const caps = [...hello.capabilities, "icons.v1", "icon.list", "icon.read", "icon.set"];
    await boot({ hello: { ...hello, api_version: "3.95.0", capabilities: caps, events: ["icons.changed"] } });
    const icon = { kind: "project", agent_id: AGENT, project_id: PROJECT, revision: "r1" };
    answers["icon.list"] = async () => ({ icons: [icon] });
    answers["icon.set"] = async () => ({ icon });
    await refreshIcons(DEVICE, async () => ({ icons: [] }));
    await vi.waitFor(() => expect(button(AGENT_KEY, "rename")?.getAttribute("aria-label")).toBe("Edit agent Menu agent"), WAIT);
    await choose(AGENT_KEY, "rename");
    await vi.waitFor(() => expect(document.querySelector("[data-icon-menu] button")).toBeTruthy());
    document.querySelector("[data-icon-menu] button").click();
    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    items.find(node => node.textContent.includes("Project icon")).click();
    expect(sent("icon.set")).toEqual([]);
  }

  it("saves an icon without making the automatic name permanent", async () => {
    await chooseProjectIcon();
    input().form.requestSubmit();
    await vi.waitFor(() => expect(input()).toBeNull(), WAIT);
    expect(sent("agent.rename")).toEqual([]);
    expect(sent("icon.set")).toEqual([{ project_id: PROJECT, agent_id: AGENT, kind: "project" }]);
  });

  it("keeps a refused icon draft and retries without resending a successful rename", async () => {
    await chooseProjectIcon();
    answers["agent.rename"] = async ({ agent_id, name }) => ({ agent_id, name });
    const accepted = answers["icon.set"];
    answers["icon.set"] = async () => { throw new Error("Try again"); };
    save("New name");
    await vi.waitFor(() => expect(input()?.form.textContent).toContain("Try again"), WAIT);
    answers["icon.set"] = accepted;
    input().form.requestSubmit();
    await vi.waitFor(() => expect(input()).toBeNull(), WAIT);
    expect(sent("agent.rename")).toHaveLength(1);
    expect(sent("icon.set")).toHaveLength(2);
  });

  it("renames a working agent on its own device without opening or moving the chat", async () => {
    const agent = agentFact({ working: true, thread_id: "generation-1", inbox_pinned_at: at(-2 * HOUR) });
    answers["agent.rename"] = async ({ agent_id, name }) => ({ agent_id, name });
    await boot({ agent, hello });
    expect(button(TASK_KEY, "rename")).toBeNull();
    const group = groupOf(AGENT_KEY);
    expect(group).toBe("pinned");
    await choose(AGENT_KEY, "rename");
    expect(input().value).toBe("Menu agent");
    expect(document.querySelector("[data-icon-menu]")).toBeNull();
    save("  Design   review ");
    await vi.waitFor(() => expect(rowFor(AGENT_KEY).textContent).toContain("Design review"), WAIT);
    expect(sent("agent.rename")).toEqual([{ entity_id: RUN, agent_id: AGENT, name: "Design review" }]);
    expect(await cachedAgent()).toEqual({ ...agent, name: "Design review" });
    expect(groupOf(AGENT_KEY)).toBe(group);
    await vi.waitFor(() => expect(input()).toBeNull(), WAIT);
  });

  it("renames a suspended workspace’s agent without resuming the checkout or sending a turn", async () => {
    const agent = agentFact();
    answers["agent.rename"] = async ({ agent_id, name }) => ({ agent_id, name });
    await boot({ agent, hello, workspace: { status: "suspended" } });
    await choose(AGENT_KEY, "rename");
    save("Parked work");
    await vi.waitFor(() => expect(rowFor(AGENT_KEY).textContent).toContain("Parked work"), WAIT);
    expect(await cachedAgent()).toEqual({ ...agent, name: "Parked work" });
    expect(sent("workspace.resume")).toEqual([]);
    expect(sent("thread.post")).toEqual([]);
    expect(sent("agent.start")).toEqual([]);
  });

  it("saves once and leaves a newer roster push in place", async () => {
    let resolveSave;
    answers["agent.rename"] = () => new Promise((resolve) => { resolveSave = resolve; });
    await boot({ hello });
    await choose(AGENT_KEY, "rename");
    save("My choice");
    input().form.requestSubmit();
    await vi.waitFor(() => expect(resolveSave).toBeTypeOf("function"), WAIT);
    const latest = agentFact({ name: "Latest choice", unread_count: 4 });
    await landAgent(latest);
    resolveSave({ agent_id: AGENT, name: "My choice" });
    await vi.waitFor(() => expect(input()).toBeNull(), WAIT);
    expect(sent("agent.rename")).toHaveLength(1);
    expect(await cachedAgent()).toEqual(latest);
  });

  it("keeps a refused name beside the problem and permits clearing an ended agent", async () => {
    answers["agent.rename"] = async ({ agent_id, name }) => {
      if (name) throw new Error("Another agent already has this name.");
      return { agent_id, name: null };
    };
    await boot({ agent: agentFact({ ordinal: 4, state: "ended", ended_at: at(-HOUR) }), hello });
    await choose(AGENT_KEY, "rename");
    save("Q");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(sent("agent.rename")).toEqual([]);
    save("  Same  name ");
    await vi.waitFor(() => expect(input().form.textContent).toContain("Another agent already"), WAIT);
    expect(input().value).toBe("  Same  name ");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect((await cachedAgent()).name).toBe("Menu agent");
    save("   ");
    await vi.waitFor(() => expect(rowFor(AGENT_KEY).textContent).toContain("Agent 4"), WAIT);
    expect(sent("agent.rename").at(-1).name).toBe("");
  });

  it("hides Rename on legacy devices and refuses a held editor across downgrade", async () => {
    await boot({ hello });
    await choose(AGENT_KEY, "rename");
    greeting = OLDER;
    await modules.connection.greetLiveBridge(modules.contexts.contextFor(DEVICE));
    await vi.waitFor(() => expect(button(AGENT_KEY, "rename")).toBeNull(), WAIT);
    save("New name");
    await vi.waitFor(() => expect(input().form.textContent).toContain("Update"), WAIT);
    expect(sent("agent.rename")).toEqual([]);
    input().form.querySelector('button[type="button"]').click();
  });
});

describe("Inbox pins", () => {
  const pinTime = "2026-09-24T11:49:01.123456789Z";
  const hello = { ...GREETING, api_version: "3.92.0", capabilities: [...GREETING.capabilities, "inbox.pin"] };

  it("pins and unpins a suspended workspace's agent and assigned task without resuming it", async () => {
    const task = { ...TASK, assignee: { kind: "agent", agent_id: AGENT }, links: { ...TASK.links, workspace_ids: [WORKSPACE] } };
    const support = { ...hello, capabilities: [...hello.capabilities, "workspace.suspend", "workspace.resume"] };
    answers["conversation.set_inbox_pin"] = async ({ pinned }) => ({ agent_id: AGENT, ...(pinned && { inbox_pinned_at: pinTime }) });
    answers["tasks.set_inbox_pin"] = async ({ pinned }) => ({ task: pinned ? { ...task, inbox_pinned_at: pinTime } : task });
    await boot({ hello: support, workspace: { status: "suspended" }, task });
    for (const [action, group, stamp] of [["pin", "pinned", pinTime], ["unpin", "unread", undefined]]) {
      for (const [key, read] of [[AGENT_KEY, cachedAgent], [TASK_KEY, cachedTask]]) {
        await choose(key, action);
        await vi.waitFor(async () => {
          expect((await read()).inbox_pinned_at).toBe(stamp);
          expect(groupOf(key)).toBe(group);
        }, WAIT);
      }
      expect(unreadTotal).toBe(2);
    }
    expect(sent("conversation.set_inbox_pin").map(params => params.pinned)).toEqual([true, false]);
    expect(sent("tasks.set_inbox_pin").map(params => params.pinned)).toEqual([true, false]);
    expect(sent("workspace.resume")).toEqual([]);
  });

  it.each([["Pin", true], ["Unpin", false]])("holds %s through the answer and separate header and Inbox paints", async (_, pinned) => {
    const task = { ...TASK, inbox_pinned_at: pinned ? undefined : pinTime };
    const answer = { ...task, title: "After the answer", inbox_pinned_at: pinned ? pinTime : undefined };
    answers["tasks.set_inbox_pin"] = async () => ({ task: answer });
    const state = await import("../src/core/inboxPinState.js");
    const press = vi.spyOn(state, "previewPin");
    const { syncInboxPinButton, followInboxPin } = await import("../src/core/inboxPinControl.js");
    const place = { deviceId: DEVICE, projectId: PROJECT, taskId: TASK.id, number: TASK.number };
    const pending = [];
    const subscribe = modules.cache.subscribeCache;
    let hold = false;
    const delayed = vi.spyOn(modules.cache, "subscribeCache").mockImplementation((address, listener) =>
      subscribe(address, (...args) => {
        if (hold && address.kind === "tracker-tasks") pending.push(() => listener(...args));
        else listener(...args);
      }));
    await boot({ hello, task });
    const bar = document.body.appendChild(document.createElement("div"));
    let detail = task;
    const paint = () => syncInboxPinButton(bar, place, detail);
    const stop = followInboxPin(DEVICE, paint);
    paint();
    const pin = bar.querySelector("[data-inbox-pin]");
    const shown = () => [pin.getAttribute("aria-pressed"), groupOf(TASK_KEY), !!button(TASK_KEY, "unpin")];
    const before = [String(!pinned), pinned ? "unread" : "pinned", !pinned];
    const after = [String(pinned), pinned ? "pinned" : "unread", pinned];
    const frames = [];
    const watch = new MutationObserver(() => frames.push(shown()));
    watch.observe(pin, { attributes: true, attributeFilter: ["aria-pressed"] });
    watch.observe(document.querySelector("#inbox-list"), { childList: true, subtree: true });
    try {
      expect(shown()).toEqual(before);
      hold = true;
      pin.click();
      await press.mock.results[0].value;
      expect(pending.length).toBeGreaterThan(0);
      frames.push(shown());
      expect(frames).toEqual(frames.map(() => after));

      // Both views still hold their original record. Reverse the accepted
      // choice now. A refusal must restore the answer, even before repaint.
      answers["tasks.set_inbox_pin"] = async () => { throw new Error("Declined"); };
      pin.click();
      expect(shown()).toEqual(before);
      await press.mock.results[1].value;
      expect(sent("tasks.set_inbox_pin").map(params => params.pinned)).toEqual([pinned, !pinned]);
      expect(shown()).toEqual(after);

      frames.length = 0;
      detail = (await modules.tracker.readTaskRecord(DEVICE, PROJECT, TASK.id)).task;
      paint();
      frames.push(shown());
      hold = false;
      for (const flush of pending) flush();
      await vi.waitFor(() => expect(rowFor(TASK_KEY).textContent).toContain(answer.title), WAIT);
      expect(frames).toEqual(frames.map(() => after));
    } finally {
      watch.disconnect();
      stop();
      delayed.mockRestore();
      press.mockRestore();
    }
  });

  it("projects a pending task pin, then caches both answers without changing activity or unread", async () => {
    const reply = Promise.withResolvers();
    answers["tasks.set_inbox_pin"] = ({ pinned }) => pinned ? reply.promise : Promise.resolve({ task: TASK });
    await boot({ hello });
    await choose(TASK_KEY, "pin");
    await vi.waitFor(() => expect(sent("tasks.set_inbox_pin")).toEqual([{ task_id: TASK.id, pinned: true }]), WAIT);
    expect(button(TASK_KEY, "unpin")).toBeTruthy();
    expect((await cachedTask()).inbox_pinned_at).toBeFalsy();
    reply.resolve({ task: { ...TASK, inbox_pinned_at: pinTime } });
    await vi.waitFor(async () => expect((await cachedTask()).inbox_pinned_at).toBe(pinTime), WAIT);
    await choose(TASK_KEY, "unpin");
    await vi.waitFor(async () => expect((await cachedTask()).inbox_pinned_at).toBeFalsy(), WAIT);
    expect(sent("tasks.set_inbox_pin").at(-1)).toEqual({ task_id: TASK.id, pinned: false });
    expect(await cachedTask()).toMatchObject({ updated_at: TASK.updated_at, unread_count: 2 });
    expect(unreadTotal).toBe(2);
  });

  it("preserves the exact bridge time and serializes a quick reversal without losing its preview", async () => {
    const first = Promise.withResolvers();
    answers["conversation.set_inbox_pin"] = ({ pinned }) => pinned ? first.promise : Promise.resolve({ agent_id: AGENT });
    await boot({ hello, agent: agentFact({ thread_id: "new-chat" }) });
    await choose(AGENT_KEY, "pin");
    await vi.waitFor(() => expect(sent("conversation.set_inbox_pin")).toHaveLength(1), WAIT);
    await choose(AGENT_KEY, "unpin");
    expect(button(AGENT_KEY, "pin")).toBeTruthy();
    expect(sent("conversation.set_inbox_pin")).toHaveLength(1);
    first.resolve({ agent_id: AGENT, inbox_pinned_at: pinTime });
    await vi.waitFor(() => expect(sent("conversation.set_inbox_pin")).toEqual([true, false].map(pinned => ({
      entity_id: RUN, agent_id: AGENT, thread_id: "new-chat", pinned,
    }))), WAIT);
    await vi.waitFor(async () => expect((await cachedAgent()).inbox_pinned_at).toBeUndefined(), WAIT);
    expect(unreadTotal).toBe(2);
  });

  it("follows another client's chat pin and keeps its newer push over a delayed answer", async () => {
    const reply = Promise.withResolvers();
    answers["conversation.set_inbox_pin"] = () => reply.promise;
    await boot({ hello });
    await landAgent(agentFact({ inbox_pinned_at: pinTime }));
    await choose(AGENT_KEY, "unpin");
    await vi.waitFor(() => expect(sent("conversation.set_inbox_pin")).toEqual([
      { entity_id: RUN, agent_id: AGENT, pinned: false },
    ]), WAIT);
    expect(button(AGENT_KEY, "pin")).toBeTruthy();
    await landAgent(agentFact({ inbox_pinned_at: pinTime, name: "Newer" }));
    reply.resolve({ agent_id: AGENT });
    await vi.waitFor(() => expect(button(AGENT_KEY, "unpin")).toBeTruthy(), WAIT);
    expect(await cachedAgent()).toEqual(agentFact({ inbox_pinned_at: pinTime, name: "Newer" }));
  });

  it("keeps the cached pin offline and rolls back a refused press", async () => {
    await boot({ hello, agent: agentFact({ inbox_pinned_at: pinTime }) });
    modules.contexts.setContextOffline(DEVICE, { offline: true });
    await choose(AGENT_KEY, "unpin");
    await vi.waitFor(() => expect(notices()).toContain("Could not unpin"), WAIT);
    expect(sent("conversation.set_inbox_pin")).toEqual([]);
    expect(button(AGENT_KEY, "unpin")).toBeTruthy();
    expect(await cachedAgent()).toEqual(agentFact({ inbox_pinned_at: pinTime }));
  });

  it("brings back all unread bubbles in place at the snooze deadline, without a read or write", async () => {
    const pin = { inbox_pinned_at: pinTime, snooze: until(60_000) };
    await boot({ hello, agent: agentFact(pin), task: { ...TASK, ...pin } });
    const keys = [AGENT_KEY, TASK_KEY];
    const order = () => [...document.querySelectorAll('[data-inbox-group="pinned"] .conversation-row')].map(row => row.dataset.key);
    const before = order();
    expect(before).toEqual(keys);
    await landAgent(agentFact({ ...pin, unread_count: 7 }));
    await vi.waitFor(() => expect(unreadTotal).toBe(0), WAIT);
    for (const key of keys) expect(rowFor(key).textContent).toContain("zzz");
    const calls = call.mock.calls.length;
    vi.setSystemTime(NOW + 60_000);
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(unreadTotal).toBe(2), WAIT);
    expect(order()).toEqual(before);
    for (const key of keys) expect(rowFor(key).querySelector(".conversation-count")).toBeTruthy();
    expect(call.mock.calls.length).toBe(calls);
    expect((await cachedAgent()).unread_count).toBe(7);
    expect((await cachedTask()).unread_count).toBe(2);
  });

  it("offers no pin on older devices", async () => {
    await boot({ hello: { ...hello, api_version: "3.91.0" } });
    for (const key of [TASK_KEY, AGENT_KEY]) expect(shownActions(key)).not.toContain("pin");
  });
});
