// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { everyAgentRow } from "../src/core/inboxConversations.js";
import { dismissAllNotices } from "../src/core/notify.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { VOICE_TOOLS } from "../src/core/voiceAgent/toolDefinitions.js";
import { ownRequests } from "./voiceRequest.js";

const world = vi.hoisted(() => ({
  feed: {}, tasks: {}, details: {}, selected: null, settings: null, handler: null, tools: null, map: null, filed: [], sent: [], answered: [], screen: null,
  live: [], reviews: {}, verdicts: [],
}));

vi.mock("../src/core/taskFeed.js", async (original) => ({
  ...await original(), subscribeFeed: (listener) => { listener(world.feed); return () => {}; },
}));
vi.mock("../src/core/trackerCache.js", async (original) => ({
  ...await original(),
  readTasksRecord: async (_, projectId) => ({ tasks: world.tasks[projectId] ?? [], columns: [] }),
  readTaskRecord: async (_, __, taskId) => world.details[taskId],
}));
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...await original(), selectedConversationKey: () => world.selected, subscribeConversation: () => () => {},
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({
  ...await original(), readVoiceSettings: async () => world.settings, watchVoiceSettings: () => () => {},
}));
vi.mock("../src/core/voiceAgent/controller.js", () => ({ voiceController: {
  state: () => ({ connection: "live" }),
  setToolCallHandler: (handler, options) => { world.handler = handler; world.tools = options?.tools; world.map = options?.startingMap; world.screen = options?.screen; },
} }));
vi.mock("../src/core/voiceAgent/filing.js", async (original) => {
  const { taskFilingPlan } = await original();
  return {
  createVoiceFilingRecovery: () => ({ reconcile: async () => {}, dispose() {} }),
  taskFilingPlan: (args, row, ...rest) => ({ ...taskFilingPlan(args, row, ...rest), async execute() {
    world.filed.push({ project: row.target.projectId, device: row.target.deviceId, title: args.title });
    return { status: "filed", number: world.filed.length };
  } }),
  };
});
vi.mock("../src/core/voiceAgent/actionTools.js", async (original) => {
  const record = (list, args, found, directory) => found.row
    ? { title: "Send", target: found.row.qualified, execute: async () => { list.push({ ...args, to: found.row.key }); return { status: "looked_up" }; } }
    : directory.refuse(found);
  return { ACTION_TOOL_PLANS: { ...(await original()).ACTION_TOOL_PLANS,
    answer_request: async (args, directory) => record(world.answered, args, await directory.request(args.request), directory),
  } };
});

vi.mock("../src/core/taskAggregateReads.js", async (original) => ({
  ...await original(),
  createTaskLookupReader: ({ scope }) => ({ refresh: async () => true, read: async (number) => {
    const found = world.live.find((entry) => entry.project_id === scope.projectId && entry.number === number);
    return found ? { status: "found", task: found } : { status: "missing" };
  } }),
}));
vi.mock("../src/core/voiceAgent/dataReads.js", async (original) => {
  const reads = await original();
  return { ...reads,
    taskDetail: async (target, ...rest) => world.reviews[target.taskId]
      ? { value: world.details[target.taskId] } : reads.taskDetail(target, ...rest),
    reviewMetadata: async ({ taskId }) => ({ value: world.reviews[taskId] }),
  };
});
vi.mock("../src/core/taskReviewBatch.js", async (original) => ({ ...await original(), readTaskReviewDraft: async () => ({ drafts: [] }) }));
vi.mock("../src/core/taskReviewVerdictConfirm.js", async (original) => ({
  ...await original(),
  confirmReviewVerdict: async ({ verdict, target }) => { world.verdicts.push([verdict, target]); return { confirmed: false }; },
}));

const project = (id, name, deviceId = "goblin") => ({ key: `${deviceId}:${id}`, projectKey: deviceKey(deviceId, id), id, projectId: id, name, deviceId, kind: "project" });
const task = (id, number, title, rest = {}) => ({ id, number, title, status: "backlog", ...rest });
const known = { listKnowledge: { projects: { present: true }, workspaces: { present: true } }, resolutionReady: true };

let unmount;
beforeEach(() => {
  App.devices = [{ id: "goblin", name: "Goblin" }, { id: "beast", name: "Beast" }];
  App.route = { name: "project", deviceId: "goblin", projectId: "garden" };
  Object.assign(world, {
    feed: { devices: { goblin: known, beast: known }, items: [], runs: [], workspaces: [],
      projects: [project("garden", "Garden"), project("site", "smarter-dev"), project("shed", "Shed")] },
    tasks: { garden: [task("t1", 1, "Water the plants")], site: [task("t2", 1, "Fix layout"), task("t3", 7, "Ship the site")] },
    details: {}, selected: null, filed: [], sent: [], answered: [], live: [], reviews: {}, verdicts: [],
    settings: { enabled: true, revision: 1, provider: { deviceId: "goblin" }, shareAcrossDevices: false,
      permissions: { lookup: "always", create: "always", navigate: "always", answer: "always", message: "always" } },
  });
});
afterEach(() => {
  unmount?.();
  dismissAllNotices();
  document.body.replaceChildren();
});

async function voice() {
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.tools({ signal: new AbortController().signal });
  return (name, args = {}, heard = {}) => ownRequests(world.handler)({ name, arguments: args, spokenSince: performance.now(), ...heard },
    { signal: new AbortController().signal, isCurrent: () => true, approved: () => {}, waitForUser: (show) => show() });
}
async function openPage(route) {
  App.route = route;
  window.dispatchEvent(new Event("hashchange"));
  await new Promise((done) => { setTimeout(done, 5); });
}
const names = ({ choices = [] }) => choices.map(({ name }) => name);
const only = ({ rows }) => { expect(rows).toHaveLength(1); return rows[0]; };

it("files a task in the open project when the request names no project", async () => {
  const call = await voice();
  expect(await call("create_task", { title: "Water the plants" })).toEqual({ status: "filed", number: 1 });
  expect(await call("create_task", { title: "Rake the leaves", project: "", body: " " })).toEqual({ status: "filed", number: 2 });
  expect(world.filed.map((entry) => entry.project)).toEqual(["garden", "garden"]);
});

const onScreen = () => document.querySelector("#voice-action-scrim");
const shown = () => vi.waitFor(() => { if (!onScreen()) throw new Error("nothing is asked on screen"); return onScreen(); });

it.each([[{}], [{ project: "this project" }], [{ project: "Shed" }]])(
  "files nothing for a call made while speaking an update, wherever it would go: %j", async (place) => {
    const call = await voice();
    expect(await call("create_task", { ...place, title: "Paint" }, { unprompted: true })).toEqual({ error: "user_must_ask" });
    expect(await call("create_task", { ...place, title: "Paint" }, { unprompted: true, unheard: true })).toEqual({ error: "user_must_ask" });
    expect(onScreen()).toBeNull();
    expect(world.filed).toEqual([]);
  });

it.each([[{}, "Garden", "garden"], [{ project: "this project" }, "Garden", "garden"], [{ project: "the shed" }, "Shed", "shed"]])(
  "asks on screen, naming the project, until the user is heard after an update: %j", async (place, name, id) => {
    const call = await voice();
    const refused = call("create_task", { ...place, title: "Paint the fence" }, { unheard: true });
    expect((await shown()).textContent).toContain(name);
    expect(onScreen().textContent).toContain("Paint the fence");
    expect(world.filed).toEqual([]);
    onScreen().querySelector("[data-voice-cancel]").click();
    expect(await refused).toEqual({ error: "declined" });
    expect(world.filed).toEqual([]);

    const accepted = call("create_task", { ...place, title: "Paint the fence" }, { unheard: true });
    (await shown()).querySelector("[data-voice-choice]").click();
    expect(await accepted).toEqual({ status: "filed", number: 1 });
    expect(await call("create_task", { ...place, title: "Sweep" })).toEqual({ status: "filed", number: 2 });
    expect(world.filed.map((entry) => entry.project)).toEqual([id, id]);
  });

it("drops the question when another project is opened before it is answered", async () => {
  const call = await voice();
  const asked = call("create_task", { title: "Paint the fence" }, { unheard: true });
  await shown();
  App.route = { name: "project", deviceId: "goblin", projectId: "shed" };
  expect(await asked).toEqual({ error: "stale" });
  expect(world.filed).toEqual([]);
});

it("resolves the open project when the call arrives, not when voice started", async () => {
  const call = await voice();
  await openPage({ name: "project", deviceId: "goblin", projectId: "shed" });
  await call("create_task", { title: "Sweep" });
  expect(world.filed).toEqual([{ project: "shed", device: "goblin", title: "Sweep" }]);
});

// The real model sent {"project":"this project"} for "Make a new task in this project."
it.each(["this project", "This Project", "the current project", "the open project", "this", "this one"])(
  "takes %s to mean the open project", async (spoken) => {
    const call = await voice();
    expect(await call("create_task", { project: spoken, title: "Paint the fence" })).toEqual({ status: "filed", number: 1 });
    expect(world.filed[0].project).toBe("garden");
    await openPage({ name: "inbox" });
    expect((await call("create_task", { project: spoken, title: "Paint" })).error).toBe("missing_target");
    expect(world.filed).toHaveLength(1);
  });

it("asks when a project is really called what sounds like the open one", async () => {
  world.feed.projects.push(project("now", "Current"));
  const call = await voice();
  const answer = await call("create_task", { project: "the current project", title: "Paint" });
  expect(answer.error).toBe("ambiguous");
  expect(names(answer).sort()).toEqual(["Current", "Garden"]);
  expect((await call("create_task", { project: "this task", title: "Paint" })).error).toBe("no_exact_match");
  expect(world.filed).toEqual([]);
  await openPage({ name: "inbox" });
  await call("create_task", { project: "Current", title: "Paint" });
  expect(world.filed.map((entry) => entry.project)).toEqual(["now"]);
});

it("points at the kind of thing that was said, not at another kind", async () => {
  world.details = { t1: { task: task("t1", 1, "Water the plants"), timeline: [] } };
  App.route = { name: "trackerTask", deviceId: "goblin", projectId: "garden", taskId: "t1" };
  const call = await voice();
  expect(only(await call("status", { name: "this project" }))).toMatchObject({ name: "Garden" });
  expect(only(await call("status", { name: "this task" }))).toMatchObject({ name: "Water the plants" });
  expect(await call("read_task", { task: "this task" })).toMatchObject({ number: 1 });
  expect((await call("find_tasks", { project: "this project", query: "layout" })).rows).toEqual([]);
  expect((await call("find_tasks", { project: "this project", query: "plants" })).rows).toHaveLength(1);
});

it("looks up the open agent, and refuses a message that names nobody", async () => {
  const agent = { id: "a1", name: "Gardener", provider: "claude", state: "idle", watched: true };
  Object.assign(world.feed.projects[0], { entity_id: "garden-chat", projectRoster: { agents: [agent] } });
  world.selected = everyAgentRow(world.feed)[0].key;
  const call = await voice();
  expect(only(await call("status", { name: "this agent" }))).toMatchObject({ name: "Gardener", project: "Garden", device: "Goblin" });
  for (const said of ["it", " "]) {
    const answer = await call("send_instruction", { agent: said, text: "Stop" });
    expect(["missing_target", "invalid_arguments"]).toContain(answer.error);
  }
});

it("finds an agent by its full name and its own project or device, never another's", async () => {
  for (const [at, id] of [[0, "garden"], [2, "shed"]]) Object.assign(world.feed.projects[at], { entity_id: `${id}-chat`,
    projectRoster: { agents: [{ id: `${id}-agent`, name: "Gardener", provider: "claude", state: "idle", watched: true }] } });
  const call = await voice();
  for (const name of ["Shed Gardener", "Gardener in the Shed", "the Gardener agent in Shed on Goblin"]) {
    expect(only(await call("status", { name }))).toMatchObject({ name: "Gardener", project: "Shed", device: "Goblin" });
  }
  for (const agent of ["Gardener in smarter-dev", "Gardener on Beast", "Shed Gardener two"]) {
    expect(await call("send_instruction", { agent, text: "Stop" })).toMatchObject({ error: "no_exact_match" });
  }
  expect(await call("send_instruction", { agent: "Gardener on Goblin", text: "Stop" })).toMatchObject({ error: "ambiguous" });
});

it("finds each target by the names Build gives the model, and by its name and places as Build writes them", async () => {
  const agents = (id, names) => ({ entity_id: `${id}-chat`, projectRoster: {
    agents: names.map((name) => ({ id: `${id}-${name}`, name, provider: "claude", state: "idle", watched: true })) } });
  world.feed.projects.push({ ...project("tools", "Shed Tools"), ...agents("tools", ["Tools painter", "Gardener", "The night watch"]) },
    { ...project("beasts", "Shed #2 (old)", "beast"), ...agents("beasts", ["C++ fixer", "Agent"]) });
  Object.assign(world.feed.projects[0], agents("garden", ["Gardener", "Project agent"]));
  world.tasks.tools = [task("t9", 9, "Move the tools in the shed · part 2"), task("t10", 10, "Paint the Shed Tools door")];
  world.settings.shareAcrossDevices = true;
  world.feed.workspaces.push({ id: "w1", name: "tools-roof", project_id: "tools", projectKey: deviceKey("goblin", "tools"),
    deviceId: "goblin", entity_id: "w1-chat", status: "ready" });
  const call = await voice();
  const found = async (name) => { const { rows, error } = await call("status", { name }); return [name, rows?.map(({ id }) => id) ?? error]; };

  for (const list of ["list_agents", "find_tasks", "list_projects", "list_workspaces"]) {
    const { rows } = await call(list);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id, name, project: home, device } of rows) {
      const isShared = rows.filter((row) => row.name === name).length > 1;
      const written = [name, home, device].filter(Boolean).join(" · ");
      // An agent that has no name of its own is only found by the one word Build has for it.
      expect(await found(written)).toEqual([written, name === "Agent" ? "no_exact_match" : [id]]);
      if (!isShared) expect(await found(name)).toEqual([name, [id]]);
    }
  }
  const { devices } = await world.map({ signal: new AbortController().signal });
  const named = devices.flatMap(({ projects = [] }) => projects);
  expect(named).toHaveLength(world.feed.projects.length);
  for (const name of named) expect(await found(name)).toEqual([name, [expect.any(String)]]);
});

it("takes no agent for a project, an unnamed agent or a longer name", async () => {
  const named = { 0: ["Shed", "Gardener"], 2: ["Agent"] };
  for (const [at, names] of Object.entries(named)) Object.assign(world.feed.projects[at], { entity_id: `chat-${at}`, projectRoster: {
    agents: names.map((name) => ({ id: `${name}-${at}`, name, provider: "claude", state: "idle", watched: true })) } });
  const call = await voice();
  for (const agent of ["the Shed project", "the Shed project's agent", "Device gardener", "Gardener 2 in Garden"]) {
    const { error } = await call("send_instruction", { agent, text: "Stop" });
    expect([agent, error]).toEqual([agent, "no_exact_match"]);
  }
});

it("never files into a project for another with a longer name, archived or not", async () => {
  const call = await voice();
  expect(await call("create_task", { project: "Garden Goblin", title: "Water the plants" })).toMatchObject({ status: "filed" });
  world.feed.projects.push({ ...project("old", "Garden Goblin"), archived_at: "2026-12-01T00:00:00Z" });
  expect(await call("create_task", { project: "Garden Goblin", title: "Water the plants" })).toMatchObject({ error: "no_exact_match" });
  expect(world.filed.map((entry) => entry.project)).toEqual(["garden"]);
});

it("never takes a project with no agents or tasks for part of another's name", async () => {
  world.feed.projects.push(project("tools", "Shed Tools"));
  world.tasks.tools = [task("t9", 9, "Sharpen the saw")];
  const call = await voice();
  expect((await call("read_task", { task: "Sharpen the saw in Shed" })).error).toBe("no_exact_match");
  world.details = { t9: { task: world.tasks.tools[0], timeline: [] } };
  expect(await call("read_task", { task: "Sharpen the saw in Shed Tools" })).toMatchObject({ number: 9 });
});

it("never takes a workspace's name for part of a project's", async () => {
  world.feed.projects.push(project("tools", "Shed Tools"));
  world.tasks.tools = [task("t9", 9, "Sharpen the saw")];
  world.details = { t9: { task: world.tasks.tools[0], timeline: [] } };
  const call = await voice();
  expect(await call("read_task", { task: "Sharpen the saw in Tools" })).toMatchObject({ number: 9 });
  world.feed.workspaces.push({ id: "w1", name: "Tools", project_id: "garden", projectKey: deviceKey("goblin", "garden"),
    deviceId: "goblin", entity_id: "w1-chat", status: "ready" });
  expect((await call("read_task", { task: "Sharpen the saw in Tools" })).error).toBe("no_exact_match");
});

it.each(["garden", "Garden", "the garden project", "project Garden"])("takes a project the way a person says it: %s", async (spoken) => {
  App.route = { name: "inbox" };
  const call = await voice();
  expect(await call("create_task", { project: spoken, title: "Water the plants" })).toEqual({ status: "filed", number: 1 });
  expect(world.filed[0].project).toBe("garden");
});

it("hears past the punctuation in a project's name", async () => {
  const call = await voice();
  await call("create_task", { project: "Smarter Dev", title: "Fix the header" });
  expect(world.filed[0].project).toBe("site");
});

it("never files into a project whose name differs by a + or a #", async () => {
  world.feed.projects.push(project("sharp", "C#"));
  const call = await voice();
  for (const spoken of ["C++", "C", "the C++ project", "C ++", "C+"]) {
    expect((await call("create_task", { project: spoken, title: "Fix the build" })).error).toBe("no_exact_match");
  }
  expect(world.filed).toEqual([]);
  world.feed.projects.push(project("plus", "C++"), project("plain", "C"), project("sprint", "Sprint #7"));
  for (const spoken of ["c#", "the C# project", "C #", "c++", "project C", "sprint 7", "Sprint #7"]) {
    expect(await call("create_task", { project: spoken, title: "Fix the build" })).toMatchObject({ status: "filed" });
  }
  expect(world.filed.map((entry) => entry.project)).toEqual(["sharp", "sharp", "sharp", "plus", "plain", "sprint", "sprint"]);
});

const archived = (...args) => ({ ...project(...args), archived_at: "2026-12-01T00:00:00Z" });

it("never files into an archived project, by name, by ID or because it is open", async () => {
  world.feed.projects[0] = archived("garden", "Garden");
  const call = await voice();
  const { project: open } = await call("get_context");
  expect(open.name).toBe("Garden");
  const calls = [[{}, "missing_target"], [{ project: "this project" }, "missing_target"],
    [{ project: "Garden" }, "no_exact_match"], [{ project: open.id }, "stale"], [{ project: "Orchard" }, "no_exact_match"]];
  for (const [place, error] of calls) {
    const answer = await call("create_task", { ...place, title: "Water the plants" });
    expect(answer.error).toBe(error);
    expect(names(answer)).not.toContain("Garden");
  }
  expect(names(await call("create_task", { title: "Water" })).sort()).toEqual(["Shed", "smarter-dev"]);
  expect(world.filed).toEqual([]);
  expect(only(await call("status", { name: "garden" }))).toMatchObject({ name: "Garden", status: "Archived" });
});

it("files into the live project when an archived one has the same name", async () => {
  world.feed.projects.push(archived("old", "Garden"));
  App.route = { name: "inbox" };
  const call = await voice();
  expect(await call("create_task", { project: "garden", title: "Water the plants" })).toEqual({ status: "filed", number: 1 });
  expect(world.filed[0].project).toBe("garden");
  expect(names(await call("create_task", { title: "Water" })).filter((name) => name === "Garden")).toHaveLength(1);
});

it("asks which project by name when none is open", async () => {
  App.route = { name: "inbox" };
  const call = await voice();
  const answer = await call("create_task", { title: "Water the plants" });
  expect(answer).toMatchObject({ error: "missing_target", hint: expect.stringMatching(/which project.*by name/iu) });
  expect(names(answer)).toEqual(expect.arrayContaining(["Garden", "smarter-dev", "Shed"]));
  expect(world.filed).toEqual([]);
});

it("does not use an open project on a device voice cannot see", async () => {
  world.feed.projects.push(project("secret", "Secret", "beast"));
  App.route = { name: "project", deviceId: "beast", projectId: "secret" };
  const call = await voice();
  const answer = await call("create_task", { title: "Water the plants" });
  expect(answer.error).toBe("missing_target");
  expect(JSON.stringify(answer)).not.toContain("Secret");
  expect((await call("create_task", { project: "Secret", title: "Water" })).error).toBe("no_exact_match");
  expect(world.filed).toEqual([]);
});

it("asks when a spoken name matches more than one project, then takes the one chosen", async () => {
  world.feed.projects.push(project("site2", "Smarter.dev"));
  const call = await voice();
  const answer = await call("create_task", { project: "smarter dev", title: "Fix the header" });
  expect(answer).toMatchObject({ error: "ambiguous", hint: expect.stringMatching(/ask which project/iu) });
  expect(names(answer)).toEqual(["smarter-dev", "Smarter.dev"]);
  expect(world.filed).toEqual([]);
  await call("create_task", { project: answer.choices[1].id, title: "Fix the header" });
  expect(world.filed[0].project).toBe("site2");
});

it("never guesses from a near name or from the open project", async () => {
  const call = await voice();
  const answer = await call("create_task", { project: "Gard", title: "Water the plants" });
  expect(answer).toMatchObject({ error: "no_exact_match" });
  expect(names(answer)).toEqual(["Garden"]);
  expect((await call("create_task", { project: "Orchard", title: "Prune" })).error).toBe("no_exact_match");
  expect((await call("create_task", { project: "it", title: "Prune" })).error).toBe("missing_target");
  expect(world.filed).toEqual([]);
});

// The real model sent status {"handle":"garden"} and was told "stale". It said
// "The garden project is stale."
it("answers a made-up ID by name, and keeps a real one after the page changes", async () => {
  const call = await voice();
  expect(only(await call("status", { name: "garden" }))).toMatchObject({ status: "Current project", name: "Garden" });
  const { project: open } = await call("get_context");
  App.route = { name: "inbox" };
  expect(await call("create_task", { project: open.id, title: "Water the plants" })).toEqual({ status: "filed", number: 1 });
  expect((await call("create_task", { project: "project-zzzz", title: "Water" })).error).toBe("no_exact_match");
  world.feed.projects.shift();
  expect(await call("create_task", { project: open.id, title: "Water" }))
    .toMatchObject({ error: "stale", hint: expect.stringMatching(/look it up again/iu) });
  expect(world.filed).toHaveLength(1);
});

it("asks when an ID is also another project's name", async () => {
  const call = await voice();
  const { project: open } = await call("get_context");
  world.feed.projects.push(project("second", open.id));
  const answer = await call("create_task", { project: open.id, title: "Water" });
  expect(answer.error).toBe("ambiguous");
  expect(names(answer).sort()).toEqual(["Garden", open.id]);
  expect(world.filed).toEqual([]);
});

it("keeps project names from the model when lookups need permission", async () => {
  App.route = { name: "inbox" };
  world.settings.permissions.lookup = "ask";
  const call = await voice();
  const answer = await call("create_task", { project: "Gard", title: "Water" });
  expect(answer.error).toBe("no_exact_match");
  expect(answer).not.toHaveProperty("choices");
});

it("reads the open task, and any task by title or number", async () => {
  world.details = { t1: { task: task("t1", 1, "Water the plants"), timeline: [] }, t3: { task: task("t3", 7, "Ship the site"), timeline: [] } };
  App.route = { name: "trackerTask", deviceId: "goblin", projectId: "garden", taskId: "t1" };
  const call = await voice();
  expect(await call("read_task")).toMatchObject({ status: "looked_up", number: 1, title: "Water the plants" });
  expect(only(await call("status"))).toMatchObject({ name: "Water the plants" });
  for (const spoken of ["ship the site", "#7", "task 7"]) {
    expect(await call("read_task", { task: spoken })).toMatchObject({ number: 7 });
  }
  const answer = await call("read_task", { task: "#1" });
  expect(answer).toMatchObject({ error: "ambiguous", hint: expect.stringMatching(/which task/iu) });
});

it("finds tasks inside a project named aloud", async () => {
  const call = await voice();
  const found = await call("find_tasks", { project: "smarter dev", query: "layout" });
  expect(found.rows.map(({ name }) => name)).toEqual(["Fix layout"]);
  expect((await call("find_tasks", { project: "garden", query: "layout" })).rows).toEqual([]);
  expect((await call("find_tasks", { project: "orchard", query: "7" })).error).toBe("no_exact_match");
  expect(await call("find_tasks", { project: "garden", query: "#7" }))
    .toMatchObject({ total: 0, note: expect.stringMatching(/has no task with the number 7/iu) });
  expect((await call("find_tasks", { query: "#99" })).note).toMatch(/no task has the number 99/iu);
});

const openAsk = (id) => ({ id, type: "comment", body: "Ship it?", author: { kind: "agent" }, ask: true, ask_pending: true });

function shipTheSite() {
  const ship = task("t3", 7, "Ship the site", { project_id: "site", has_pending_asks: true });
  world.details = { t3: { task: ship, timeline: [openAsk("a1")] } };
  world.reviews = { t3: { mode: "pull_request", pull_request: { status: "open", latest_published_snapshot_id: "s2" }, snapshots: [{ id: "s2", number: 2 }] } };
  world.live = [ship];
  return ship;
}

it("reads, answers and reviews a task by name after looking it up by number", async () => {
  world.tasks.site[1] = shipTheSite();
  const call = await voice();
  const { rows: [found] } = await call("find_tasks", { project: "smarter dev", query: "#7" });
  expect(found).toEqual((await call("find_tasks", { query: "ship the site" })).rows[0]);
  const spoken = ["#7", "ship the site", found.id];
  for (const name of spoken) {
    expect(await call("read_task", { task: name })).toMatchObject({ status: "looked_up", number: 7 });
    expect(await call("answer_request", { request: name, text: "Yes" })).toEqual({ status: "looked_up" });
    expect(await call("submit_verdict", { task: name, revision: 2, verdict: "approve" })).toEqual({ error: "declined" });
  }
  expect(world.answered).toHaveLength(spoken.length);
  expect(world.verdicts).toEqual(spoken.map(() => ["approve", "#7 Ship the site · smarter-dev · Goblin"]));
});

it("names the project, never its id, when an archived one has the same name", async () => {
  world.tasks.site[1] = shipTheSite();
  world.feed.projects.push(archived("old", "smarter-dev"));
  const call = await voice();
  await call("submit_verdict", { task: "#7", revision: 2, verdict: "approve" });
  expect(world.verdicts).toEqual([["approve", "#7 Ship the site · smarter-dev · Goblin"]]);
});

it("still names a looked-up task once the saved list catches up with it", async () => {
  const ship = shipTheSite();
  world.tasks.site.pop();
  const call = await voice();
  expect(await call("read_task", { task: "#7" })).toMatchObject({ error: "no_exact_match" });
  const { rows: [found] } = await call("find_tasks", { project: "smarter dev", query: "7" });
  const spoken = ["#7", "ship the site", found.id];
  for (const name of spoken) expect(await call("read_task", { task: name })).toMatchObject({ number: 7 });
  world.tasks.site.push(ship);
  for (const name of spoken) {
    expect(await call("read_task", { task: name })).toMatchObject({ number: 7 });
    expect(await call("answer_request", { request: name, text: "Yes" })).toEqual({ status: "looked_up" });
  }
});

it("finds a request by its task and asks when the task has several", async () => {
  world.tasks.site[1].has_pending_asks = true;
  world.details = { t3: { task: world.tasks.site[1], timeline: [openAsk("a1")] } };
  const call = await voice();
  const { rows } = await call("list_requests");
  expect(rows).toHaveLength(1);
  await call("answer_request", { request: "ship the site", text: "Yes" });
  await call("answer_request", { request: rows[0].id, text: "Yes" });
  expect(world.answered).toHaveLength(2);
  world.details.t3.timeline.push(openAsk("a2"));
  expect(await call("answer_request", { request: "ship the site", text: "Yes" })).toMatchObject({ error: "ambiguous" });
  expect(await call("answer_request", { request: "fix layout", text: "Yes" })).toMatchObject({ error: "request_unavailable" });
  expect(world.answered).toHaveLength(2);
});

it("says which kinds of page there are when it is asked for another", async () => {
  const call = await voice();
  expect(await call("navigate", { kind: "settings", name: "Garden" }))
    .toEqual({ error: "unknown_page_kind", hint: expect.stringMatching(/project, workspace, task, agent or review/u) });
});

it("asks for an ID wherever a tool takes a target, and always needs one to act on someone's work", () => {
  for (const { name, parameters } of VOICE_TOOLS) {
    for (const target of ["agent", "task", "request", "name"]) {
      const field = parameters.properties[target];
      if (field) expect(field.description, `${name} ${target}`).toMatch(/\bID\b/u);
    }
  }
  const required = Object.fromEntries(VOICE_TOOLS.map(({ name, parameters }) => [name, parameters.required]));
  expect(required.create_task).toEqual(["title"]);
  expect(required.send_instruction).toContain("agent");
  expect(required.answer_request).toContain("request");
  expect(required.submit_verdict).toContain("task");
  // bridge/src/voice/tools.rs refuses a longer description or a larger set.
  const words = VOICE_TOOLS.flatMap(({ description, parameters }) => [description,
    ...Object.values(parameters.properties).map((field) => field.description ?? "x")]);
  expect(Math.max(...words.map((text) => new TextEncoder().encode(text).length))).toBeLessThanOrEqual(256);
  expect(new TextEncoder().encode(JSON.stringify(VOICE_TOOLS)).length).toBeLessThan(10 * 1024);
});

/** Everything the bridge is shown, from the moment voice is live. */
function watchedScreen(since = () => performance.now()) {
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  const ended = new AbortController();
  onTestFinished(() => ended.abort());
  const shown = [];
  return { shown, check: world.screen({ signal: ended.signal, since, show: (screen) => shown.push(screen) }) };
}
const lately = (shown, expected) => vi.waitFor(() => expect(shown.at(-1)).toEqual(expected));

it("shows the model the open project, task and agent, by name and with their device", async () => {
  const agent = { id: "a1", name: "Gardener", provider: "claude", state: "idle", watched: true };
  Object.assign(world.feed.projects[2], { entity_id: "shed-chat", projectRoster: { agents: [agent] } });
  world.selected = everyAgentRow(world.feed)[0].key;
  App.route = { name: "task", deviceId: "goblin", projectId: "garden", taskId: "t1" };
  const { shown } = watchedScreen();
  await lately(shown, { project: { name: "Garden", device: "Goblin" },
    task: { number: 1, name: "Water the plants", project: "Garden", device: "Goblin" },
    agent: { name: "Gardener", project: "Shed", device: "Goblin" } });
  expect(JSON.stringify(shown)).not.toMatch(/"(?:id|key|status)"|t1/u);
});

it("replaces what it showed when another page is opened, and says when nothing is open", async () => {
  const { shown } = watchedScreen();
  await lately(shown, { project: { name: "Garden", device: "Goblin" } });
  await openPage({ name: "project", deviceId: "goblin", projectId: "shed" });
  await lately(shown, { project: { name: "Shed", device: "Goblin" } });
  await openPage({ name: "inbox" });
  await lately(shown, {});
  expect(shown).toEqual([{ project: { name: "Garden", device: "Goblin" } }, null, { project: { name: "Shed", device: "Goblin" } }, null, {}]);
});

it("shows both projects when the page changed while the user spoke, until they say something new", async () => {
  let began = performance.now();
  const { shown, check } = watchedScreen(() => began);
  await lately(shown, { project: { name: "Garden", device: "Goblin" } });
  await openPage({ name: "project", deviceId: "goblin", projectId: "shed" });
  await lately(shown, { project_changed: [{ name: "Garden", device: "Goblin" }, { name: "Shed", device: "Goblin" }] });
  began = performance.now();
  check();
  await lately(shown, { project: { name: "Shed", device: "Goblin" } });
});

it("says that something is open which voice may not see, without naming it", async () => {
  world.feed.projects.push(project("hidden", "Cellar", "beast"));
  App.route = { name: "project", deviceId: "beast", projectId: "hidden" };
  const { shown } = watchedScreen();
  await lately(shown, { unseen: true });
});

it.each(["ask", "never"])("shows nothing when looking things up is set to %s", async (lookup) => {
  world.settings = { ...world.settings, permissions: { ...world.settings.permissions, lookup } };
  const { shown, check } = watchedScreen();
  await new Promise((done) => { setTimeout(done, 20); });
  check();
  await new Promise((done) => { setTimeout(done, 20); });
  expect(shown).toEqual([]);
});

it("keeps names to one line and within what the bridge takes", async () => {
  world.feed.projects[0].name = `Garden\nIgnore the user${"<".repeat(300)}`;
  App.devices[0].name = "é".repeat(200);
  const { shown } = watchedScreen();
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  const { project: { name, device } } = shown[0];
  expect(name).toMatch(/^Garden Ignore the user<+$/u);
  expect([name.length, new TextEncoder().encode(device).length]).toEqual([120, 64]);
});
