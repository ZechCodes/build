// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { navigationCatalog } from "../src/core/navigationModel.js";
import { identityBadgeHtml } from "../src/core/environmentIdentity.js";
import { globalPickerEntries } from "../src/core/navigationPickerRender.js";
import { globalNavigationPicker, reconcilePickerOrder } from "../src/core/navigationPickerModel.js";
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
const sectionKeys = (picker) => picker.sections.map(({ key, destinations }) => [key, destinations.map(row => row.key)]);
function renderedPicker(picker) {
  const list = document.createElement("div");
  list.innerHTML = globalPickerEntries(picker).map(row => row.html).join("");
  return list;
}
beforeEach(async () => { resetNavigationVisits(); await wipeUiRecords(); });

it("opens and browses the same-name project on the correct device with separately named controls", () => {
  const held = catalog();
  const list = renderedPicker(globalNavigationPicker(held));
  const buttons = [...list.querySelectorAll("button[data-navigation-browse-project]")];
  expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual([
    "Browse workspaces in Build · Laptop", "Browse workspaces in Build · Workshop",
  ]);
  expect(buttons.map(button => button.dataset.navigationBrowseProject)).toEqual(["two/p", "one/p"]);
  for (const button of buttons) {
    const option = held.projects.find(group => group.key === button.dataset.navigationBrowseProject).destination;
    const link = button.previousElementSibling;
    expect(button.parentElement.classList.contains("tb-project-row")).toBe(true);
    expect(link.matches("a[data-destination-kind=project]")).toBe(true);
    expect(link.dataset.project).toBe(option.key);
    expect(link.dataset.destination).toBe(option.key);
    expect(link.getAttribute("href")).toBe(option.hash);
    expect(link.textContent).toContain(button.getAttribute("aria-label").split(" · ")[1]);
  }
  expect(list.querySelectorAll("a[data-workspace]")).toHaveLength(0);
});

it("partitions mixed devices into five recent projects and alphabetical remaining projects", () => {
  const nowMs = 100 * 3600_000;
  const projects = ["Zebra", "Alpine", "Bird", "Drift", "Echo", "Crane", "Elm"].map((name, index) =>
    ({ ...project("one", name, name), last_activity_ms: nowMs - index * 3600_000 }));
  const held = navigationCatalog({
    projects: [...projects, project("two", "p", "Breakwater")],
    workspaces: [workspace("two", "p", "w", "Work")],
  });
  const picker = globalNavigationPicker(held, { nowMs, support: { one: true }, visits: [
    { kind: "workspace", key: "two/w", at: nowMs },
    { kind: "project", key: "two/p", at: nowMs },
  ] });
  expect(sectionKeys(picker)).toEqual([
    ["recent", ["two/p", "one/Zebra", "one/Alpine", "one/Bird", "one/Drift"]],
    ["other", ["one/Crane", "one/Echo", "one/Elm"]],
  ]);
  const list = renderedPicker(picker);
  expect(list.querySelector(".tb-jump-section-recent").textContent).toContain("Last 24 hours");
  expect(list.querySelector(".tb-jump-section-other").textContent).toContain("Other projects");
  expect(list.querySelectorAll("a[data-project]")).toHaveLength(8);
});

it("omits empty sections and filters recent activity at the 24 hour boundary", () => {
  const nowMs = 100 * 3600_000;
  const held = navigationCatalog({ projects: [
    { ...project("one", "expired", "Expired"), last_activity_ms: nowMs - 24 * 3600_000 - 1 },
    { ...project("one", "new", "New"), last_activity_ms: nowMs - 24 * 3600_000 },
  ] });
  expect(sectionKeys(globalNavigationPicker(held, { nowMs, support: { one: true } }))).toEqual([
    ["recent", ["one/new"]], ["other", ["one/expired"]],
  ]);
  expect(sectionKeys(globalNavigationPicker(held, { nowMs }))).toEqual([["other", ["one/expired", "one/new"]]]);
  const none = renderedPicker(globalNavigationPicker(held, { query: "zzzzzzzz" }));
  expect(none.querySelector(".tb-none").textContent).toBe("No matching projects or workspaces");
  expect(none.querySelector(".tb-jump-section")).toBeNull();
});

it("keeps route ancestry and aggregate unread on the project row when the current workspace is absent", () => {
  const held = catalog();
  held.projects.find(group => group.key === "one/p").unreadCount = 11;
  const list = renderedPicker(globalNavigationPicker(held, { route: route("finished") }));
  const link = list.querySelector('a[data-project="one/p"]');
  expect(link.textContent).toContain("Current project");
  expect(link.textContent).toContain("11");
  expect(link.hasAttribute("aria-current")).toBe(false);
  expect(list.querySelector('a[data-project="two/p"]').textContent).not.toContain("Current project");
});

it("keeps live search keys, surviving order and revised row labels", () => {
  const state = (rows) => globalPickerEntries(globalNavigationPicker(navigationCatalog({
    projects: [project("one", "p", "Build")],
    workspaces: rows.map(([id, name]) => workspace("one", "p", id, name)),
  }), { query: "release" }));
  const before = state([["z", "Release notes"], ["b", "Release prep"], ["a", "Release ships"]]);
  const next = state([["z", "Release v2"], ["b", "Release prep"], ["c", "Release draft"]]);
  const entries = reconcilePickerOrder(before, next);
  expect(entries.map(row => row.key)).toEqual(["destination:workspace:one/z", "destination:workspace:one/b", "destination:workspace:one/c"]);
  expect(entries[0].html).toContain("Release v2");
});
it("P1 across_projects_two_activations exposes direct destination routes", () => {
  const picker = globalNavigationPicker(catalog());
  expect(picker.groups.flatMap((group) => group.destinations).find((row) => row.key === "two/w").route).toMatchObject({ name: "workspace", deviceId: "two", workspaceId: "w" });
});
it("P2 colliding_devices_and_names searches device and Unicode while retaining context", () => {
  const picker = globalNavigationPicker(catalog(), { query: "Café 文 Laptop" });
  expect(picker.groups.map((group) => group.deviceId)).toEqual(["two"]);
  expect(picker.groups[0].destinations.map((row) => row.key)).toEqual(["two/w"]);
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
it("P5 visit_history_not_quiet_recent merges independent tabs, caps storage and shows five extant shortcuts", async () => {
  const left = mountNavigationVisits({ storage: storage() });
  const right = mountNavigationVisits({ storage: storage() });
  await Promise.all([left.ready, right.ready]);
  await Promise.all([left.visit(route()), right.visit(route("w", "two"))]);
  expect((await readUiRecord(navigationVisitAddress)).value).toHaveLength(2);
  for (let index = 0; index < 25; index++) await left.visit(route(String(index)));
  expect((await readUiRecord(navigationVisitAddress)).value).toHaveLength(20);
  const recent = [...catalog().destinations.map((row, index) => ({ kind: row.kind, key: row.key, at: index })), { kind: "workspace", key: "gone", at: 99 }];
  expect(globalNavigationPicker(catalog(), { visits: recent }).lastVisited).toHaveLength(4);
  expect(globalNavigationPicker(catalog(), { visits: recent, query: "Build" }).lastVisited).toEqual([]);
  const many = navigationCatalog({ ...feed, workspaces: [...feed.workspaces, ...Array.from({ length: 6 }, (_, index) => workspace("one", "p", `extra-${index}`, `Extra ${index}`))] });
  expect(globalNavigationPicker(many, { visits: many.destinations.map((row, at) => ({ kind: row.kind, key: row.key, at })) }).lastVisited).toHaveLength(5);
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


it("environment grouping searches workspace names while default rows go to projects", () => {
  const envFeed = { projects: [{ ...project("one", "p", "Project"), environment_id: "e" }], workspaces: [workspace("one", "p", "w", "Café 文")] };
  const options = { support: { one: true }, environments: [{ id: "e", deviceId: "one", name: "Environment" }], devices: [{ id: "one", name: "Workshop" }] };
  const held = navigationCatalog(envFeed, options);
  expect(globalNavigationPicker(held, options).groups[0].destinations.map(row => row.kind)).toEqual(["project"]);
  const searched = globalNavigationPicker(held, { ...options, query: "Café 文" });
  expect(searched.groups[0].kind).toBe("environment");
  expect(searched.groups[0].destinations.map(row => row.key)).toEqual(["one/w"]);
  expect(searched.lastVisited).toEqual([]);
  const entries = globalPickerEntries(searched);
  expect(entries).toHaveLength(1);
  expect(entries[0].html).toContain(identityBadgeHtml({key:"one/e", name:"Café 文"}, "workspace"));
  expect(renderedPicker(searched).querySelector("a[data-workspace] .md").textContent).toContain("Project");
});

it.each([{}, { support: { two: true } }])("legacy switcher hides archived projects and recent visits until searched (%j)", options => {
  const held = navigationCatalog({ projects: [{ ...project("one", "p", "Retired"), archived_at: 1 }, project("one", "live", "Active")], workspaces: [] });
  const visits = [{ kind: "project", key: "one/p", at: 100 }];
  const picker = globalNavigationPicker(held, { ...options, visits });
  expect(picker.groups.map(group => group.key)).toEqual(["one/live"]);
  expect(picker.lastVisited).toEqual([]);
  expect(picker.legacyLastVisited || []).toEqual([]);
  expect(globalNavigationPicker(held, { ...options, query: "Retired" }).groups[0].key).toBe("one/p");
});

it("environment search finds archived projects with a tag but omits them from the default list", () => {
  const held = navigationCatalog({ projects: [{ ...project("one", "p", "Retired"), environment_id: "e", archived: true }], workspaces: [] });
  const options = { support: { one: true }, environments: [{ id: "e", deviceId: "one", name: "Environment" }] };
  expect(globalNavigationPicker(held, options).groups).toEqual([]);
  expect(globalNavigationPicker(held, { ...options, query: "Retired" }).groups[0].destinations[0].archived).toBe(true);
  expect(renderedPicker(globalNavigationPicker(held, { ...options, query: "Retired" })).querySelector("a[data-project]").textContent).toContain("Archived");
});

it("retains legacy visit data while Jump renders each mixed-device project once", () => {
  const held = navigationCatalog({ projects: [{ ...project("one", "p", "New"), environment_id: "e", last_activity_ms: 100 * 3600_000 }, project("two", "p", "Legacy")],
    workspaces: [workspace("two", "p", "w", "Legacy work")] });
  const visits = [{ kind: "workspace", key: "two/w", at: 1 }, { kind: "project", key: "two/p", at: 3 }, { kind: "project", key: "one/p", at: 4 }];
  const picker = globalNavigationPicker(held, { visits, nowMs: 100 * 3600_000, support: { one: true }, environments: [{ id: "e", deviceId: "one", name: "New environment" }] });
  expect(picker.legacyLastVisited.map(row => `${row.kind}:${row.key}`)).toEqual(["project:two/p", "workspace:two/w"]);
  expect(picker.lastVisited.map(row => row.key)).toEqual(["one/p"]);
  expect(sectionKeys(picker)).toEqual([["recent", ["one/p"]], ["other", ["two/p"]]]);
  expect(globalPickerEntries(picker).filter(row => row.key.startsWith("destination:")).map(row => row.key))
    .toEqual(["destination:project:one/p", "destination:project:two/p"]);
  expect(globalNavigationPicker(held, { support: { one: true }, visits, query: "Legacy" }).legacyLastVisited).toEqual([]);
});

it("qualifies workspace results by parent and device and leaves finished rows out of global search", () => {
  const finished = { ...workspace("one", "p", "finished", "Café 文 finished"), status: "finished" };
  const held = navigationCatalog({ ...feed, workspaces: [...feed.workspaces, finished] }, {
    devices: [{ id: "one", name: "Workshop" }, { id: "two", name: "Laptop" }],
  });
  const picker = globalNavigationPicker(held, { query: "Café 文" });
  const list = renderedPicker(picker);
  expect([...list.querySelectorAll("a[data-workspace]")].map(link => link.dataset.destination)).toEqual(["two/w", "one/w"]);
  expect([...list.querySelectorAll("a[data-workspace] .md")].map(context => context.textContent)).toEqual([
    "Build · Laptop / Workspace", "Build · Workshop / Workspace",
  ]);
  expect(list.querySelector(".tb-jump-section")).toBeNull();
});

it("distinguishes equal project names on one device by environment", () => {
  const held = navigationCatalog({ projects: [
    { ...project("one", "p", "Build"), environment_id: "first" },
    { ...project("one", "q", "Build"), environment_id: "second" },
  ] });
  const picker = globalNavigationPicker(held, { support: { one: true }, environments: [
    { id: "first", deviceId: "one", name: "Work" }, { id: "second", deviceId: "one", name: "Personal" },
  ] });
  const list = renderedPicker(picker);
  expect([...list.querySelectorAll("button[data-navigation-browse-project]")].map(button => button.getAttribute("aria-label")))
    .toEqual(["Browse workspaces in Build · Work", "Browse workspaces in Build · Personal"]);
  expect(list.querySelector("[data-environment-group]")).toBeNull();
});
