// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const device = vi.hoisted(() => ({ online: true, answers: {}, calls: [] }));
vi.mock("../../src/core/deviceContexts.js", async (original) => ({
  ...(await original()),
  canAnswer: () => device.online,
  deviceContextIdentity: () => "1",
  knownDeviceContext: () => ({
    active: () => true,
    rpc: async (method, params) => {
      device.calls.push(method);
      const answer = device.answers[method];
      if (!answer) throw new Error(`no answer for ${method}`);
      return answer(params);
    },
  }),
}));

const place = { deviceId: "device", projectId: "project" };
const ALL = ["project.activity", "project.activity_commits", "project.disk", "project.measure_disk"];
const TODAY = "2026-10-14";
let modules;
let view;
let host;
let onDayChange;

const noonOf = (day) => new Date(`${day}T12:00:00`).toISOString();
const activity = (buckets, sources = [{ id: "s", name: "app", path: "/s", status: "ok", commits: 3, branches: 1 }]) => (params) => ({
  now: new Date().toISOString(), from: params.from, to: params.to, revision: "r1", bucket_minutes: 15, partial: false, total: 3, sources,
  buckets: params.to > noonOf(TODAY) ? buckets : [],
});
const item = (over) => ({
  id: "source:s", kind: "source", name: "app", status: "ok", bytes: 1024 ** 3, measured_at: noonOf("2026-10-14"), unreadable: 0, ...over,
});
const measurement = (over) => ({
  measured_at: noonOf("2026-10-14"), partial: false, drive_unavailable: false, total_bytes: 1024 ** 3, items: [item()], shared: [], ...over,
});
const $ = (selector) => host.querySelector(selector);
const cell = (day) => $(`button[data-day="${day}"]`);
const press = (target, key) => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const settle = (check) => vi.waitFor(check, { timeout: 3000 });

function mount(over = {}) {
  view = modules.mountProjectActivity(host, { ...place, onDayChange, ...over });
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T15:00:00`) });
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(device, {
    online: true, calls: [], answers: {
      "project.activity": activity([{ at: noonOf("2026-10-13"), commits: 2 }, { at: noonOf(TODAY), commits: 1 }]),
      "project.activity_commits": () => ({ revision: "r1", partial: false, next_cursor: null, commits: [{
        hash: "abc123", short: "abc", subject: "Add <shelves>", author: "Ada", authored_at: noonOf(TODAY), source_id: "s", source_path: "/s",
      }] }),
      "project.disk": () => ({ now: "", state: "idle", measurement: null }),
      "project.measure_disk": () => ({ state: "measuring" }),
      "git.show": () => ({ patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n", truncated: false }),
    },
  });
  modules = {
    ...(await import("../../src/views/deviceDashboard/projectActivity.js")),
    ...(await import("../../src/core/deviceMethodSupport.js")),
    ...(await import("../../src/core/projectDetails/records.js")),
    ...(await import("../../src/core/localCache.js")),
  };
  await modules.rememberDeviceMethodSupport("device", ALL);
  host = document.body.appendChild(document.createElement("div"));
  onDayChange = vi.fn();
});

afterEach(() => {
  view?.dispose();
  view = null;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows each day's count with a name a screen reader can say, and as a table", async () => {
  mount();
  await settle(() => expect(cell(TODAY).getAttribute("aria-label")).toMatch(/^1 commit, .*2026/));
  expect(cell("2026-10-12").getAttribute("aria-label")).toMatch(/^No commits, /);
  expect(host.textContent).toContain("3 commits on local branches, on 2 days");
  expect([...host.querySelectorAll(".pa-table tbody td")].map((node) => node.textContent)).toEqual(["1", "2"]);
  expect($(".pa-grid").querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
});

it("moves by keyboard across days, weeks and windows, and never past today", async () => {
  mount();
  await settle(() => expect(cell(TODAY).getAttribute("aria-label")).toMatch(/^1 commit/));
  cell(TODAY).focus();
  press(document.activeElement, "ArrowUp");
  expect(document.activeElement.dataset.day).toBe("2026-10-13");
  press(document.activeElement, "ArrowLeft");
  expect(document.activeElement.dataset.day).toBe("2026-10-06");
  press(document.activeElement, "PageUp");
  expect(document.activeElement.dataset.day).toBe("2026-07-07");
  press(document.activeElement, "PageDown");
  press(document.activeElement, "ArrowRight");
  press(document.activeElement, "ArrowRight");
  expect(document.activeElement.dataset.day).toBe(TODAY);
});

it("opens a day, its commit and its changes, and closes back to the day's cell", async () => {
  mount();
  cell(TODAY).click();
  expect(onDayChange).toHaveBeenLastCalledWith(TODAY);
  expect(document.activeElement).toBe($("[data-day-title]"));
  await settle(() => expect($("[data-commit]").textContent).toContain("Add <shelves>"));
  $("[data-commit]").click();
  await settle(() => expect($(".pa-patch").textContent).toContain("new"));
  $("[data-close-day]").click();
  expect(onDayChange).toHaveBeenLastCalledWith(undefined);
  expect($(".pa-day").childElementCount).toBe(0);
  expect(document.activeElement).toBe(cell(TODAY));
});

it("opens at the day of a link, on the dates that hold it", async () => {
  mount({ day: "2025-03-09" });
  expect($("[data-day-title]").textContent).toContain("2025");
  expect(cell("2025-03-09").parentElement.getAttribute("aria-selected")).toBe("true");
  expect(onDayChange).not.toHaveBeenCalled();
});

it("paints what is cached while the device is away, and says when nothing is", async () => {
  mount();
  await settle(() => expect(host.textContent).toContain("3 commits on local"));
  view.dispose();
  device.online = false;
  device.calls = [];
  mount();
  await settle(() => expect(host.textContent).toContain("3 commits on local"));
  expect(device.calls).toEqual([]);
  view.dispose();
  mount({ projectId: "unread" });
  await settle(() => expect(host.textContent).toContain("No reading yet"));
  expect(cell(TODAY).dataset.shade).toBe("none");
});

it("asks for an update of a bridge without the methods", async () => {
  await modules.rememberDeviceMethodSupport("device", []);
  mount();
  await settle(() => expect(host.textContent).toContain("Update the bridge to see usage."));
  expect(host.textContent).toContain("Update the bridge to see activity.");
  expect($("[data-measure]")).toBeNull();
  expect(device.calls).toEqual([]);
});

it("names sources that are not tracked or not readable", async () => {
  device.answers["project.activity"] = activity([], [
    { id: "s", name: "app", path: "/s", status: "ok", commits: 3, branches: 1 },
    { id: "n", name: "notes", path: "/n", status: "not_tracked", commits: 0, branches: 0 },
    { id: "g", name: "gone", path: "/g", status: "unavailable", commits: 0, branches: 0 },
  ]);
  mount();
  await settle(() => expect($(".pa-sources")?.open).toBe(true));
  expect($(".pa-sources").textContent).toMatch(/notes not tracked.*gone couldn’t be read/s);
});

it("measures only when asked, and shows the size when the walk ends", async () => {
  mount();
  await settle(() => expect(device.calls).toContain("project.disk"));
  expect(device.calls).not.toContain("project.measure_disk");
  expect($("[data-measure]").textContent).toBe("Measure disk usage");
  $("[data-measure]").click();
  $("[data-measure]").click();
  await settle(() => expect(device.calls).toContain("project.measure_disk"));
  expect(device.calls.filter((method) => method === "project.measure_disk")).toHaveLength(1);
  device.answers["project.disk"] = () => ({ now: "", state: "idle", measurement: measurement() });
  await settle(() => expect($(".pa-total").textContent).toMatch(/1(\.0)? ?Gi?B/));
  expect($("[data-measure]").textContent).toBe("Measure again");
});

it("says what is missing from a partial total, and keeps shared storage apart", async () => {
  device.answers["project.disk"] = () => ({ now: "", state: "idle", measurement: measurement({
    partial: true, drive_unavailable: true,
    items: [item(), item({ id: "workspace:w", kind: "workspace", name: "Shelves", status: "drive_unavailable", measured_at: noonOf("2026-10-04") })],
    shared: [{ ...item({ id: "git", kind: "git_data", name: "app history" }), projects: [{ id: "project", name: "Mine" }, { id: "p2", name: "Other" }] }],
  }) });
  mount();
  await settle(() => expect($(".pa-total")?.textContent).toContain("Partial"));
  const [own, shared] = host.querySelectorAll(".pa-sizes");
  expect(own.textContent).toMatch(/Shelves.*Drive unavailable\. Size from 10d/s);
  expect(shared.textContent).toContain("Shared storage, not in the total");
  expect(shared.textContent).toContain("Also used by Other");
  expect(host.textContent).toContain("workspaces on it may be missing");
});

it("says why a measurement did not start", async () => {
  mount();
  await settle(() => expect(device.calls).toContain("project.disk"));
  device.online = false;
  $("[data-measure]").click();
  await settle(() => expect($('[role="alert"]').textContent).toContain("nothing was measured"));
});

it("draws shared storage to the same scale as the project's own", async () => {
  device.answers["project.disk"] = () => ({ now: "", state: "idle", measurement: measurement({
    items: [item({ bytes: 4 * 1024 ** 3 })],
    shared: [{ ...item({ id: "git", kind: "git_data", name: "app history" }), projects: [{ id: "project", name: "Mine" }] }],
  }) });
  mount();
  await settle(() => expect([...host.querySelectorAll(".pa-size-bar i")].map((bar) => bar.style.inlineSize)).toEqual(["100%", "25%"]));
});

const inPart = (buckets) => (params) => ({
  ...activity(buckets, [{ id: "s", name: "app", path: "/s", status: "partial", commits: 1, branches: 1 }])(params), partial: true,
});

it("tells a day without commits from one whose history is incomplete", async () => {
  device.answers["project.activity"] = inPart([{ at: noonOf("2026-10-13"), commits: 2 }]);
  device.answers["project.activity_commits"] = () => ({ revision: "r1", partial: true, next_cursor: null, commits: [] });
  mount();
  await settle(() => expect(cell(TODAY).getAttribute("aria-label")).toMatch(/^No commits found, history incomplete, /));
  expect(cell(TODAY).dataset.shade).toBe("incomplete");
  expect(cell("2026-10-13").getAttribute("aria-label")).toMatch(/^At least 2 commits, /);
  expect($(".pa-legend").textContent).toContain("Incomplete");
  expect($(".pa-table").textContent).toContain("Days not listed may have commits");
  cell(TODAY).click();
  await settle(() => expect($(".pa-day").textContent).toContain("No commits found."));
  expect($(".pa-day").textContent).not.toContain("No commits on this day");
});

it("says so in the table when an incomplete history shows no commits at all", async () => {
  device.answers["project.activity"] = inPart([]);
  mount();
  await settle(() => expect($(".pa-table").textContent).toContain("Days not listed may have commits"));
  expect($(".pa-table").textContent).toContain("No commits found in these dates.");
});

/** Answer for a day like a bridge whose walk finds `walk.found` commits. */
const walked = (walk) => ({ limit, cursor }) => {
  const from = Number(cursor || 0);
  const to = Math.min(walk.found, from + limit);
  const commits = Array.from({ length: to - from }, (_, n) => ({
    hash: `h${from + n}`, short: `h${from + n}`, subject: `Commit ${from + n}`, author: "Ada",
    authored_at: noonOf(TODAY), source_id: "s", source_path: "/s",
  }));
  return { revision: "r1", partial: walk.partial, next_cursor: to < walk.found ? String(to) : null, commits };
};
const rows = () => host.querySelectorAll("button[data-commit]").length;
async function refreshed() {
  const reads = () => device.calls.filter((method) => method === "project.activity_commits").length;
  const before = reads();
  vi.setSystemTime(Date.now() + 61_000);
  document.dispatchEvent(new Event("visibilitychange"));
  await settle(() => expect(reads()).toBeGreaterThan(before));
  await new Promise((resolve) => setTimeout(resolve, 100));
}

it("keeps a second page and its open commit through the minute refresh, then takes the recovered history", async () => {
  const walk = { found: 120, partial: true };
  device.answers["project.activity_commits"] = walked(walk);
  mount({ day: TODAY });
  await settle(() => expect(rows()).toBe(50));
  $("[data-more]").click();
  await settle(() => expect(rows()).toBe(100));
  $('[data-commit="h70"]').click();
  await settle(() => expect($(".pa-patch").textContent).toContain("new"));

  await refreshed();
  expect(rows()).toBe(100);
  expect($('[data-commit="h70"]').getAttribute("aria-expanded")).toBe("true");
  expect($(".pa-patch").textContent).toContain("new");
  expect($(".pa-day").textContent).toContain("commits may be missing");

  walk.partial = false;
  await refreshed();
  await settle(() => expect($(".pa-day").textContent).not.toContain("commits may be missing"));
  expect(rows()).toBe(100);
  expect($(".pa-patch").textContent).toContain("new");
});

it("lets the reader check the end of a long partial day again, with a commit open", async () => {
  const walk = { found: 250, partial: true };
  device.answers["project.activity_commits"] = walked(walk);
  mount({ day: TODAY });
  const offers = (shown, label) => settle(() => expect([rows(), $("[data-more]")?.textContent]).toEqual([shown, label]));
  for (let shown = 50; shown < 250; shown += 50) {
    await offers(shown, "Show more commits");
    $("[data-more]").click();
  }
  await offers(250, "Check for more commits");
  $('[data-commit="h240"]').click();
  await settle(() => expect($(".pa-patch").textContent).toContain("new"));
  const check = () => {
    $("[data-more]").click();
    expect($("[data-more]").disabled).toBe(true);
  };
  check();
  await offers(250, "Check for more commits");

  walk.found = 300;
  await refreshed();
  check();
  await offers(300, "Check for more commits");
  expect($('[data-commit="h240"]').getAttribute("aria-expanded")).toBe("true");
  expect($(".pa-patch").textContent).toContain("new");
});

it("calls a day empty when its whole history was read", async () => {
  device.answers["project.activity"] = activity([]);
  mount();
  await settle(() => expect(cell(TODAY).getAttribute("aria-label")).toMatch(/^No commits, /));
  expect(cell(TODAY).dataset.shade).toBe("0");
  expect($(".pa-legend").textContent).not.toContain("Incomplete");
  expect($(".pa-table").textContent).toContain("No commits in these dates.");
});

it("shows the shared size without naming users of storage in a different space", async () => {
  const { registerSpaceProjects } = await import("../../src/core/spaceView.js");
  registerSpaceProjects("device", [{ id: "project" }, { id: "p2", space_id: "secret" }, { id: "p3" }]);
  device.answers["project.disk"] = () => ({ state: "idle", measurement: measurement({
    shared: [{ ...item({ id: "git", kind: "git_data", name: "app history" }),
      projects: [{ id: "project", name: "Mine" }, { id: "p2", name: "Falcon" }, { id: "p3", name: "Public" }] }],
  }) });
  mount();
  await settle(() => expect(host.textContent).toContain("Public"));
  expect(host.innerHTML).not.toContain("Falcon");
});
