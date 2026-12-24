// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { navigationCatalog } from "../src/core/navigationModel.js";
import { globalDestinations, reconcilePickerOrder } from "../src/core/navigationPickerModel.js";
import { navigationVisitAddress, mountNavigationVisits, resetNavigationVisits } from "../src/core/navigationVisits.js";
import { readUiRecord, wipeUiRecords } from "../src/core/localUiStore.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const project = (deviceId, id, name) => ({ deviceId, id, name });
const workspace = (deviceId, project_id, id, name) => ({ deviceId, project_id, id, name, status: "ready", directories: [] });
const feed = { projects: [project("one", "p", "Build"), project("two", "p", "Build")], workspaces: [workspace("one", "p", "w", "Café 文"), workspace("two", "p", "w", "Café 文")] };
const catalog = () => navigationCatalog(feed, { devices: [{ id: "one", name: "Workshop" }, { id: "two", name: "Laptop" }] });
const route = (workspaceId = "w", deviceId = "one") => ({ name: "workspace", deviceId, projectId: "p", workspaceId, tab: "files" });
const storage = () => { const held = new Map(); return { getItem: (key) => held.get(key) ?? null, setItem: (key, value) => held.set(key, value), removeItem: (key) => held.delete(key) }; };
const keyed = (rows) => new Map(rows.map(row => [row.key, row]));
beforeEach(async () => { resetNavigationVisits(); await wipeUiRecords(); });

it("lists every project and workspace on every device with its own route", () => {
  const { projects, workspaces } = globalDestinations(catalog());
  expect(projects.map(row => row.key).sort()).toEqual(["one/p", "two/p"]);
  expect(keyed(projects).get("two/p").route).toMatchObject({ name: "project", deviceId: "two", projectId: "p" });
  expect(keyed(workspaces).get("two/w").route).toMatchObject({ name: "workspace", deviceId: "two", workspaceId: "w" });
});

it("tells projects of one name apart by device, on their workspaces too", () => {
  const { projects, workspaces } = globalDestinations(catalog());
  expect(keyed(projects).get("one/p")).toMatchObject({ shownDevice: "Workshop", projectContext: "" });
  expect(keyed(projects).get("two/p")).toMatchObject({ shownDevice: "Laptop", projectContext: "" });
  expect(keyed(workspaces).get("two/w")).toMatchObject({ projectName: "Build", shownDevice: "Laptop" });
});

it("tells projects of one name on one device apart by environment", () => {
  const held = navigationCatalog({ projects: [
    { ...project("one", "p", "Build"), environment_id: "first" },
    { ...project("one", "q", "Build"), environment_id: "second" },
  ] });
  const { projects } = globalDestinations(held, { support: { one: true }, environments: [
    { id: "first", deviceId: "one", name: "Work" }, { id: "second", deviceId: "one", name: "Personal" },
  ] });
  expect(keyed(projects).get("one/p").projectContext).toBe("Work");
  expect(keyed(projects).get("one/q").projectContext).toBe("Personal");
});

it("leaves finished workspaces out and marks archived projects with their workspaces", () => {
  const finished = { ...workspace("one", "p", "finished", "Done work"), status: "finished" };
  const archived = { ...project("one", "old", "Retired"), archived_at: 1 };
  const held = navigationCatalog({
    projects: [...feed.projects, archived],
    workspaces: [...feed.workspaces, finished, workspace("one", "old", "kept", "Kept work")],
  });
  const { projects, workspaces } = globalDestinations(held);
  expect(keyed(workspaces).has("one/finished")).toBe(false);
  expect(keyed(projects).get("one/old").archived).toBe(true);
  expect(keyed(projects).get("one/p").archived).toBe(false);
  expect(keyed(workspaces).get("one/kept").archived).toBe(true);
});

it("marks the project of a route whose workspace the catalog no longer holds", () => {
  const held = catalog();
  held.projects.find(group => group.key === "one/p").unreadCount = 11;
  const { projects } = globalDestinations(held, { route: route("finished") });
  expect(keyed(projects).get("one/p")).toMatchObject({ currentProject: true, unreadCount: 11 });
  expect(keyed(projects).get("two/p").currentProject).toBe(false);
});

it("dates a project by the latest of its activity, its visits and its workspaces", () => {
  const nowMs = 100 * 3600_000;
  const held = navigationCatalog({
    projects: [{ ...project("one", "p", "New"), last_activity_ms: nowMs }, project("two", "p", "Legacy")],
    workspaces: [workspace("two", "p", "w", "Work")],
  });
  const visits = [{ kind: "workspace", key: "two/w", at: nowMs - 5 }, { kind: "project", key: "two/p", at: 3 }];
  const { projects } = globalDestinations(held, { support: { one: true }, visits });
  expect(keyed(projects).get("one/p").at).toBe(nowMs);
  expect(keyed(projects).get("two/p").at).toBe(nowMs - 5);
});

it("P3 cache_tick_preserves_input freezes old rows and appends arrivals", () => {
  const rows = (keys) => keys.map((key) => ({ key }));
  expect(reconcilePickerOrder(rows(["b", "a"]), rows(["a", "c", "b"])).map((row) => row.key)).toEqual(["b", "a", "c"]);
  expect(reconcilePickerOrder(rows(["b", "a"]), rows(["a"])).map((row) => row.key)).toEqual(["a"]);
});
it("P3 cache_tick_preserves_input appends arrivals inside their original project context", () => {
  const row = (key, groupKey) => ({ key, groupKey });
  const before = [row("A", "A"), row("a", "A"), row("B", "B"), row("b", "B")];
  const next = [row("A", "A"), row("new", "A"), row("a", "A"), row("B", "B"), row("b", "B")];
  expect(reconcilePickerOrder(before, next).map((entry) => entry.key)).toEqual(["A", "a", "new", "B", "b"]);
});
it("P5 visit_history_not_quiet_recent records destination transitions, reload, Back and task hosts", async () => {
  const session = storage();
  let clock = 10;
  let visits = mountNavigationVisits({ storage: session, now: () => ++clock });
  await visits.ready;
  await visits.visit(route());
  const first = (await readUiRecord(navigationVisitAddress)).value;
  await visits.visit({ ...route(), tab: "tasks", taskId: "t" });
  expect((await readUiRecord(navigationVisitAddress)).value).toEqual(first);
  await visits.dispose();
  visits = mountNavigationVisits({ storage: session, now: () => ++clock });
  await visits.ready; await visits.visit(route());
  expect((await readUiRecord(navigationVisitAddress)).value).toEqual(first);
  await visits.visit(route("w", "two")); await visits.visit(route());
  const returned = (await readUiRecord(navigationVisitAddress)).value;
  await visits.visit({ name: "branch", deviceId: "one", projectId: "p", branch: "feature" });
  expect((await readUiRecord(navigationVisitAddress)).value).toEqual(returned);
  await visits.visit(route());
  expect((await readUiRecord(navigationVisitAddress)).value[0].at).toBeGreaterThan(returned[0].at);
  await visits.visit({ name: "trackerTask", deviceId: "one", projectId: "p", taskId: "t" });
  expect((await readUiRecord(navigationVisitAddress)).value.map((row) => row.kind + ":" + row.key)).toEqual(["project:one/p", "workspace:one/w", "workspace:two/w"]);
  await visits.dispose();
});
it("P5 visit_history_not_quiet_recent merges independent tabs and caps storage", async () => {
  const left = mountNavigationVisits({ storage: storage() });
  const right = mountNavigationVisits({ storage: storage() });
  await Promise.all([left.ready, right.ready]);
  await Promise.all([left.visit(route()), right.visit(route("w", "two"))]);
  expect((await readUiRecord(navigationVisitAddress)).value).toHaveLength(2);
  for (let index = 0; index < 25; index++) await left.visit(route(String(index)));
  expect((await readUiRecord(navigationVisitAddress)).value).toHaveLength(20);
  await Promise.all([left.dispose(), right.dispose()]);
});
it("P5 visit_history_not_quiet_recent retains newer visit times when another tab commits an older visit", async () => {
  const newer = mountNavigationVisits({ storage: storage(), now: () => 20 });
  const older = mountNavigationVisits({ storage: storage(), now: () => 10 });
  await Promise.all([newer.ready, older.ready]);
  await newer.visit(route()); await older.visit(route());
  expect((await readUiRecord(navigationVisitAddress)).value[0].at).toBe(20);
  await Promise.all([newer.dispose(), older.dispose()]);
});
it("P5 visit_history_not_quiet_recent counts a new tab with cloned session storage while suppressing reload", async () => {
  const originalStorage = storage();
  const original = mountNavigationVisits({ storage: originalStorage, now: () => 10 });
  await original.ready; await original.visit(route()); await original.dispose();
  const clonedStorage = storage();
  clonedStorage.setItem("build.navigation.previous", originalStorage.getItem("build.navigation.previous"));
  const newTab = mountNavigationVisits({ storage: clonedStorage, now: () => 20, firstMount: true, navigationType: "navigate" });
  await newTab.ready; await newTab.visit(route()); await newTab.dispose();
  expect((await readUiRecord(navigationVisitAddress)).value[0].at).toBe(20);
  const reloaded = mountNavigationVisits({ storage: clonedStorage, now: () => 30, firstMount: true, navigationType: "reload" });
  await reloaded.ready; await reloaded.visit(route()); await reloaded.dispose();
  expect((await readUiRecord(navigationVisitAddress)).value[0].at).toBe(20);
});
it("P5 visit_history_not_quiet_recent reset clears tab history and fences pending old-account writes", async () => {
  const session = storage();
  const visits = mountNavigationVisits({ storage: session });
  await visits.ready;
  const pending = visits.visit(route());
  resetNavigationVisits(); await wipeUiRecords(); await pending;
  expect(await readUiRecord(navigationVisitAddress)).toBeUndefined();
  await visits.dispose();
  const next = mountNavigationVisits({ storage: session }); await next.ready; await next.visit(route());
  expect((await readUiRecord(navigationVisitAddress)).value).toHaveLength(1);
  await next.dispose();
});
