import { describe, expect, it } from "vitest";
import { createInboxGroups, projectInboxGroups } from "../src/core/inboxGroups.js";
import { navigationCatalog } from "../src/core/navigationModel.js";
import { globalSearchSources } from "../src/core/globalSearchSources.js";
import { searchResults, SEARCH_TABS, SECTION_ROWS, TAB_ROWS } from "../src/core/globalSearchModel.js";

const devices = [{ id: "one", name: "Workshop" }, { id: "two", name: "Laptop" }];
const project = (deviceId, id, name, more) => ({ deviceId, id, name, projectKey: `${deviceId}/${id}`, entity_id: `owner-${id}`, ...more });
const workspace = (deviceId, project_id, id, name, more) => ({
  deviceId, project_id, id, name, projectKey: `${deviceId}/${project_id}`, workspaceKey: `${deviceId}/${id}`, status: "ready", directories: [], ...more,
});
const agent = (id, name, more) => ({ id, name, provider: "claude", state: "idle", watched: true, ...more });
const roster = (...agents) => ({ projectRoster: { agents } });
const task = (id, number, title, more) => ({ id, number, title, status: "ready", updated_at: "2026-01-01T00:00:00Z", ...more });
const cachedList = (owner, tasks) => ({ project: owner, tasks, columns: null, cached: true });

const build = project("one", "p", "Build", roster(
  agent("a1", "Watched worker"), agent("a2", "Quiet worker", { watched: false }), agent("a3", "Old worker", { ended_at: "2026-01-01T00:00:00Z", state: "ended" }),
));
const twin = project("two", "p", "Build");
const feed = {
  projects: [build, twin],
  workspaces: [workspace("one", "p", "w1", "Inbox panels"), workspace("two", "p", "w2", "Inbox panels")],
  items: [], runs: [],
};

function sourcesOf(more = {}, taskLists = [cachedList(build, [
  task("t1", 23, "Filter panel"), task("t2", 234, "Inbox multi-select"), task("t3", 5, "Closes 234 things", { status: "done" }),
]), { project: twin, tasks: [], columns: null, cached: false }]) {
  const held = { ...feed, ...more };
  return globalSearchSources({
    feed: held, catalog: navigationCatalog(held, { devices }), taskLists, options: { devices, visits: more.visits },
  });
}
const search = (options, sources = sourcesOf()) => searchResults(sources, options);
const names = (results, id) => results.sections.find((section) => section.id === id)?.rows.map((row) => row.name) ?? [];

describe("global search", () => {
  it("offers All first, then a tab per kind", () => {
    expect(SEARCH_TABS.map(({ label }) => label)).toEqual(["All", "Agents", "Tasks", "Projects", "Workspaces"]);
  });

  it("finds agents nobody watches, and ended ones after live ones", () => {
    expect(names(search({ query: "worker", tab: "agents" }), "agents")).toEqual(
      expect.arrayContaining(["Watched worker", "Quiet worker", "Old worker"]),
    );
    const { rows } = search({ query: "worker", tab: "agents" }).sections[0];
    expect(rows.at(-1)).toMatchObject({ name: "Old worker", status: "Ended" });
  });

  it("breaks equal matches by message or comment, ignoring later status changes", () => {
    const ended_at = "2026-01-02T00:00:00Z";
    const message = "2025-12-31T00:00:00Z";
    const owner = project("one", "p", "Build", roster(
      agent("a1", "Worker A", { ended_at }), agent("a2", "Worker B", { ended_at, last_message_at: message }),
    ));
    const held = sourcesOf({ projects: [owner] }, [cachedList(owner, [
      task("t1", 1, "Worker C", { updated_at: ended_at }), task("t2", 2, "Worker D", { last_comment_at: message }),
    ])]);
    const found = search({ query: "worker" }, held);
    expect(names(found, "agents")).toEqual(["Worker B", "Worker A"]);
    expect(names(found, "tasks")).toEqual(["Worker D", "Worker C"]);
  });

  it("finds snoozed work by its text and counts it, though project groups in the Inbox leave it out (#420)", () => {
    const snooze = { until: null };
    const owner = project("one", "p", "Build", roster(agent("a1", "Panel worker", { snooze }), agent("a2", "Panel helper")));
    const held = sourcesOf({ projects: [owner, twin] }, [cachedList(owner, [
      task("t1", 23, "Filter panel", { snooze }), task("t2", 24, "Search panel"), task("t3", 25, "Other work", { snooze }),
    ])]);
    const found = Object.fromEntries(search({ query: "panel" }, held).sections.map(({ id, rows, total }) => [id, { names: rows.map((row) => row.name).sort(), total }]));
    expect(found.agents).toEqual({ names: ["Panel helper", "Panel worker"], total: 2 });
    expect(found.tasks).toEqual({ names: ["Filter panel", "Search panel"], total: 2 });

    const inboxRow = (key, more) => ({ key, kind: "task", projectKey: "one/p", unreadCount: 0, working: false, done: false,
      doneAtMs: null, lastMessageMs: null, ...more });
    const options = { deviceIds: [], projectKeys: [], kinds: [], expanded: new Set(), activeKey: null, now: 0 };
    const status = createInboxGroups().project([inboxRow("t1", { snooze }), inboxRow("t2")], options);
    const grouped = projectInboxGroups(status, [], options);
    expect(grouped.groups["project:one/p"].map((row) => row.key)).toEqual(["t2"]);
    expect(grouped.matchCount).toBe(1);
  });

  it("puts a task's exact number first, then numbers that start with it", () => {
    for (const query of ["#23", "23"]) {
      const { rows } = search({ query, tab: "tasks" }).sections[0];
      expect(rows.slice(0, 2).map((row) => row.number)).toEqual([23, 234]);
    }
    expect(names(search({ query: "#234" }), "tasks")[0]).toBe("Inbox multi-select");
    expect(search({ query: "#999" }).sections).toEqual([]);
  });

  it("keeps one kind per tab, under the same query", () => {
    for (const { id } of SEARCH_TABS.slice(1)) {
      expect(search({ query: "i", tab: id }).sections.map((section) => section.id)).toEqual([id]);
    }
    expect(new Set(search({ query: "inbox" }).sections.map((section) => section.id))).toEqual(new Set(["tasks", "workspaces"]));
  });

  it("tells apart projects and workspaces of the same name by device, and opens each on its own", () => {
    const { rows } = search({ query: "build", tab: "projects" }).sections[0];
    expect(rows.map((row) => [row.device, row.target.deviceId]).sort()).toEqual([["Laptop", "two"], ["Workshop", "one"]]);
    const laptop = search({ query: "inbox laptop", tab: "workspaces" }).sections[0].rows;
    expect(laptop.map((row) => row.target.key)).toEqual(["two/w2"]);
    expect(laptop[0].hash).toContain("two");
  });

  it("carries the device and project of an agent and a task into what it opens", () => {
    const [found] = search({ query: "quiet", tab: "agents" }).sections[0].rows;
    expect(found.target).toMatchObject({ kind: "chat", deviceId: "one", projectId: "p", agentId: "a2" });
    const [held] = search({ query: "#234", tab: "tasks" }).sections[0].rows;
    expect(held.target).toMatchObject({ kind: "task", deviceId: "one", projectId: "p", projectKey: "one/p", taskId: "t2" });
  });

  it("says how many projects' tasks this browser has no copy of", () => {
    for (const tab of ["all", "tasks"]) {
      expect(search({ query: "nothing here", tab }).note).toBe("Tasks in 1 project aren't stored in this browser yet, so they aren't searched.");
    }
    expect(search({ tab: "projects" }).note).toBe("");
    expect(search({}, sourcesOf({}, [cachedList(build, []), cachedList(twin, [])])).note).toBe("");
  });

  it("falls back to loose letters only where nothing matched as written", () => {
    expect(names(search({ query: "fpnl" }), "tasks")).toEqual(["Filter panel"]);
    expect(names(search({ query: "filter" }), "tasks")).toEqual(["Filter panel"]);
  });

  it("shows a few rows of each kind under All until a kind is expanded", () => {
    const many = Array.from({ length: TAB_ROWS + 20 }, (_, index) => task(`m${index}`, 1000 + index, `Migration ${index}`));
    const sources = sourcesOf({}, [cachedList(build, many)]);
    expect(search({ query: "migration" }, sources).sections[0]).toMatchObject({ total: many.length, rows: { length: SECTION_ROWS } });
    expect(search({ query: "migration", expanded: new Set(["tasks"]) }, sources).sections[0].rows).toHaveLength(TAB_ROWS);
    expect(search({ query: "migration", tab: "tasks" }, sources).sections[0].rows).toHaveLength(TAB_ROWS);
  });

  it("starts on what was used last and leaves finished work out until it is asked for", () => {
    const results = search({}, sourcesOf({ visits: [{ kind: "workspace", key: "two/w2", at: 50 }] }));
    expect(results.sections.map((section) => section.id)).toEqual(["agents", "tasks", "projects", "workspaces"]);
    expect(results.sections.at(-1).rows[0].target.key).toBe("two/w2");
    expect(names(results, "agents")).not.toContain("Old worker");
    expect(names(results, "tasks")).not.toContain("Closes 234 things");
  });

  it("finds an archived project, tagged, and nothing inside it", () => {
    const retired = { ...build, name: "Retired", archived_at: 1 };
    const sources = sourcesOf({ projects: [retired, twin] }, [cachedList(retired, [task("t1", 1, "Retired task")])]);
    const results = search({ query: "retired" }, sources);
    expect(results.sections.map((section) => section.id)).toEqual(["projects"]);
    expect(results.sections[0].rows[0].status).toBe("Archived");
    expect(sources.agents).toEqual([]);
  });
});
