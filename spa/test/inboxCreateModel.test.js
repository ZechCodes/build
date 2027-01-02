import { describe, expect, it } from "vitest";
import {
  AGENT_PLACEMENTS,
  agentDraftRefusal,
  emptyAgentDraft,
  initialProjectKey,
  projectChoices,
  workspaceChoices,
} from "../src/core/inboxCreateModel.js";

const projects = [
  { projectKey: "dev-1/proj-2", id: "proj-2", deviceId: "dev-1", name: "relay" },
  { projectKey: "dev-1/proj-1", id: "proj-1", deviceId: "dev-1", name: "Build" },
  { projectKey: "dev-2/proj-1", id: "proj-1", deviceId: "dev-2", name: "build" },
  { id: "proj-9", deviceId: "dev-1", name: "unkeyed" },
];

describe("projectChoices", () => {
  it("lists every keyed project once, by name, keeping its device", () => {
    const choices = projectChoices([...projects, projects[0]]);
    expect(choices.map((choice) => choice.key)).toEqual(["dev-1/proj-1", "dev-2/proj-1", "dev-1/proj-2"]);
    expect(choices[0]).toEqual({ key: "dev-1/proj-1", deviceId: "dev-1", projectId: "proj-1", label: "Build" });
  });

  it("names a project without a name by its id", () => {
    expect(projectChoices([{ projectKey: "d/proj-3", id: "proj-3", deviceId: "d" }])[0].label).toBe("proj-3");
  });

  it("tolerates no projects at all", () => {
    expect(projectChoices(undefined)).toEqual([]);
  });
});

describe("initialProjectKey", () => {
  const choices = projectChoices(projects);

  it("preselects the filtered project", () => {
    expect(initialProjectKey(choices, "dev-2/proj-1")).toBe("dev-2/proj-1");
  });

  it("ignores a filter that names no listed project", () => {
    expect(initialProjectKey(choices, "dev-9/proj-1")).toBe("");
  });

  it("takes the only project when there is just one", () => {
    expect(initialProjectKey(choices.slice(0, 1), null)).toBe("dev-1/proj-1");
  });

  it("chooses nothing among several when nothing is filtered", () => {
    expect(initialProjectKey(choices, null)).toBe("");
  });
});

describe("workspaceChoices", () => {
  const workspaces = [
    { id: "ws-b", projectKey: "dev-1/proj-1", name: "zeta" },
    { id: "ws-a", projectKey: "dev-1/proj-1", name: "alpha" },
    { id: "ws-c", projectKey: "dev-2/proj-1", name: "other machine" },
    { workspace_id: "ws-d", projectKey: "dev-1/proj-1", label: "Delta" },
  ];

  it("lists only the chosen project's workspaces, by name", () => {
    expect(workspaceChoices(workspaces, "dev-1/proj-1")).toEqual([
      { id: "ws-a", label: "alpha" },
      { id: "ws-d", label: "Delta" },
      { id: "ws-b", label: "zeta" },
    ]);
  });

  it("omits suspended and transitioning workspaces but keeps a locked, ready workspace", () => {
    const rows = ["suspending", "suspended", "resuming", "ready"].map(status => ({
      id: status, projectKey: "dev/p", status, locked: true,
    }));
    expect(workspaceChoices(rows, "dev/p").map(choice => choice.id)).toEqual(["ready"]);
  });

  it("lists nothing when no project is chosen", () => {
    expect(workspaceChoices(workspaces, "")).toEqual([]);
  });
});

describe("agentDraftRefusal", () => {
  const draft = (over) => ({ ...emptyAgentDraft(), ...over });

  it("defaults to the project", () => {
    expect(emptyAgentDraft().placement).toBe(AGENT_PLACEMENTS.project);
  });

  it("needs a project first", () => {
    expect(agentDraftRefusal(draft(), "")).toBe("Choose a project.");
  });

  it("accepts a project agent with or without a name", () => {
    expect(agentDraftRefusal(draft(), "dev-1/proj-1")).toBe("");
    expect(agentDraftRefusal(draft({ name: "Rail scroll" }), "dev-1/proj-1")).toBe("");
  });

  it("needs a chosen workspace for an existing one", () => {
    expect(agentDraftRefusal(draft({ placement: AGENT_PLACEMENTS.workspace }), "k")).toBe("Choose a workspace.");
    expect(agentDraftRefusal(draft({ placement: AGENT_PLACEMENTS.workspace, workspaceId: "ws-1" }), "k")).toBe("");
  });

  it("needs a name for a new workspace", () => {
    expect(agentDraftRefusal(draft({ placement: AGENT_PLACEMENTS.newWorkspace, workspaceName: "  " }), "k"))
      .toBe("A new workspace needs a name.");
    expect(agentDraftRefusal(draft({ placement: AGENT_PLACEMENTS.newWorkspace, workspaceName: "wire" }), "k")).toBe("");
  });
});

it("limits creation to active projects and unfinished workspaces", () => {
  expect(projectChoices([{ ...projects[1], archived_at: "2026-11-01" }])).toEqual([]);
  expect(workspaceChoices([{ id: "old", projectKey: "d/p", status: "finished" }], "d/p")).toEqual([]);
});

it("distinguishes identically named projects on different devices", () => {
  const second = { ...projects[2], name: "Build" };
  const devices = [{ id: "dev-1", name: "Laptop" }, { id: "dev-2", name: "Desk" }];
  const choices = projectChoices([projects[1], second], devices);
  expect(choices.map(row => row.label).sort()).toEqual(["Build · Desk", "Build · Laptop"]);
});

it("offers no new agent in a workspace waiting for manual recovery", () => {
  expect(workspaceChoices([{ id: "staged", projectKey: "d/p", status: "recovery_blocked" }], "d/p")).toEqual([]);
});
