import { describe, expect, it, vi } from "vitest";
import { createInboxAgent } from "../src/core/inboxCreateAgent.js";
import { withCreatedAgents } from "../src/core/createdAgents.js";
import { AGENT_PLACEMENTS, emptyAgentDraft } from "../src/core/inboxCreateModel.js";
import { exactModel } from "./dynamicModelFixture.js";

const project = { key: "dev-1/proj-1", deviceId: "dev-1", projectId: "proj-1", label: "Build" };
const workers = { agents: { projectWorkers: true } };

/** A bridge that answers each verb from `answers`, recording what it was asked. */
function bridge(answers = {}) {
  const defaults = {
    "project.ensure_conversation": { project_id: "proj-1", entity_id: "run-p" },
    "workspace.ensure_conversation": { workspace_id: "ws-1", entity_id: "run-w" },
    "workspace.create": { id: "ws-new", workspace_id: "ws-new", project_id: "proj-1", name: "wire" },
    "agent.add": { entity_id: "run-x", created: true, agent: { id: "agent-9", name: "Rail" } },
  };
  return vi.fn(async (method) => {
    const answer = { ...defaults, ...answers }[method];
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

const draft = (over) => ({ ...emptyAgentDraft(), ...over });

describe("createInboxAgent", () => {
  it("preserves an explicit dynamic choice and refuses it before creating on a legacy device", async () => {
    const call = bridge();
    const agentParams = { provider: "opencode", model: exactModel, effort: "big" };
    const input = { call, project, draft: draft({ agentParams }), creationId: "c-1" };
    await expect(createInboxAgent({ ...input, capabilities: workers })).rejects.toThrow("This device does not offer this harness");
    expect(call).not.toHaveBeenCalled();
    await createInboxAgent({ ...input, capabilities: { ...workers, models: { dynamicCatalog: true } } });
    expect(call.mock.calls[1]).toEqual(["agent.add", {
      entity_id: "run-p", creation_id: "c-1", project_role: "worker", ...agentParams,
    }]);
  });

  it("adds a named project worker on the project's own conversation", async () => {
    const call = bridge();
    const made = await createInboxAgent({ call, project, draft: draft({ name: " Rail " }), capabilities: workers, creationId: "c-1" });
    expect(call.mock.calls).toEqual([
      ["project.ensure_conversation", { project_id: "proj-1" }],
      ["agent.add", { entity_id: "run-p", creation_id: "c-1", project_role: "worker", name: "Rail" }],
    ]);
    expect(made.agent.id).toBe("agent-9");
    expect(made.route).toEqual({ name: "project", projectId: "proj-1", deviceId: "dev-1", agent: "agent-9" });
  });

  it("keeps the agent the bridge answered with for the chat that opens on it", async () => {
    const agent = { id: "agent-kept", conversation_id: "chat-kept", provider: "codex_app_server" };
    const call = bridge({ "agent.add": { agent } });
    await createInboxAgent({ call, project, draft: draft(), capabilities: workers, creationId: "c-1" });
    expect(withCreatedAgents({ deviceId: "dev-1", entityId: "run-p" }, [])).toEqual([agent]);
  });

  it("leaves the name off when none was typed", async () => {
    const call = bridge();
    await createInboxAgent({ call, project, draft: draft(), capabilities: workers, creationId: "c-1" });
    expect(call.mock.calls[1][1]).not.toHaveProperty("name");
  });

  it("refuses a project worker on a device that cannot add one, before calling anything", async () => {
    const call = bridge();
    await expect(createInboxAgent({ call, project, draft: draft(), capabilities: {}, creationId: "c" }))
      .rejects.toThrow("Update this device to use project workers.");
    expect(call).not.toHaveBeenCalled();
  });

  it("adds an agent to an existing workspace", async () => {
    const call = bridge();
    const made = await createInboxAgent({
      call, project, capabilities: {}, creationId: "c-2",
      draft: draft({ placement: AGENT_PLACEMENTS.workspace, workspaceId: "ws-1" }),
    });
    expect(call.mock.calls).toEqual([
      ["workspace.ensure_conversation", { workspace_id: "ws-1" }],
      ["agent.add", { entity_id: "run-w", creation_id: "c-2" }],
    ]);
    expect(made.route).toEqual({
      name: "workspace", projectId: "proj-1", deviceId: "dev-1", agent: "agent-9", workspaceId: "ws-1", tab: "changes",
    });
  });

  it("cuts a named workspace first and says so before adding the agent", async () => {
    const call = bridge();
    const onWorkspaceCreated = vi.fn();
    const made = await createInboxAgent({
      call, project, capabilities: {}, creationId: "c-3", onWorkspaceCreated,
      draft: draft({ placement: AGENT_PLACEMENTS.newWorkspace, workspaceName: " wire " }),
    });
    expect(call.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["workspace.create", { project_id: "proj-1", name: "wire" }],
      ["workspace.ensure_conversation", { workspace_id: "ws-new" }],
      ["agent.add", { entity_id: "run-w", creation_id: "c-3" }],
    ]);
    expect(onWorkspaceCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "ws-new", workspace_id: "ws-new" }));
    expect(made.route.workspaceId).toBe("ws-new");
  });

  it("reports the workspace it made even when the agent is then refused", async () => {
    const call = bridge({ "agent.add": new Error("name taken") });
    const onWorkspaceCreated = vi.fn();
    await expect(createInboxAgent({
      call, project, capabilities: {}, creationId: "c-4", onWorkspaceCreated,
      draft: draft({ placement: AGENT_PLACEMENTS.newWorkspace, workspaceName: "wire" }),
    })).rejects.toThrow("name taken");
    expect(onWorkspaceCreated).toHaveBeenCalledTimes(1);
  });

  it("refuses an answer that names no agent", async () => {
    const call = bridge({ "agent.add": { created: true } });
    await expect(createInboxAgent({ call, project, draft: draft(), capabilities: workers, creationId: "c" }))
      .rejects.toThrow("agent.add did not return the created agent");
  });

  it("refuses an ensured conversation without an owner", async () => {
    const call = bridge({ "project.ensure_conversation": { project_id: "proj-1" } });
    await expect(createInboxAgent({ call, project, draft: draft(), capabilities: workers, creationId: "c" }))
      .rejects.toThrow("did not return an entity id");
  });
});
