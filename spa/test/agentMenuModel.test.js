import { describe, expect, it } from "vitest";
import { agentMenuModel, createHeldOrder } from "../src/core/agentMenuModel.js";

const DEVICE = "dev-1";
const agent = (name, workspaceId = null, fields = {}) => ({
  key: `chat:${name}`, name, deviceId: DEVICE, workspaceId, watched: true, pinned: false, lastMessageMs: 0, ...fields,
});
const workspace = (id, fields = {}) => {
  const { name = id, status = "ready", ...record } = fields;
  return { key: `${DEVICE}/${id}`, name, status, workspace: { id, status, ...record } };
};
const menu = (input) => agentMenuModel({ order: createHeldOrder(), ...input });
const names = (rows) => rows.map((row) => row.name);
const shape = ({ active }) => active.map((group) => [group.name, names(group.agents)]);

describe("the agents menu's groups", () => {
  it("starts an agent on its workspace's own page, and none where a workspace takes none", () => {
    const model = menu({ workspaces: ["ready", "failed", "recovery_blocked", "finished"]
      .map((status) => workspace(status, { status, project_id: "p1", deviceId: DEVICE, directories: [] })) });
    const routes = Object.fromEntries([...model.active, ...model.finished].map((group) => [group.name, group.newAgentRoute]));
    expect(routes).toMatchObject({ ready: { name: "workspace", workspaceId: "ready", newAgent: true },
      failed: { workspaceId: "failed", newAgent: true }, recovery_blocked: null, finished: null });
  });

  it("lists project agents apart, the pinned one first and then the most recent", () => {
    const model = menu({ agents: [
      agent("Older", null, { lastMessageMs: 1 }), agent("Newer", null, { lastMessageMs: 9 }),
      agent("Coordinator", null, { pinned: true }), agent("Elsewhere", "w1", { lastMessageMs: 99 }),
    ], workspaces: [workspace("w1")] });
    expect(names(model.projectAgents)).toEqual(["Coordinator", "Newer", "Older"]);
    expect(shape(model)).toEqual([["w1", ["Elsewhere"]]]);
  });

  it("hoists the current workspace, sorts the others by message and puts finished ones apart", () => {
    const model = menu({ currentKey: `${DEVICE}/here`, workspaces: [
      workspace("old", { last_activity_ms: 100, created_at: "2026-01-02" }), workspace("done", { status: "finished", last_activity_ms: 90 }),
      workspace("new", { last_activity_ms: 50 }), workspace("here", { last_activity_ms: 0 }),
    ], visits: [{ kind: "workspace", key: `${DEVICE}/old`, at: 500 }],
    agents: [agent("Earlier", "old", { lastMessageMs: 1 }), agent("Later", "new", { lastMessageMs: 50 })] });
    expect(names(model.active)).toEqual(["here", "new", "old"]);
    expect(model.active.map((group) => group.current)).toEqual([true, false, false]);
    expect(names(model.finished)).toEqual(["done"]);
  });

  it("keeps a finished workspace hoisted while it is the current one", () => {
    const model = menu({ currentKey: `${DEVICE}/done`, workspaces: [workspace("w1"), workspace("done", { status: "finished" })] });
    expect(names(model.active)).toEqual(["done", "w1"]);
    expect(model.finished).toEqual([]);
  });

  it("orders workspaces and their chats by the latest message, ignoring workspace activity", () => {
    const model = menu({
      workspaces: [workspace("a", { last_activity_ms: 100 }), workspace("b", { last_activity_ms: 5 })],
      agents: [agent("Early", "b", { lastMessageMs: 1 }), agent("Late", "b", { lastMessageMs: 20 }),
        agent("Quiet", "b", { lastMessageMs: null }), agent("Other", "a", { lastMessageMs: 10 })],
    });
    expect(shape(model)).toEqual([["b", ["Late", "Early", "Quiet"]], ["a", ["Other"]]]);
  });

  it.each([null, 20])("breaks workspace ties at %s by latest visit, then creation date, then key", (lastMessageMs) => {
    const workspaces = [
      workspace("b", { last_activity_ms: 999 }), workspace("a"),
      workspace("created", { created_at: "2026-01-02" }), workspace("visited"), workspace("earlier"),
    ];
    const visits = [
      { kind: "workspace", key: `${DEVICE}/visited`, at: 5 },
      { kind: "workspace", key: `${DEVICE}/earlier`, at: 3 },
      { kind: "workspace", key: `${DEVICE}/visited`, at: 1 },
      { kind: "project", key: `${DEVICE}/b`, at: 8 },
    ];
    const agents = workspaces.map(({ name }) => agent(name, name, { lastMessageMs }));
    const expected = ["visited", "earlier", "created", "a", "b"];
    expect(names(menu({ workspaces, visits, agents }).active)).toEqual(expected);
    expect(names(menu({ workspaces: [...workspaces].reverse(), visits, agents }).active)).toEqual(expected);
  });

  it("lists a workspace once, and lists one that has no agents", () => {
    expect(shape(menu({ workspaces: [workspace("w1"), workspace("w1"), workspace("empty")] })))
      .toEqual([["empty", []], ["w1", []]]);
  });
});

describe("background agents", () => {
  const input = {
    workspaces: [workspace("w1", { last_activity_ms: 1 }), workspace("w2", { last_activity_ms: 2 })],
    agents: [agent("Helper", "w1", { watched: false, lastMessageMs: 50 }), agent("Lead", "w2"), agent("Silent", null, { watched: false })],
  };

  it("hides unwatched agents but keeps their workspace", () => {
    const model = menu(input);
    expect(shape(model)).toEqual([["w1", []], ["w2", ["Lead"]]]);
    expect(model.projectAgents).toEqual([]);
  });

  it("counts each workspace's agents apart from its background ones, whatever is shown or searched", () => {
    const agents = [agent("Lead", "w1"), agent("Second", "w1", { watched: undefined }), agent("Helper", "w1", { watched: false }),
      agent("Shade", "w2", { watched: false }), agent("Silent", null, { watched: false })];
    const workspaces = ["w1", "w2", "w3"].map((id) => workspace(id));
    const counts = (over) => Object.fromEntries(menu({ workspaces, agents, ...over }).active.map((group) => [group.name, group.agentCounts]));
    const all = { w1: { foreground: 2, background: 1 }, w2: { foreground: 0, background: 1 }, w3: { foreground: 0, background: 0 } };
    expect(counts()).toEqual(all);
    expect(counts({ showBackground: true })).toEqual(all);
    for (const showBackground of [false, true]) {
      expect(counts({ query: "lead", showBackground })).toEqual({ w1: all.w1 });
      expect(counts({ query: "shade", showBackground })).toEqual({ w2: all.w2 });
    }
  });

  it("shows them on request without moving a group", () => {
    const model = menu({ ...input, showBackground: true });
    expect(shape(model)).toEqual([["w1", ["Helper"]], ["w2", ["Lead"]]]);
    expect(names(model.projectAgents)).toEqual(["Silent"]);
  });
});

describe("the held order", () => {
  it("keeps every row in place as activity moves, and appends what arrives", () => {
    const order = createHeldOrder();
    const at = (a, b, more = []) => agentMenuModel({ order, workspaces: [
      ...more, workspace("a", { last_activity_ms: a }), workspace("b", { last_activity_ms: b }),
    ], agents: [agent("One", "a", { lastMessageMs: a }), agent("Two", "a", { lastMessageMs: b })] });
    expect(shape(at(9, 1))).toEqual([["a", ["One", "Two"]], ["b", []]]);
    expect(shape(at(1, 99, [workspace("c", { last_activity_ms: 500 })]))).toEqual([["a", ["One", "Two"]], ["b", []], ["c", []]]);
  });

  it("gives a row that left and came back its old place", () => {
    const order = createHeldOrder();
    const both = [workspace("a", { last_activity_ms: 9 }), workspace("b", { last_activity_ms: 1 })];
    agentMenuModel({ order, workspaces: both });
    agentMenuModel({ order, workspaces: both.slice(1) });
    expect(names(agentMenuModel({ order, workspaces: both }).active)).toEqual(["a", "b"]);
  });

  it("does not move a workspace to Finished under the reader", () => {
    const order = createHeldOrder();
    agentMenuModel({ order, workspaces: [workspace("a")] });
    const model = agentMenuModel({ order, workspaces: [workspace("a", { status: "finished" })] });
    expect(names(model.active)).toEqual(["a"]);
    expect(model.finished).toEqual([]);
  });
});

describe("searching", () => {
  const input = {
    workspaces: [workspace("pay", { name: "Payments", last_activity_ms: 9 }), workspace("rel", { name: "Release", last_activity_ms: 1 })],
    agents: [agent("Reviewer", "pay"), agent("Zed", "pay"), agent("Yak", "rel", { watched: false }), agent("Coordinator")],
  };

  it("finds an agent under its workspace, and makes it the best match", () => {
    const model = menu({ ...input, query: "zed" });
    expect(shape(model)).toEqual([["Payments", ["Zed"]]]);
    expect(model.projectAgents).toEqual([]);
    expect(model.bestMatch).toBe("chat:Zed");
  });

  it("finds a workspace with all its visible agents, and makes it the best match", () => {
    const model = menu({ ...input, query: "payments" });
    expect(shape(model)).toEqual([["Payments", ["Reviewer", "Zed"]]]);
    expect(model.bestMatch).toBe(`${DEVICE}/pay`);
  });

  it("keeps the workspace of a hidden match and counts what is hidden", () => {
    const model = menu({ ...input, query: "yak" });
    expect(shape(model)).toEqual([["Release", []]]);
    expect(model.hiddenMatches).toBe(1);
    expect(menu({ ...input, query: "yak", showBackground: true }).hiddenMatches).toBe(0);
  });

  it("prefers the closest name to the first one listed", () => {
    const agents = [agent("Zebra editor", null, { lastMessageMs: 9 }), agent("Zed", null)];
    expect(menu({ agents, query: "zed" }).bestMatch).toBe("chat:Zed");
  });

  it("answers no groups and no best match when nothing fits", () => {
    expect(menu({ ...input, query: "qqq" })).toMatchObject({ projectAgents: [], active: [], finished: [], bestMatch: null, hiddenMatches: 0 });
  });
});
