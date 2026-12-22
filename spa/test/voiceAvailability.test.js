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
      .toEqual({ enabled: false, reason: "GPT-6 Sol can’t listen to recordings." });
  });

  it.each([
    ["an unlisted model", agent({ model: "gpt-9" }), "gpt-9 can’t listen to recordings."],
    ["an unnamed model", agent({ model: "" }), "This agent’s model can’t listen to recordings."],
    ["another provider's model of the same name", agent({ provider: "pi" }), "gpt-6.3-astra can’t listen to recordings."],
  ])("refuses %s", (_name, recipient, reason) => {
    expect(voiceAvailability(catalog, recipient)).toEqual({ enabled: false, reason });
  });

  it("refuses until the machine has said what it offers", () => {
    expect(voiceAvailability(null, agent()).enabled).toBe(false);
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
    expect(on({ kind: "agent", agent_id: "agent-worker" }).reason).toBe("GPT-6 Sol can’t listen to recordings.");
    expect(on({ kind: "agent", agent_id: "agent-main" }).enabled).toBe(true);
  });

  it("reads the project's own agent as its pinned one", () => {
    expect(on({ kind: "project_agent" }).enabled).toBe(true);
  });

  it.each([[null], [{ kind: "user" }], [{ kind: "agent", agent_id: "agent-gone" }]])("needs an agent on the task: %j", (assignee) => {
    expect(on(assignee)).toEqual({ enabled: false, reason: "Voice messages need an agent on this task." });
  });
});
