// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Voice gives one task to one agent (#2127), which starts that agent.
import { beforeEach, expect, it, vi } from "vitest";
import { dialog, everyTransport, openAgentChat, PERMISSIONS, press, voiceFeed, voiceOn, voiceSettings } from "./voiceTaskFixture.js";
import { addOrchard, ANA, BEN, board, changeOnBridge, cutOff, giveAgents, heldBy, holdTasks, nameTheProject, notices, openPage, projectAgent,
  refusedByBuild, TASKS } from "./voiceBoardFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { steadyCall } from "./voiceRequest.js";
import { readTasksRecord } from "../src/core/trackerCache.js";
import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";

async function voice(server, { permission = "always", ...options } = {}) {
  voiceSettings().permissions.assign = permission;
  const call = await voiceOn(server, options);
  await holdTasks(server);
  return (args) => call("assign_task", args);
}

const SWEEP_TO_ANA = { task: "#4", agent: "Ana" };
const agentsOf = (projectId, ...agents) => Object.assign(voiceFeed().projects.find(({ id }) => id === projectId),
  { entity_id: `${projectId}-chat`, projectRoster: { agents } });

beforeEach(nameTheProject);

it.each(everyTransport(PERMISSIONS))("over %s with %s, gives the task to the agent", async (transport, permission) => {
  const server = board();
  const assign = await voice(server, { transport, permission });
  const answer = assign(SWEEP_TO_ANA);
  if (permission === "ask") {
    const found = await dialog(".voice-action-preview");
    expect(found.querySelector("h3").textContent).toBe("Assign #4 Sweep the path");
    expect(found.textContent).toContain("Ana · Build Relay");
    expect(found.querySelector(".voice-action-note").textContent).toMatch(/starts work on it right away/u);
    expect(found.querySelector(".voice-action-detail").textContent).toBe("Status: Backlog\nAssigned now: Ben");
    expect(found.querySelector("[data-voice-choice]").textContent).toBe("Assign task");
    expect(server.assigned).toEqual([]);
    await press("[data-voice-choice]");
  }
  expect(await answer).toEqual({ status: "assigned", task: "#4 Sweep the path", starts: "now",
    assigned_to: { agent: "Ana", project: "Build Relay", device: expect.any(String) } });
  expect(server.assigned).toEqual([[4, heldBy(ANA)]]);
  const { tasks } = await readTasksRecord(deviceId, "relay");
  expect(tasks.find(({ number }) => number === 4).assignee).toEqual(heldBy(ANA));
  expect(notices()).toEqual([expect.stringMatching(/^Assigned #4 Sweep the path to Ana · Build Relay/u)]);
});

it("assigns nothing when it is refused, set to Never, or cancelled", async () => {
  const server = board();
  const assign = await voice(server, { permission: "never" });
  expect(await assign(SWEEP_TO_ANA)).toEqual({ error: "denied" });
  voiceSettings().permissions.assign = "ask";
  const answer = assign(SWEEP_TO_ANA);
  await press("[data-voice-cancel]");
  expect(await answer).toEqual({ error: "declined" });
  expect(server.assigned).toEqual([]);
});

it.each([
  ["a title", { task: "Sweep the path", agent: "Ana" }, [4, heldBy(ANA)]],
  ["a number and a project", { task: "4", agent: "ana", project: "Build Relay" }, [4, heldBy(ANA)]],
  ["\"this task\"", { task: "this task", agent: "Ana" }, [5, heldBy(ANA)]],
  ["\"this agent\"", { task: "#1", agent: "this agent" }, [1, heldBy(BEN)]],
  ["a task that nobody has", { task: "#6", agent: "Ben" }, [6, heldBy(BEN)]],
  ["a finished task, as on its page", { task: "#3", agent: "Ben" }, [3, heldBy(BEN)]],
])("finds the task and the agent by %s", async (_, args, assigned) => {
  const server = board();
  openPage(5);
  openAgentChat(BEN);
  const assign = await voice(server);
  expect(await assign(args)).toMatchObject({ status: "assigned" });
  expect(server.assigned).toEqual([assigned]);
});

it("gives a task to the project's own agent as that, not by its ID", async () => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent("agent-pinned", "Build Relay Bot"));
  voiceFeed().projects[0].projectRoster.pinned_agent_id = "agent-pinned";
  const server = board();
  const assign = await voice(server);
  expect(await assign({ task: "#4", agent: "project agent" })).toMatchObject({ status: "assigned" });
  expect(server.assigned).toEqual([[4, { kind: "project_agent" }]]);
});

it.each([
  ["an unknown agent", { task: "#4", agent: "Zebedee" }, "no_exact_match", /No agent has that name/u],
  ["an unknown task", { task: "Tame the lion", agent: "Ana" }, "no_exact_match", /No task has that name/u],
  ["a number no task has", { task: "#99", agent: "Ana" }, "no_such_number", /number 99/u],
  ["nobody", { task: "#4", agent: "nobody" }, "assign_to_one_agent", /one agent/u],
  ["anyone", { task: "#4", agent: "anyone" }, "assign_to_one_agent", /one agent/u],
  ["\"this agent\" with no chat open", { task: "#4", agent: "this agent" }, "missing_target", /which agent/u],
])("assigns nothing for %s, and says why", async (_, args, error, hint) => {
  const server = board();
  const assign = await voice(server);
  openPage(6);
  expect(await assign(args)).toMatchObject({ error, hint: expect.stringMatching(hint) });
  expect(server.assigned).toEqual([]);
});

it("assigns nothing for an agent of another project, and says where that one is", async () => {
  addOrchard();
  agentsOf("orchard", projectAgent("agent-carla", "Carla"));
  const server = board();
  const assign = await voice(server);
  openPage(6);
  expect(await assign({ task: "#4", agent: "Carla" })).toMatchObject({ error: "agent_in_other_project", hint: expect.stringMatching(/Carla is in Orchard.*in Build Relay/u) });
  expect(server.assigned).toEqual([]);
});

it.each([{ task: "#4" }, { agent: "Ana" }])("asks for what is missing from %j", async (args) => {
  const server = board();
  const assign = await voice(server);
  expect(await assign(args)).toMatchObject({ error: "invalid_arguments" });
  expect(server.assigned).toEqual([]);
});

it("asks which agent when two have the name", async () => {
  giveAgents(projectAgent(ANA, "Ana"), projectAgent(BEN, "Ana"));
  const server = board();
  const assign = await voice(server);
  const answer = await assign(SWEEP_TO_ANA);
  expect(answer).toMatchObject({ error: "ambiguous", choices: [{ name: "Ana" }, { name: "Ana" }] });
  expect(server.assigned).toEqual([]);
  expect(await assign({ task: "#4", agent: answer.choices[0].id })).toMatchObject({ status: "assigned" });
});

it("means the agent of the task's own project when another project has one of that name", async () => {
  addOrchard();
  agentsOf("orchard", projectAgent("agent-other-ana", "Ana"));
  const server = board();
  const assign = await voice(server);
  openPage(4);
  expect(await assign(SWEEP_TO_ANA)).toMatchObject({ status: "assigned" });
  expect(server.assigned).toEqual([[4, heldBy(ANA)]]);
});

it("sends nothing when the agent has the task already", async () => {
  const server = board();
  const assign = await voice(server, { permission: "ask" });
  expect(await assign({ task: "#1", agent: "Ana" })).toMatchObject({ status: "already_assigned", task: "#1 Oil the hinges", assigned_to: { agent: "Ana" } });
  expect(document.querySelector(".voice-action-preview")).toBeNull();
  expect(server.assigned).toEqual([]);
});

it("says that the agent starts later when the task waits for others", async () => {
  const server = board(TASKS.map((task) => (task.number === 4 ? { ...task, dependencies: { blocked: true, waiting_on: [] } } : task)));
  const assign = await voice(server, { permission: "ask" });
  const answer = assign(SWEEP_TO_ANA);
  const found = await dialog(".voice-action-preview");
  expect(found.querySelector(".voice-action-note").textContent).toMatch(/waits for other tasks.*once they are finished/u);
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ status: "assigned", starts: "once the tasks it waits for are finished" });
});

it.each([
  ["another title", { title: "Sweep the yard" }],
  ["another agent", { assignee: heldBy("agent-carla") }],
  ["other tasks to wait for", { dependencies: { blocked: true, waiting_on: [] } }],
])("leaves the task alone when it has %s than the dialog showed", async (_, over) => {
  const server = board();
  const assign = await voice(server, { permission: "ask" });
  const answer = assign(SWEEP_TO_ANA);
  await dialog(".voice-action-preview");
  changeOnBridge(server, 4, over);
  await press("[data-voice-choice]");
  expect(await answer).toMatchObject({ error: "not_assigned", hint: expect.stringMatching(/Nothing was assigned.*changed/u) });
  expect(server.assigned).toEqual([]);
});

it("says why when the bridge refuses, in its own words", async () => {
  const server = board();
  server.operations["tasks.assign"] = async () => { throw refusedByBuild("agent agent-ana is not in project relay"); };
  const assign = await voice(server);
  expect(await assign(SWEEP_TO_ANA)).toEqual({ error: "not_assigned", hint: "Nothing was assigned. agent agent-ana is not in project relay" });
});

it("assigns nothing when the task can't be read again", async () => {
  const server = board();
  const assign = await voice(server);
  server.operations["tasks.lookup"] = async () => { throw cutOff(); };
  expect(await assign(SWEEP_TO_ANA)).toMatchObject({ error: "not_assigned" });
  expect(server.assigned).toEqual([]);
});

it.each([
  ["the connection ends", async () => { throw cutOff(); }],
  ["the answer has the task with someone else", async () => ({ task: { ...structuredClone(board().tasks.get("task-4").task) }, dispatch: null })],
])("says that it may have gone through when %s after it was sent, and sends it once", async (_, answer) => {
  const server = board();
  let sent = 0;
  server.operations["tasks.assign"] = async (params) => { sent += 1; return answer(params); };
  voiceSettings().permissions.assign = "always";
  const { handler } = await voiceOn(server);
  await holdTasks(server);
  const limits = createRequestLimits({ onStop: () => {} });
  let id = 0;
  const run = () => {
    const call = { name: "assign_task", id: `call_${id += 1}`, arguments: SWEEP_TO_ANA, spokenSince: performance.now() };
    return limits.run(call, (request) => handler({ ...call, request }, steadyCall()));
  };
  expect(await run()).toMatchObject({ status: "unknown", hint: expect.stringMatching(/may have gone through/u) });
  expect(await run()).toMatchObject({ status: "unknown", repeated: true });
  expect(sent).toBe(1);
});

it("names no task or agent it found to a model that may not look things up", async () => {
  const server = board();
  const assign = await voice(server);
  voiceSettings().permissions.lookup = "never";
  expect(await assign(SWEEP_TO_ANA)).toEqual({ status: "assigned", starts: "now" });
  expect(await assign({ task: "#1", agent: "Ana" })).toEqual({ status: "already_assigned" });
  server.operations["tasks.assign"] = async () => { throw refusedByBuild("Sweep the path is locked"); };
  expect(JSON.stringify(await assign({ task: "#2", agent: "Ben" }))).not.toContain("Sweep the path");
  await vi.waitFor(() => expect(notices().length).toBeGreaterThan(0));
});
