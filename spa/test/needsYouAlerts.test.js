// @vitest-environment jsdom
// Needs you on a bridge that keeps alerts (#425): every open alert the user
// holds, whatever its task's state, and nothing else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberAlertSupport, writeAlerts } from "../src/core/alertCache.js";
import { takeWantedAlert, installAlertLinks } from "../src/core/alertWanted.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";
import { alertOf } from "./alertsFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";

const call = vi.hoisted(() => vi.fn());
vi.mock("../src/core/inboxDevices.js", async (original) => ({ ...await original(), deviceCall: () => call }));
const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");

const at = (minute) => new Date(Date.UTC(2026, 11, 23, 9, minute)).toISOString();
const onTask = (number, fields = {}) => alertOf({
  source: { kind: "task", task_id: `task-${number}`, number, comment_id: `tc-${number}` },
  place: { project_id: "proj-1", workspace_id: "ws-1", task_ids: [`task-${number}`] }, title: `Task ${number}`, ...fields,
});
const detached = (fields = {}) => alertOf({
  id: "al-detached", place: { project_id: "proj-1" }, title: "Migration helper", text: "Keep the old table?",
  created_at: at(30), detached: { body: "Keep the old table?\n\nKeeping it **costs 2 GB**." }, selection: "single",
  options: [{ id: "keep", label: "Keep it" }, { id: "drop", label: "Drop it" }], ...fields,
});
const task = (number, fields = {}) => wireTask({ id: `task-${number}`, number, title: `Task ${number}`, project_id: "proj-1", ...fields });

let devices = 0;
let deviceId, host, pane, stopLinks;
const rows = () => [...host.querySelectorAll(".task-dashboard-row")];
const titles = () => rows().map((row) => row.querySelector(".task-dashboard-title").textContent);
const settled = (check) => vi.waitFor(check, { timeout: 3000 });

async function open(alerts, { tasks = [], supported = true, ...options } = {}) {
  await rememberAlertSupport(deviceId, { alerts: { v1: supported } });
  await writeAlerts(deviceId, alerts);
  await writeTasksRecord(deviceId, "proj-1", { tasks, columns: columns() });
  pane = mountTasksPane(host, {
    projectId: "proj-1", projectName: "Build", deviceId, projectKey: `${deviceId}|proj-1`,
    callRpc: async (method) => (method === "tasks.list" ? { tasks } : method === "tasks.columns" ? { columns: columns() } : {}),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ projects: [], workspaces: [], items: [] }), view: "dashboard", navigate: vi.fn(), ...options,
  });
  await settled(() => expect(host.querySelector("[data-dashboard-tab]")).toBeTruthy());
}

beforeEach(() => {
  deviceId = `needs-you-${++devices}`;
  document.body.innerHTML = '<div id="host"></div>';
  host = document.querySelector("#host");
  stopLinks = installAlertLinks(document);
  call.mockReset();
});
afterEach(() => { pane?.dispose(); stopLinks(); });

describe("Needs you", () => {
  it("lists questions, then updates, newest first, on unfollowed and finished tasks too", async () => {
    await open([
      onTask(1, { kind: "update", created_at: at(50) }), onTask(2, { created_at: at(10) }), onTask(3, { created_at: at(20) }),
      onTask(4, { holder: { kind: "agent", agent_id: "owner" } }), onTask(5, { state: "answered" }),
      onTask(6, { place: { project_id: "proj-2", task_ids: ["task-6"] } }),
    ], { tasks: [task(2, { status: "done", watched: false })] });
    await settled(() => expect(titles()).toEqual(["#3 Task 3", "#2 Task 2", "#1 Task 1"]));
    expect(rows().map((row) => row.querySelector(".alert-mark").getAttribute("aria-label"))).toEqual(["Question", "Question", "Update"]);
    expect(host.querySelector('[data-dashboard-tab="needsYou"] .task-dashboard-count').textContent).toBe("3");
  });

  it("marks the line of each row that holds its alert's words", async () => {
    const alerts = [onTask(1, { created_at: at(10) }), detached()];
    await open(alerts);
    await settled(() => expect(rows()).toHaveLength(2));
    const lines = [...host.querySelectorAll(".task-dashboard-link [data-draws-alert]")];
    expect(lines.map((line) => [line.dataset.drawsAlert, line.textContent]).sort())
      .toEqual([["al-detached", "Keep the old table?"], [alerts[0].id, "Which one?"]].sort());
    expect(rows().some((row) => row.matches("[data-draws-alert]"))).toBe(false);
  });

  it("lists an agent's alert as soon as the user holds it, and not before", async () => {
    const alert = onTask(1, { holder: { kind: "agent", agent_id: "owner" } });
    await open([alert, onTask(2)]);
    await settled(() => expect(titles()).toEqual(["#2 Task 2"]));
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 100, holder: { kind: "user" } }]);
    await settled(() => expect(titles().sort()).toEqual(["#1 Task 1", "#2 Task 2"]));
  });

  it("previews an alert's words without their markdown marks", async () => {
    await open([onTask(8, { text: "**Zech: a check.** See [the page](https://example.com/a)" })]);
    await settled(() => expect(host.querySelector(".task-dashboard-detail").textContent).toBe("Zech: a check. See the page"));
  });

  it("holds nothing but alerts", async () => {
    await open([], { tasks: [task(1, { has_unread_mentions: true, has_pending_asks: true, watched: true, assignee: { kind: "user" } })] });
    await settled(() => expect(host.textContent).toContain("Nothing needs your look right now."));
    expect(rows()).toHaveLength(0);
  });

  it("keeps today's reasons on a bridge without alerts", async () => {
    await open([], { supported: false, tasks: [task(1, { has_pending_asks: true, watched: true, status: "in_progress" })] });
    await settled(() => expect(titles()).toEqual(["Task 1"]));
  });

  it("opens the comment that raised it, with the panel on that alert", async () => {
    const alert = onTask(7);
    await open([alert]);
    await settled(() => expect(rows()).toHaveLength(1));
    const link = rows()[0].querySelector("a");
    expect(link.getAttribute("href")).toContain("tc-7");
    expect(JSON.parse(link.dataset.landsOn).target).toMatchObject({ kind: "task", commentId: "tc-7" });
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(takeWantedAlert(deviceId, () => true)).toBe(alert.id);
    expect(rows()).toHaveLength(1);
  });

  it("keeps to the workspace it stands in", async () => {
    await open([onTask(1), onTask(2, { place: { project_id: "proj-1", workspace_id: "ws-2", task_ids: ["task-2"] } })],
      { workspaceId: "ws-1", only: () => true });
    await settled(() => expect(titles()).toEqual(["#1 Task 1"]));
  });

  it("reads and answers an alert whose thread is gone in its own row", async () => {
    const alert = detached();
    await open([alert, onTask(1, { created_at: at(1) })]);
    await settled(() => expect(rows()).toHaveLength(2));
    const row = rows()[0];
    const button = row.querySelector("[data-alert-expand]");
    const card = row.querySelector("[data-alert-card]");
    expect([button.getAttribute("aria-expanded"), card.hidden]).toEqual(["false", true]);
    button.click();
    expect([button.getAttribute("aria-expanded"), card.hidden]).toEqual(["true", false]);
    expect(card.querySelector("strong").textContent).toBe("costs 2 GB");

    card.querySelector('input[value="keep"]').click();
    await writeAlerts(deviceId, [onTask(9, { created_at: at(59) })]);
    await settled(() => expect(rows()).toHaveLength(3));
    expect(card.isConnected && !card.hidden && card.querySelector('input[value="keep"]').checked).toBe(true);

    call.mockResolvedValue({ applied: true, alert: { ...alert, revision: alert.revision + 100, state: "answered",
      resolution: { by: { kind: "user" }, at: at(59), option_ids: ["keep"] } } });
    card.querySelector("[data-alert-send]").click();
    await settled(() => expect(titles()).not.toContain("Migration helper"));
    expect(call).toHaveBeenCalledWith("alerts.answer", expect.objectContaining({ alert_id: "al-detached", option_ids: ["keep"] }));
  });

  it("says who answered first, and keeps the row until the reader is done", async () => {
    const alert = detached();
    await open([alert]);
    await settled(() => expect(rows()).toHaveLength(1));
    rows()[0].querySelector("[data-alert-expand]").click();
    rows()[0].querySelector('input[value="keep"]').click();
    call.mockResolvedValue({ applied: false, alert: { ...alert, revision: alert.revision + 100, state: "answered",
      resolution: { by: { kind: "user" }, at: at(59), option_ids: ["drop"] } } });
    rows()[0].querySelector("[data-alert-send]").click();
    await settled(() => expect(rows()[0]?.querySelector("[data-alert-ending]").textContent).toContain("Drop it"));
    rows()[0].querySelector("[data-alert-done]").click();
    await settled(() => expect(rows()).toHaveLength(0));
  });
});
