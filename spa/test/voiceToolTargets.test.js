// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { everyAgentRow } from "../src/core/inboxConversations.js";
import { mountBuildVoiceTools } from "../src/core/voiceAgent/buildTools.js";
import { VOICE_TOOLS } from "../src/core/voiceAgent/toolDefinitions.js";

const world = vi.hoisted(() => ({
  feed: {}, tasks: {}, details: {}, selected: null, settings: null, handler: null, tools: null, filed: [], sent: [], answered: [],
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
  setToolCallHandler: (handler, options) => { world.handler = handler; world.tools = options?.tools; },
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

const project = (id, name, deviceId = "goblin") => ({ key: `${deviceId}:${id}`, id, projectId: id, name, deviceId, kind: "project" });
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
    details: {}, selected: null, filed: [], sent: [], answered: [],
    settings: { enabled: true, revision: 1, provider: { deviceId: "goblin" }, shareAcrossDevices: false,
      permissions: { lookup: "always", create: "always", navigate: "always", answer: "always", message: "always" } },
  });
});
afterEach(() => {
  unmount?.();
  document.body.replaceChildren();
});

async function voice() {
  unmount = mountBuildVoiceTools({ id: "account", current: () => true });
  await world.tools({ signal: new AbortController().signal });
  return (name, args = {}, heard = {}) => world.handler({ name, arguments: args, ...heard },
    { signal: new AbortController().signal, isCurrent: () => true, waitForUser: (show) => show() });
}
const names = (answer) => answer.choices.map(({ name }) => name);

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
  App.route = { name: "project", deviceId: "goblin", projectId: "shed" };
  await call("create_task", { title: "Sweep" });
  expect(world.filed).toEqual([{ project: "shed", device: "goblin", title: "Sweep" }]);
});

// The real model sent {"project":"this project"} for "Make a new task in this project."
it.each(["this project", "This Project", "the current project", "the open project", "this", "this one"])(
  "takes %s to mean the open project", async (spoken) => {
    const call = await voice();
    expect(await call("create_task", { project: spoken, title: "Paint the fence" })).toEqual({ status: "filed", number: 1 });
    expect(world.filed[0].project).toBe("garden");
    App.route = { name: "inbox" };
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
  App.route = { name: "inbox" };
  await call("create_task", { project: "Current", title: "Paint" });
  expect(world.filed.map((entry) => entry.project)).toEqual(["now"]);
});

it("points at the kind of thing that was said, not at another kind", async () => {
  world.details = { t1: { task: task("t1", 1, "Water the plants"), timeline: [] } };
  App.route = { name: "trackerTask", deviceId: "goblin", projectId: "garden", taskId: "t1" };
  const call = await voice();
  expect(await call("status", { name: "this project" })).toMatchObject({ name: "Garden" });
  expect(await call("status", { name: "this task" })).toMatchObject({ name: "Water the plants" });
  expect(await call("read_task", { task: "this task" })).toMatchObject({ number: 1 });
  expect((await call("find_tasks", { project: "this project", query: "layout" })).rows).toEqual([]);
  expect((await call("find_tasks", { project: "this project", query: "plants" })).rows).toHaveLength(1);
});

it("looks up the open agent but never sends to it unless it is named", async () => {
  const agent = { id: "a1", name: "Gardener", provider: "claude", state: "idle", watched: true };
  Object.assign(world.feed.projects[0], { projectKey: "goblin:garden", entity_id: "garden-chat", projectRoster: { agents: [agent] } });
  world.selected = everyAgentRow(world.feed)[0].key;
  const call = await voice();
  expect(await call("status", { name: "this agent" })).toMatchObject({ name: "Gardener" });
  for (const said of ["this agent", "it", " "]) {
    const answer = await call("send_instruction", { agent: said, text: "Stop" });
    expect(["missing_target", "invalid_arguments"]).toContain(answer.error);
  }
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
  await call("create_task", { project: answer.choices[1].handle, title: "Fix the header" });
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
it("answers an invented handle by name and explains a handle that expired", async () => {
  const call = await voice();
  expect(await call("status", { name: "garden" })).toMatchObject({ status: "Current project", name: "Garden" });
  const { project: open } = await call("get_context");
  expect(await call("create_task", { project: open.handle, title: "Water the plants" })).toEqual({ status: "filed", number: 1 });
  App.route = { name: "inbox" };
  expect(await call("create_task", { project: open.handle, title: "Water" }))
    .toMatchObject({ error: "stale", hint: expect.stringMatching(/name/iu) });
  expect((await call("create_task", { project: "v99", title: "Water" })).error).toBe("no_exact_match");
  expect(world.filed).toHaveLength(1);
});

it("asks when a handle is also another project's name", async () => {
  world.feed.projects.push(project("second", "v1"));
  const call = await voice();
  expect((await call("get_context")).project.handle).toBe("v1");
  const answer = await call("create_task", { project: "v1", title: "Water" });
  expect(answer.error).toBe("ambiguous");
  expect(names(answer).sort()).toEqual(["Garden", "v1"]);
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
  expect(await call("status")).toMatchObject({ name: "Water the plants" });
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
});

it("finds a request by its task and asks when the task has several", async () => {
  world.tasks.site[1].has_pending_asks = true;
  const ask = (id) => ({ id, type: "comment", body: "Ship it?", author: { kind: "agent" }, ask: true, ask_pending: true });
  world.details = { t3: { task: world.tasks.site[1], timeline: [ask("a1")] } };
  const call = await voice();
  const { rows } = await call("list_requests");
  expect(rows).toHaveLength(1);
  await call("answer_request", { request: "ship the site", text: "Yes" });
  await call("answer_request", { request: rows[0].handle, text: "Yes" });
  expect(world.answered).toHaveLength(2);
  world.details.t3.timeline.push(ask("a2"));
  expect(await call("answer_request", { request: "ship the site", text: "Yes" })).toMatchObject({ error: "ambiguous" });
  expect(await call("answer_request", { request: "fix layout", text: "Yes" })).toMatchObject({ error: "request_unavailable" });
  expect(world.answered).toHaveLength(2);
});

it("never describes a tool in terms of handles or ids, and always needs a named target to act on someone's work", () => {
  expect(JSON.stringify(VOICE_TOOLS)).not.toMatch(/handle|\bid\b/iu);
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
