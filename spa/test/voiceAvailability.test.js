import { describe, expect, it } from "vitest";
import { taskVoiceAvailability, voiceAvailability } from "../src/core/voiceAvailability.js";

const catalog = { default_provider: "codex", providers: [{
  id: "codex", label: "Codex", efforts: [],
  models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", audio_input: true }, { id: "gpt-6-sol", label: "GPT-6 Sol" }],
}] };
const agent = (over = {}) => ({ id: "agent-1", provider: "codex", model: "gpt-6.3-astra", ...over });

describe("whether a recipient can take a recording", () => {
  it("allows a model the bridge marks as listening", () => {
    expect(voiceAvailability(catalog, agent())).toEqual({ enabled: true, reason: "" });
  });

  it("goes by the model that is running, not the one chosen for later", () => {
    expect(voiceAvailability(catalog, agent({ active_model: "gpt-6-sol" })))
      .toEqual({ enabled: false, reason: "Recordings can’t reach GPT-6 Sol through Codex." });
  });

  it.each([
    ["an unlisted model", agent({ model: "gpt-9" }), "Recordings can’t reach gpt-9 through Codex."],
    ["an unnamed model", agent({ model: "" }), "Recordings can’t reach this agent’s model through Codex."],
    ["another provider's model of the same name", agent({ provider: "pi" }), "Recordings can’t reach gpt-6.3-astra."],
  ])("refuses %s", (_name, recipient, reason) => {
    expect(voiceAvailability(catalog, recipient)).toEqual({ enabled: false, reason });
  });

  it("speaks of the connection and never of what the model can hear", () => {
    expect(voiceAvailability(catalog, agent({ model: "gpt-6-sol" })).reason).not.toMatch(/listen|hear/);
  });

  it("refuses until the machine has said what it offers", () => {
    expect(voiceAvailability(null, agent())).toMatchObject({ enabled: false, unknown: true });
  });
});

describe("who hears a recording left on a task", () => {
  const feed = {
    items: [],
    projects: [{ projectKey: "dev-1:proj-1", projectRoster: {
      pinned_agent_id: "agent-main",
      agents: [agent({ id: "agent-main" }), agent({ id: "agent-worker", model: "gpt-6-sol" })],
    } }],
  };
  const on = (assignee) => taskVoiceAvailability({ catalog, feed, projectKey: "dev-1:proj-1", task: { assignee } });

  it("asks the model of the agent that holds the task", () => {
    expect(on({ kind: "agent", agent_id: "agent-worker" }).reason).toBe("Recordings can’t reach GPT-6 Sol through Codex.");
    expect(on({ kind: "agent", agent_id: "agent-main" }).enabled).toBe(true);
  });

  it("reads the project's own agent as its pinned one", () => {
    expect(on({ kind: "project_agent" }).enabled).toBe(true);
  });

  it("needs no list of models to know that nobody listens", () => {
    const task = { assignee: { kind: "user" } };
    expect(taskVoiceAvailability({ catalog: null, feed, projectKey: "dev-1:proj-1", task }).unknown).toBeUndefined();
    const held = { assignee: { kind: "project_agent" } };
    expect(taskVoiceAvailability({ catalog: null, feed, projectKey: "dev-1:proj-1", task: held }).unknown).toBe(true);
  });

  it.each([[null], [{ kind: "user" }], [{ kind: "agent", agent_id: "agent-gone" }]])("needs an agent on the task: %j", (assignee) => {
    expect(on(assignee)).toEqual({ enabled: false, reason: "Voice messages need an agent on this task." });
  });
});
