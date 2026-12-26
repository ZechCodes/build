// @vitest-environment jsdom
// A device's dashboard, drawn from the cache: the machine, its work, and the
// features that stand on the page while everything around them repaints.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { trackAppListeners } from "./appListeners.js";
import reading from "../../fixtures/api/device-metrics/partial.json";

vi.mock("../src/api.js", async (original) => ({ ...await original(), fetchDevices: () => new Promise(() => {}) }));

const features = vi.hoisted(() => ({ metricHistory: null, projectActivity: null }));
vi.mock("../src/views/deviceDashboard/sections.js", () => ({ DASHBOARD_FEATURES: features }));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const laptop = { id: "laptop", name: "Laptop", fingerprint: "AABB", status: "offline" };
const overview = (range) => ({ name: "deviceDashboard", id: "laptop", page: "overview", ...(range && { range }) });
const project = (day) => ({ name: "deviceDashboard", id: "laptop", page: "project", project: "p1", ...(day && { day }) });

let App;
let go;
let unmountView;
let writeDeviceMetrics;
let rememberDeviceMethodSupport;
let writeProjects;
let stopListening;
const root = () => document.querySelector(".device-dialog");
const settled = () => new Promise((done) => setTimeout(done, 20));
const titled = (text) => vi.waitFor(() => expect(root()?.querySelector("h1").textContent).toBe(text));
const mounted = (mount, times = 1) => vi.waitFor(() => expect(mount).toHaveBeenCalledTimes(times));
const pasteLink = (hash) => { location.hash = hash; };

function feature() {
  const dispose = vi.fn();
  const mount = vi.fn((host) => {
    host.innerHTML = "<input data-feature>";
    return { dispose };
  });
  return { mount, dispose, options: () => mount.mock.lastCall[1] };
}

beforeEach(async () => {
  stopListening = trackAppListeners();
  vi.resetModules();
  vi.stubGlobal("BroadcastChannel", undefined);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  document.body.className = "";
  document.body.innerHTML = bodyHtml;
  history.replaceState(null, "", "#/inbox");
  Object.assign(features, { metricHistory: null, projectActivity: null });
  const app = await import("../src/app.js");
  ({ App, go, unmountView } = app);
  ({ writeDeviceMetrics } = await import("../src/core/deviceMetrics.js"));
  ({ rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js"));
  const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
  const { deviceProjectsAddress } = await import("../src/core/settingsRecords.js");
  writeProjects = () => writeCached(deviceProjectsAddress("laptop"), [
    { project_id: "p1", name: "Docs", path: "/code/docs", base_branch: "main", isolation_effective: "worktree", is_git: true },
  ]);
  await writeCached(DEVICES_ADDRESS, [laptop]);
  Object.assign(App, { devices: [laptop], gated: false, route: { name: "inbox" } });
  app.initRouter();
  await app.render();
});

afterEach(() => {
  stopListening();
  unmountView();
  vi.unstubAllGlobals();
});

describe("a device's dashboard", () => {
  it("names the device and links to its settings", async () => {
    await go(overview());
    await titled("Laptop");
    expect(root().querySelector("#device-dashboard-settings").getAttribute("href")).toMatch(/^#\/device\/laptop/);
  });

  it("shows a reading cached earlier while the device is away", async () => {
    await writeDeviceMetrics("laptop", reading);
    await go(overview());
    await vi.waitFor(() => expect(root()?.querySelector('[data-reading="cpu"]')).toBeTruthy());
    expect(root().querySelector(".device-reading-age").textContent).toMatch(/ago|just now/i);
  });

  it("says how old a reading is once", async () => {
    await writeDeviceMetrics("laptop", reading, Date.now() - 12 * 60_000);
    await go(overview());
    await vi.waitFor(() => expect(root()?.querySelector('[data-reading="cpu"]')).toBeTruthy());
    expect(root().querySelector(".device-reading-age").textContent).toBe("Last reading 12 min ago");
    expect(root().textContent.match(/min ago/g)).toHaveLength(1);
  });

  it("says no reading has arrived, or that the bridge is too old for one", async () => {
    await go(overview());
    await vi.waitFor(() => expect(root()?.textContent).toContain("No reading yet"));
    await rememberDeviceMethodSupport("laptop", ["tasks.list"]);
    await vi.waitFor(() => expect(root()?.textContent).toContain("Update the bridge to see usage"));
  });

  it("offers nothing that has not been built", async () => {
    await go(project("2026-01-02"));
    await vi.waitFor(() => expect(location.hash).toBe("#/device/laptop/overview"));
    await titled("Laptop");
    for (const section of root().querySelectorAll("section")) expect(section.childElementCount).toBeGreaterThan(0);
    for (const heading of root().querySelectorAll("h1, h2, a")) expect(heading.textContent.trim()).not.toBe("");
    expect(root().querySelector('[href*="range="], [href*="day="]')).toBeNull();
  });

  it("links a project to its ordinary page until projects have a page here", async () => {
    await writeProjects();
    await go(overview());
    await vi.waitFor(() => expect(root()?.querySelector('[data-dashboard-project="p1"]')).toBeTruthy());
    expect(root().querySelector('[data-dashboard-project="p1"]').getAttribute("href")).toMatch(/^#\/device\/laptop\/project\/p1/);
    expect(root().querySelector("a.projsettings").getAttribute("href")).toBe("#/device/laptop/project/p1/settings");
  });

  it("links a project to its page here once projects have one", async () => {
    features.projectActivity = feature().mount;
    await writeProjects();
    await go(overview());
    await vi.waitFor(() => expect(root()?.querySelector('[data-dashboard-project="p1"]')?.getAttribute("href")).toBe("#/device/laptop/projects/p1"));
  });

  it("says how the device is reached", async () => {
    await go(overview());
    await vi.waitFor(() => expect(root()?.querySelector("[data-device-connection]")?.textContent.trim()).toBeTruthy());
  });

  it("offers nothing about a device the account does not have", async () => {
    await go({ ...overview(), id: "gone" });
    const unpaired = () => root()?.querySelector("[data-dashboard-unpaired]");
    await vi.waitFor(() => expect(unpaired()?.hidden).toBe(false));
    expect(root().querySelector("[data-dashboard-body]").hidden).toBe(true);
    expect(root().querySelector(".device-dashboard-nav").hidden).toBe(true);
  });

  it("repaints around a feature without touching it", async () => {
    const history = feature();
    features.metricHistory = history.mount;
    await go(overview());
    await mounted(history.mount);
    const field = root().querySelector("[data-feature]");
    field.value = "kept";
    await writeDeviceMetrics("laptop", reading);
    await vi.waitFor(() => expect(root()?.querySelector('[data-reading="cpu"]')).toBeTruthy());
    expect(root().querySelector("[data-feature]")).toBe(field);
    expect(field.value).toBe("kept");
    expect(history.mount).toHaveBeenCalledTimes(1);
  });

  it("keeps the feature standing when it changes range, and Back mounts the range before", async () => {
    const metric = feature();
    features.metricHistory = metric.mount;
    await go(overview("24h"));
    await mounted(metric.mount);
    metric.options().onRangeChange("7d");
    expect(location.hash).toBe("#/device/laptop/overview?range=7d");
    expect(metric.mount).toHaveBeenCalledTimes(1);
    history.back();
    await vi.waitFor(() => expect(metric.mount).toHaveBeenCalledTimes(2));
    expect(metric.options().range).toBe("24h");
    expect(metric.dispose).toHaveBeenCalledTimes(1);
    history.forward();
    await mounted(metric.mount, 3);
    expect(metric.options().range).toBe("7d");
  });

  it("mounts the range a pasted link names", async () => {
    const metric = feature();
    features.metricHistory = metric.mount;
    await go(overview("24h"));
    await mounted(metric.mount);
    pasteLink("#/device/laptop/overview?range=30d");
    await mounted(metric.mount, 2);
    expect(metric.options().range).toBe("30d");
  });

  it("goes Back and Forward between a project's days, and to the day a pasted link names", async () => {
    const activity = feature();
    features.projectActivity = activity.mount;
    await go(project("2026-01-02"));
    await mounted(activity.mount);
    activity.options().onDayChange("2026-01-03");
    expect(location.hash).toBe("#/device/laptop/projects/p1?day=2026-01-03");
    history.back();
    await mounted(activity.mount, 2);
    expect(activity.options().day).toBe("2026-01-02");
    history.forward();
    await mounted(activity.mount, 3);
    expect(activity.options().day).toBe("2026-01-03");
    pasteLink("#/device/laptop/projects/p1?day=2026-02-01");
    await mounted(activity.mount, 4);
    expect(activity.options().day).toBe("2026-02-01");
  });

  it("opens a project's day, and closing the day drops it from the link", async () => {
    const activity = feature();
    features.projectActivity = activity.mount;
    await go(project("2026-01-02"));
    await mounted(activity.mount);
    expect(activity.options()).toMatchObject({ deviceId: "laptop", projectId: "p1", day: "2026-01-02" });
    activity.options().onDayChange(undefined);
    expect(location.hash).toBe("#/device/laptop/projects/p1");
    expect(activity.dispose).not.toHaveBeenCalled();
  });

  it("stops what it started when the reader leaves", async () => {
    const metric = feature();
    features.metricHistory = metric.mount;
    await go(overview());
    await mounted(metric.mount);
    await go({ name: "account", page: "settings" });
    await settled();
    expect(metric.dispose).toHaveBeenCalledTimes(1);
  });

  it("draws nothing once the reader has left, though the devices were still being read", async () => {
    const { renderDeviceDashboard } = await import("../src/views/deviceDashboard/page.js");
    const host = document.querySelector("#root");
    const page = renderDeviceDashboard(host, { ...overview(), id: "gone" }, { move() {}, features });
    const unpaired = host.querySelector("[data-dashboard-unpaired]");
    page.dispose();
    await settled();
    expect(unpaired.hidden).toBe(true);
  });
});
