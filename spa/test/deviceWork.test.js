import { describe, expect, it } from "vitest";
import { deviceWork } from "../src/core/deviceWork.js";
import { liveFeedSnapshot, mergeFeeds } from "../src/core/feedMerge.js";

const agent = (id, working) => ({ id, conversation_id: `c-${id}`, working });
const run = (id, agents, project = "p1") => ({ kind: "branch", run_id: id, entity_id: id, project_id: project, agents });

function snapshot(deviceId, { runs = [], items = [], projects, workspaces = [] }) {
  return liveFeedSnapshot({ runs, items }, { projects }, { workspaces }, deviceId);
}

const feed = mergeFeeds(new Map([
  ["one", snapshot("one", {
    projects: [{ project_id: "p1", name: "Build" }, { project_id: "p2", name: "Notes" }],
    runs: [run("r1", [agent("a", true), agent("b", false)]), run("r2", [agent("c", true)])],
    items: [run("r1", [agent("a", true), agent("b", false)])],
    workspaces: [
      { workspace_id: "w1", project_id: "p1", status: "ready", entity_id: "r1" },
      { workspace_id: "w2", project_id: "p1", status: "finished" },
    ],
  })],
  ["two", snapshot("two", { projects: [{ project_id: "p1", name: "Other" }], runs: [run("r1", [agent("z", true)])] })],
]));

describe("the work on one device", () => {
  it("counts each agent once and leaves finished workspaces out", () => {
    expect(deviceWork(feed, "one")).toMatchObject({ known: true, runningAgents: 2, workspaces: 1 });
  });

  it("keeps two devices' projects with the same id apart", () => {
    expect(deviceWork(feed, "one").projects).toMatchObject([
      { id: "p1", name: "Build", runningAgents: 2, workspaces: 1 },
      { id: "p2", name: "Notes", runningAgents: 0, workspaces: 0 },
    ]);
    expect(deviceWork(feed, "two").projects).toMatchObject([{ id: "p1", name: "Other", runningAgents: 1 }]);
  });

  it("counts the agents a waiting coordinator made, not the coordinator", () => {
    const made = [1, 2, 3].map((n) => agent(`w${n}`, true));
    const rostered = snapshot("one", {
      projects: [{ project_id: "p1", name: "Build", projectRoster: { entity_id: "e1", agents: [{ ...agent("lead", false), agents_running: 3 }] } }],
      runs: [run("r1", made)],
    });
    expect(deviceWork(mergeFeeds(new Map([["one", rostered]])), "one").runningAgents).toBe(3);
  });

  it("says a device the feed has never held is unknown, not empty", () => {
    expect(deviceWork(feed, "three")).toEqual({ known: false, runningAgents: null, workspaces: null, projects: [] });
    expect(deviceWork(null, "one").known).toBe(false);
  });
});
