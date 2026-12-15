// @vitest-environment jsdom
// #628: real cache announcements move mounted rows and project blocks. Time
// alone also moves a row into Recent; no bridge session or polling is needed.
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "inbox-live-device";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-10-16T12:00:00Z");
const WAIT = { timeout: 5000, interval: 20 };
const address = (kind) => ({ deviceId: DEVICE, entityId: "", kind });
const project = (id, name) => ({ id, project_id: id, name, deviceId: DEVICE, projectKey: `${DEVICE}/${id}` });
const workspace = (id, projectId, startMs, lastMs) => ({ id, project_id: projectId, name: id,
  deviceId: DEVICE, projectKey: `${DEVICE}/${projectId}`, workspaceKey: `${DEVICE}/${id}`,
  status: "ready", session_started_ms: startMs, last_activity_ms: lastMs });
const activeRows = () => [...document.querySelectorAll("#inbox-list .inbox-entry:not(.inbox-project-agent)")]
  .filter((row) => !row.closest(".inbox-recent"));
const activeKeys = () => activeRows().map((row) => row.dataset.key);
const blockKeys = () => [...document.querySelectorAll("#inbox-list .inbox-project")].map((block) => block.dataset.project);
const rowKey = (id) => `workspace:${DEVICE}/${id}`;
const projects = [project("alpha", "Alpha"), project("zulu", "Zulu")];
let modules;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }],
    selectedDeviceId: DEVICE, deviceFilter: null });
  modules = {
    cache: await import("../src/core/localCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    contexts: await import("../src/core/deviceContexts.js"),
  };
  await modules.cache.writeCached(address("projects"), projects);
});

afterEach(() => {
  modules?.inboxView.unmountInboxList();
  modules?.taskFeed.stopFeed();
  modules?.contexts.resetDeviceContexts();
  vi.useRealTimers();
});

async function boot(view, rows, captures = []) {
  await modules.cache.writeCached(address("workspaces"), rows);
  await modules.cache.writeCached(address("feed"), { items: captures, runs: [] });
  modules.inboxView.setInboxView(view);
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(activeRows()).toHaveLength(rows.length + captures.filter((row) => row.kind === "capture").length), WAIT);
}

const capture = (over = {}) => ({ kind: "capture", capture_id: "draft-capture", title: "Keep my draft",
  deviceId: DEVICE, project_id: "zulu", projectKey: `${DEVICE}/zulu`, state: "routed",
  routing: { project_id: "zulu", kind: "branch", target_id: "build/captured" },
  created_at: new Date(NOW).toISOString(), ...over });
const captureRow = () => document.querySelector('[data-key="capture:draft-capture"]');
const branchField = () => captureRow()?.querySelector("[data-reroute-branch]");
async function openBranch(projectId = "zulu") {
  if (!captureRow()?.querySelector(".reroute-menu")) captureRow().querySelector("[data-capture-reroute]").click();
  await vi.waitFor(() => expect(captureRow()?.querySelector(`[data-reroute-branch-open="${projectId}"]`)).not.toBeNull(), WAIT);
  captureRow().querySelector(`[data-reroute-branch-open="${projectId}"]`).click();
  await vi.waitFor(() => expect(branchField()?.dataset.rerouteBranch).toBe(projectId), WAIT);
  return branchField();
}

it.each([true, false])(
  "keeps a capture branch draft when the cutoff remounts it in Projects (focused: %s)", async (focused) => {
    const deadline = NOW + 10_000;
    await boot("projects", [], [capture({ last_activity: new Date(deadline - DAY).toISOString() })]);
    const field = await openBranch();
    field.focus();
    field.value = "build/typed-draft";
    field.setSelectionRange(6, 11);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    if (!focused) field.blur();
    expect(document.activeElement === field).toBe(focused);
    await vi.advanceTimersByTimeAsync(deadline - Date.now());
    if (focused) {
      expect(field.isConnected).toBe(true);
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe("build/typed-draft");
      expect([field.selectionStart, field.selectionEnd]).toEqual([6, 11]);
      field.blur();
      await vi.waitFor(() => expect(field.isConnected).toBe(false), WAIT);
    }
    expect(field.isConnected).toBe(false);
    const scope = `${DEVICE}/zulu`;
    document.querySelector(`[data-recent-toggle="${scope}"]`).click();
    await vi.waitFor(() => expect(branchField()?.value).toBe("build/typed-draft"), WAIT);
    expect(branchField()).not.toBe(field);
    expect(document.activeElement).not.toBe(branchField());
    // Editing a row already in Recent keeps it there on subsequent redraws.
    const quiet = branchField();
    quiet.focus();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(branchField()).toBe(quiet);
    expect(quiet.closest(".inbox-recent")).not.toBeNull();
  },
);

it("keeps destination drafts separate across face and rail remounts", async () => {
  await boot("projects", [], [capture()]);
  const zulu = await openBranch();
  zulu.value = "build/zulu-draft";
  zulu.dispatchEvent(new Event("input", { bubbles: true }));
  const alpha = await openBranch("alpha");
  expect(alpha.value).toBe("");
  alpha.value = "build/alpha-draft";
  alpha.dispatchEvent(new Event("input", { bubbles: true }));
  await openBranch("zulu");
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/zulu-draft"), WAIT);
  modules.inboxView.setInboxView("inbox");
  expect(branchField()).toBeUndefined();
  modules.inboxView.setInboxView("projects");
  expect(branchField().value).toBe("build/zulu-draft");

  // Teardown flushes the last edits into build-ui. A fresh controller restores
  // the saved draft even though the field and all draft observers were removed.
  modules.inboxView.unmountInboxList();
  modules.inboxView.mountInboxList();
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/zulu-draft"), WAIT);
  await openBranch("alpha");
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/alpha-draft"), WAIT);
});

it("keeps a capture's branch draft on its original device", async () => {
  await boot("projects", [], [capture()]);
  const original = await openBranch();
  original.value = "build/original-device";
  original.dispatchEvent(new Event("input", { bubbles: true }));
  const otherDevice = "other-inbox-device";
  const { App } = await import("../src/app.js");
  App.devices.push({ id: otherDevice, name: "Other", status: "online" });
  await modules.cache.writeCached({ ...address("projects"), deviceId: otherDevice },
    projects.map((row) => ({ ...row, deviceId: otherDevice, projectKey: `${otherDevice}/${row.id}` })));
  await modules.cache.writeCached({ ...address("feed"), deviceId: otherDevice }, { items: [capture({
    deviceId: otherDevice, projectKey: `${otherDevice}/zulu`, title: "Other device capture",
  })], runs: [] });
  App.deviceFilter = otherDevice;
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(captureRow()?.textContent).toContain("Other device capture"), WAIT);
  await vi.waitFor(() => expect(branchField()?.value).toBe(""), WAIT);
  branchField().value = "build/other-device";
  branchField().dispatchEvent(new Event("input", { bubbles: true }));
  App.deviceFilter = DEVICE;
  modules.taskFeed.deliverFeed();
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/original-device"), WAIT);
});

it("moves rows and blocks after a cached activity push in Projects", async () => {
  const longer = workspace("longer", "zulu", NOW - 6 * HOUR, NOW - HOUR);
  const shorter = workspace("shorter", "alpha", NOW - 2 * HOUR, NOW - HOUR);
  await boot("projects", [shorter, longer]);
  expect(activeKeys()).toEqual([rowKey("longer"), rowKey("shorter")]);
  expect(blockKeys()).toEqual([`${DEVICE}/zulu`, `${DEVICE}/alpha`]);
  const kept = activeRows().find((row) => row.dataset.key === rowKey("longer"));

  // A new streak begins after a long gap. The existing row must move without
  // any navigation, remount, reconnect, or second cache write.
  await modules.cache.writeCached(address("workspaces"), [shorter,
    { ...longer, session_started_ms: NOW, last_activity_ms: NOW }]);
  await vi.waitFor(() => expect(activeKeys()).toEqual([rowKey("shorter"), rowKey("longer")]), WAIT);
  expect(activeRows().find((row) => row.dataset.key === rowKey("longer"))).toBe(kept);
  expect(blockKeys()).toEqual([`${DEVICE}/alpha`, `${DEVICE}/zulu`]);
});

it("keeps every node when a project agent reorders among workspace rows in Projects", async () => {
  const ownedProject = { ...projects[1], entity_id: "project-run" };
  const early = workspace("early", "zulu", NOW - 6 * HOUR, NOW - HOUR);
  const late = workspace("late", "zulu", NOW - 2 * HOUR, NOW - HOUR);
  const other = workspace("other", "alpha", NOW - 5 * HOUR, NOW - HOUR);
  const conversation = { kind: "branch", run_id: "project-run", project_id: "zulu", deviceId: DEVICE,
    projectKey: ownedProject.projectKey, session_started_ms: NOW - 7 * HOUR, last_activity_ms: NOW,
    agents: [{ id: "pin", topic: "Project conversation", watched: true, unread_count: 2 }] };
  await modules.cache.writeCached(address("projects"), [projects[0], ownedProject]);
  await boot("projects", [early, late, other], [conversation]);
  const agentKey = `project-agent:${ownedProject.projectKey}`;
  const allRows = () => [...document.querySelectorAll("#inbox-list .inbox-entry")];
  const keys = () => allRows().map((row) => row.dataset.key);
  // Alpha's agent was never talked to: the Projects face does not list it (#1215).
  const firstKeys = [agentKey, rowKey("early"), rowKey("late"), rowKey("other")];
  await vi.waitFor(() => expect(keys()).toEqual(firstKeys), WAIT);
  const kept = new Map(allRows().map((row) => [row.dataset.key, row]));
  const keptBlocks = new Map([...document.querySelectorAll(".inbox-project")].map((block) => [block.dataset.project, block]));
  await modules.cache.writeCached(address("workspaces"), [{ ...early, session_started_ms: NOW, last_activity_ms: NOW }, late, other]);
  await modules.cache.writeCached(address("feed"), { items: [{ ...conversation, session_started_ms: NOW - HOUR }], runs: [] });
  const expected = [rowKey("other"), rowKey("late"), agentKey, rowKey("early")];
  await vi.waitFor(() => expect(keys()).toEqual(expected), WAIT);
  for (const row of allRows()) expect(row).toBe(kept.get(row.dataset.key));
  for (const block of document.querySelectorAll(".inbox-project")) expect(block).toBe(keptBlocks.get(block.dataset.project));
  expect(kept.get(agentKey).querySelector(".inbox-status-unread")).not.toBeNull();
});

it("folds at the exact 24h cutoff without another push in Projects", async () => {
  const deadline = NOW + 1000;
  await boot("projects", [workspace("aging", "zulu", deadline - DAY - HOUR, deadline - DAY)]);
  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(activeKeys()).toEqual([rowKey("aging")]);
  await vi.advanceTimersByTimeAsync(1);
  expect(activeKeys()).toEqual([]);
  const recent = document.querySelector('[data-recent-toggle]');
  expect(recent).not.toBeNull();
  expect(recent.closest(".inbox-project").dataset.project).toBe(`${DEVICE}/zulu`);
});

it("moves a mounted project below dated standing work at cutoff and back on new activity", async () => {
  const deadline = NOW + 10_000;
  const [alpha, zulu] = projects;
  const conversation = { kind: "branch", run_id: "alpha-run", project_id: alpha.id, deviceId: DEVICE,
    projectKey: alpha.projectKey, session_started_ms: deadline - DAY - HOUR, last_activity_ms: deadline - DAY };
  const quiet = workspace("quiet", alpha.id, NOW - 2 * DAY, NOW - 2 * DAY);
  await modules.cache.writeCached(address("projects"), [{ ...alpha, entity_id: conversation.run_id }, zulu]);
  await boot("projects", [], [conversation]);
  const busy = workspace("busy", zulu.id, NOW - HOUR, NOW);
  await modules.cache.writeCached(address("workspaces"), [quiet, busy]);

  const list = document.querySelector("#inbox-list");
  const block = (project) => list.querySelector(`[data-project="${project.projectKey}"]`);
  const agentSelector = (project) => `[data-key="project-agent:${project.projectKey}"]`;
  const alphaAgent = agentSelector(alpha);
  await vi.waitFor(() => expect(block(zulu)?.querySelector(`[data-key="${rowKey(busy.id)}"]`)).toBeTruthy(), WAIT);
  await vi.waitFor(() => expect(block(alpha)?.querySelector(alphaAgent)).toBeTruthy(), WAIT);
  const alphaBlock = block(alpha);
  const zuluBlock = block(zulu);
  // Zulu's agent was never talked to, so the Projects face does not list it (#1215).
  expect(zuluBlock.querySelector(agentSelector(zulu))).toBeNull();
  const zuluRow = zuluBlock.querySelector(`[data-key="${rowKey(busy.id)}"]`);
  const recentToggle = () => alphaBlock.querySelector("[data-recent-toggle]");
  await vi.waitFor(() => expect(recentToggle()).not.toBeNull(), WAIT);
  const toggle = recentToggle();
  toggle.click();
  const quietRow = () => alphaBlock.querySelector(`[data-key="${rowKey(quiet.id)}"]`);
  await vi.waitFor(() => expect(quietRow()).not.toBeNull(), WAIT);
  const oldRow = quietRow();
  alphaBlock.querySelector("[data-project-fold]").click();
  await vi.waitFor(() => expect(alphaBlock.classList.contains("inbox-folded")).toBe(true), WAIT);
  const heading = alphaBlock.querySelector(".inbox-project-name");
  heading.focus();
  expect(document.activeElement).toBe(heading);
  list.scrollTop = 37;

  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(blockKeys()).toEqual([alpha.projectKey, zulu.projectKey]);
  expect(alphaBlock.querySelector(".inbox-project-rows").querySelector(alphaAgent)).not.toBeNull();
  expect(toggle.querySelector(".inbox-recent-count").textContent).toBe("1");
  await vi.advanceTimersByTimeAsync(1);
  expect(blockKeys()).toEqual([zulu.projectKey, alpha.projectKey]);
  // Quiet, the agent leaves the block entirely: not a row, not in Recent or its count (#1215).
  expect(alphaBlock.querySelector(alphaAgent)).toBeNull();
  expect(recentToggle()).toBe(toggle);
  expect(toggle.querySelector(".inbox-recent-count").textContent).toBe("1");
  expect(quietRow()).toBe(oldRow);
  expect(alphaBlock.querySelector("[data-project-chat]")).not.toBeNull();
  expect(document.activeElement).toBe(heading);
  expect(list.scrollTop).toBe(37);

  // The anchor stays older than Zulu's, so the order shows the group change.
  const renewed = { ...conversation, last_activity_ms: deadline };
  await modules.cache.writeCached(address("feed"), { items: [renewed], runs: [] });
  await vi.waitFor(() => expect(blockKeys()).toEqual([alpha.projectKey, zulu.projectKey]), WAIT);
  expect(alphaBlock.querySelector(".inbox-project-rows").querySelector(alphaAgent)).not.toBeNull();
  expect(block(alpha)).toBe(alphaBlock);
  expect(block(zulu)).toBe(zuluBlock);
  expect(zuluBlock.querySelector(`[data-key="${rowKey(busy.id)}"]`)).toBe(zuluRow);
  expect(alphaBlock.classList.contains("inbox-folded")).toBe(true);
  expect(recentToggle()).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(quietRow()).toBe(oldRow);
  expect(document.activeElement).toBe(heading);
  expect(list.scrollTop).toBe(37);
});

it("sinks a project whose conversation has no dated activity below dated work, and orders by streak at the cutoff", async () => {
  const deadline = NOW + 10_000;
  const [alpha, zulu] = projects;
  // An old streak start with no activity time: the row stands, but it is no
  // evidence the project is active (#1210).
  const conversation = { kind: "branch", run_id: "alpha-run", project_id: alpha.id, deviceId: DEVICE,
    projectKey: alpha.projectKey, anchor: new Date(NOW - 2 * DAY).toISOString() };
  await modules.cache.writeCached(address("projects"), [{ ...alpha, entity_id: conversation.run_id }, zulu]);
  await boot("projects", [workspace("busy", zulu.id, deadline - DAY - HOUR, deadline - DAY)], [conversation]);
  const list = document.querySelector("#inbox-list");
  const block = (project) => list.querySelector(`[data-project="${project.projectKey}"]`);
  const alphaAgent = `[data-key="project-agent:${alpha.projectKey}"]`;
  await vi.waitFor(() => expect(block(alpha)?.querySelector("[data-project-chat]")).toBeTruthy(), WAIT);
  expect(blockKeys()).toEqual([zulu.projectKey, alpha.projectKey]);
  const [alphaBlock, zuluBlock] = [block(alpha), block(zulu)];
  // Undated, the agent is not listed at all (#1215): Alpha is a bare head.
  expect(alphaBlock.querySelector(alphaAgent)).toBeNull();
  expect(alphaBlock.querySelector(".inbox-recent")).toBeNull();
  const heading = zuluBlock.querySelector(".inbox-project-name");
  heading.focus();

  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(blockKeys()).toEqual([zulu.projectKey, alpha.projectKey]);
  await vi.advanceTimersByTimeAsync(1);
  expect(blockKeys()).toEqual([alpha.projectKey, zulu.projectKey]);
  expect(block(alpha)).toBe(alphaBlock);
  expect(block(zulu)).toBe(zuluBlock);
  expect(document.activeElement).toBe(heading);
});

it("rechecks suspended time when the page becomes visible in Projects", async () => {
  await boot("projects", [workspace("suspended", "zulu", NOW - HOUR, NOW)]);
  vi.setSystemTime(NOW + DAY);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(activeKeys()).toEqual([]);
});

it("reschedules from the newest cached activity and cancels the clock on unmount", async () => {
  const aging = workspace("aging", "zulu", NOW - DAY - HOUR, NOW - DAY + 1000);
  await boot("projects", [aging]);
  await modules.cache.writeCached(address("workspaces"), [{ ...aging, name: "Renewed", last_activity_ms: NOW }]);
  await vi.waitFor(() => expect(activeRows()[0]?.textContent).toContain("Renewed"), WAIT);
  await vi.advanceTimersByTimeAsync(1000);
  expect(activeKeys()).toEqual([rowKey("aging")]);
  const pending = vi.getTimerCount();
  modules.inboxView.unmountInboxList();
  expect(vi.getTimerCount()).toBe(pending - 1);
  vi.setSystemTime(NOW + DAY);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(activeKeys()).toEqual([rowKey("aging")]);
});

it("keeps the block selected when the open project conversation goes quiet (#1215)", async () => {
  const deadline = NOW + 10_000;
  const [alpha, zulu] = projects;
  const conversation = { kind: "branch", run_id: "alpha-run", project_id: alpha.id, deviceId: DEVICE,
    projectKey: alpha.projectKey, session_started_ms: deadline - DAY - HOUR, last_activity_ms: deadline - DAY };
  await modules.cache.writeCached(address("projects"), [{ ...alpha, entity_id: conversation.run_id }, zulu]);
  const { App } = await import("../src/app.js");
  App.route = { name: "project", deviceId: DEVICE, projectId: alpha.id };
  await boot("projects", [workspace("busy", zulu.id, NOW - HOUR, NOW)], [conversation]);
  const alphaBlock = document.querySelector(`[data-project="${alpha.projectKey}"]`);
  const agent = () => alphaBlock.querySelector(`[data-key="project-agent:${alpha.projectKey}"]`);
  await vi.waitFor(() => expect(agent()?.classList.contains("active")).toBe(true), WAIT);
  expect(alphaBlock.classList.contains("active")).toBe(true);
  await vi.advanceTimersByTimeAsync(deadline - Date.now());
  expect(agent()).toBeNull();
  // The block itself stays the selection; its head's Chat goes back in.
  expect(alphaBlock.isConnected).toBe(true);
  expect(alphaBlock.classList.contains("active")).toBe(true);
  expect(alphaBlock.querySelector(".inbox-entry.active")).toBeNull();
});

it("keeps the selected chat visible until five seconds after leaving, across read pushes and returns", async () => {
  const { App } = await import("../src/app.js");
  // The row marked current is the conversation the shell stands, not the
  // page's route alone (#1667): the page's route asks the shell for its chat.
  const shell = await import("../src/core/shell.js");
  const choose = (agent) => {
    App.route = { name: "workspace", workspaceId: "work", projectId: "zulu", deviceId: DEVICE, agent };
    shell.standShell(App.route);
    modules.inboxView.inboxListRouteChanged();
  };
  onTestFinished(() => shell.stopShell());
  const feed = count => ({ items: [{ kind: "branch", entity_id: "run", project_id: "zulu",
    projectKey: DEVICE + "/zulu", deviceId: DEVICE, agents: [{ id: "reader", watched: true, unread_count: count }] }] });
  await modules.cache.writeCached(address("workspaces"), [{ ...workspace("work", "zulu", NOW, NOW), entity_id: "run" }]);
  await modules.cache.writeCached(address("feed"), feed(1));
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  const row = () => document.querySelector("[data-inbox-group=unread] .conversation-row");
  await vi.waitFor(() => expect(row()).not.toBeNull(), WAIT);
  choose("reader");
  expect(row().querySelector("button").getAttribute("aria-current")).toBe("page");
  await modules.cache.writeCached(address("feed"), feed(0));
  await vi.waitFor(() => expect(row().querySelector(".conversation-count")).toBeNull(), WAIT);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(row()).not.toBeNull();
  choose("other");
  await vi.advanceTimersByTimeAsync(4999);
  choose("reader");
  await vi.advanceTimersByTimeAsync(5001);
  expect(row()).not.toBeNull();
  choose("other");
  await vi.advanceTimersByTimeAsync(4999);
  expect(row()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(row()).toBeNull();
  document.querySelector("[data-inbox-group=idle] button").click();
  expect(document.querySelectorAll(".conversation-row")).toHaveLength(1);
});

it("moves a visible message's clock on from Now to minutes without a cache update", async () => {
  const minuteOld = new Date(2026, 9, 17).getTime();
  const last = minuteOld - 60000;
  vi.setSystemTime(minuteOld - 10000);
  await modules.cache.writeCached(address("workspaces"), [{ ...workspace("work", "zulu", NOW, NOW), entity_id: "run" }]);
  await modules.cache.writeCached(address("feed"), { items: [{ kind: "branch", entity_id: "run", project_id: "zulu",
    projectKey: DEVICE + "/zulu", deviceId: DEVICE, agents: [{ id: "reader", watched: true, unread_count: 1, last_message_at: last }] }] });
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  const label = () => document.querySelector("#group-unread time")?.textContent;
  await vi.waitFor(() => expect(label()).toBeDefined(), WAIT);
  expect(label()).toBe("Now");
  await vi.advanceTimersByTimeAsync(minuteOld - Date.now() - 1);
  expect(label()).toBe("Now");
  await vi.advanceTimersByTimeAsync(1);
  expect(label()).toBe("1m");
});
