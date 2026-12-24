// @vitest-environment jsdom
// The Device dialog over the page the reader was on: what opens and closes it,
// what history it leaves, and that the page under it is never drawn again.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { trackAppListeners } from "./appListeners.js";

vi.mock("../src/api.js", async (original) => ({ ...await original(), fetchDevices: () => new Promise(() => {}) }));

const features = vi.hoisted(() => ({ metricHistory: null, projectActivity: null }));
vi.mock("../src/views/deviceDashboard/sections.js", () => ({ DASHBOARD_FEATURES: features }));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const laptop = { id: "laptop", name: "Laptop", fingerprint: "AABB", status: "offline" };
const OVERVIEW = "#/device/laptop/overview";
const overview = (range) => ({ name: "deviceDashboard", id: "laptop", page: "overview", ...(range && { range }) });
const inbox = { name: "inbox" };

let app;
let stopListening;
let range;
const dialog = () => document.querySelector('[role="dialog"].device-dialog');
const shown = () => vi.waitFor(() => expect(dialog()?.querySelector("h1").textContent).toBe("Laptop"));
const gone = () => vi.waitFor(() => expect(dialog()).toBeNull());
const hashIs = (hash) => vi.waitFor(() => expect(location.hash).toBe(hash));
const settled = () => new Promise((done) => setTimeout(done, 30));
const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const openOverview = async () => {
  app.go(overview(), { trigger: document.querySelector("#opener") });
  await shown();
};

/** Start the app on the link in the address bar, as a load or a reload does. */
async function start() {
  stopListening?.();
  vi.resetModules();
  stopListening = trackAppListeners();
  document.body.innerHTML = bodyHtml;
  app = await import("../src/app.js");
  const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
  await writeCached(DEVICES_ADDRESS, [laptop]);
  Object.assign(app.App, { devices: [laptop], gated: false });
  app.initRouter();
  await app.render();
}

/** Marks the drawn page, so one drawn again in its place is told apart. */
function writeOnPage() {
  document.querySelector("#root").insertAdjacentHTML("beforeend", '<button id="opener">Device</button><textarea id="draft"></textarea>');
  document.querySelector("#draft").value = "half a thought";
}
const expectPageUntouched = () => expect(document.querySelector("#root #draft")?.value).toBe("half a thought");

beforeEach(async () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  range = null;
  features.metricHistory = (host, options) => {
    range = options;
    return { dispose() {} };
  };
  history.replaceState(null, "", "#/inbox");
  await start();
  writeOnPage();
});

afterEach(() => {
  app.unmountView();
  stopListening();
  stopListening = null;
  vi.unstubAllGlobals();
});

describe("opening a device", () => {
  it("stands over the page, which keeps its route and what was written on it", async () => {
    await openOverview();
    expect(location.hash).toBe(OVERVIEW);
    expect(app.App.route).toMatchObject(inbox);
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog().getAttribute("aria-labelledby")).textContent).toBe("Laptop");
    expect(dialog().contains(document.activeElement)).toBe(true);
    expectPageUntouched();
  });

  it("opens from a link too", async () => {
    location.hash = OVERVIEW;
    await shown();
    expectPageUntouched();
    history.back();
    await gone();
    expectPageUntouched();
  });

  it("adds one entry, and none when it is already open", async () => {
    history.pushState(null, "", "#/inbox"); // drops what an earlier test left ahead
    const entries = history.length;
    await openOverview();
    app.go(overview());
    await settled();
    expect(history.length).toBe(entries + 1);
  });
});

describe("closing a device", () => {
  it("leaves Escape and Tab to a sheet standing over it", async () => {
    await openOverview();
    document.querySelector("#scrim").classList.add("show");
    document.querySelector("#sheet").innerHTML = '<input id="field">';
    document.querySelector("#field").focus();
    press("Tab");
    expect(document.activeElement.id).toBe("field");
    press("Escape");
    await settled();
    expect(dialog()).not.toBeNull();
    expect(location.hash).toBe(OVERVIEW);
    document.querySelector("#scrim").classList.remove("show");
    press("Escape");
    await gone();
  });

  it.each([
    ["Escape", () => press("Escape")],
    ["Close", () => dialog().querySelector('button[aria-label="Close"]').click()],
    ["a press beside it", () => dialog().parentElement.click()],
    ["Back", () => history.back()],
    ["a link to the page under it", () => { app.go(inbox); }],
  ])("goes back to the page on %s, with focus on what opened it", async (_way, close) => {
    await openOverview();
    close();
    await gone();
    await hashIs("#/inbox");
    expectPageUntouched();
    expect(document.activeElement.id).toBe("opener");
  });

  it("gives focus back to where a link found it, not to what opened it before", async () => {
    await openOverview();
    press("Escape");
    await gone();
    document.querySelector("#draft").focus();
    location.hash = OVERVIEW;
    await shown();
    history.back();
    await gone();
    expect(document.activeElement.id).toBe("draft");
  });

  it("requires authorization before a guarded navigation closes the dialog", async () => {
    await openOverview();
    const authorize = vi.fn(async () => false);
    const beforeCommit = vi.fn(() => true);
    expect(await app.go(inbox, { authorize, beforeCommit })).toBe(false);
    expect(authorize).toHaveBeenCalledOnce();
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(location.hash).toBe(OVERVIEW);
    expect(dialog()).not.toBeNull();

    authorize.mockImplementation(async (commit) => commit());
    expect(await app.go(inbox, { authorize, beforeCommit })).toBe(true);
    await gone();
    await hashIs("#/inbox");
    expect(beforeCommit).toHaveBeenCalledOnce();
    expectPageUntouched();
  });

  it("leaves in one go after moving between ranges", async () => {
    await openOverview();
    range.onRangeChange("7d");
    range.onRangeChange("30d");
    history.back();
    await hashIs(`${OVERVIEW}?range=7d`);
    await vi.waitFor(() => expect(range.range).toBe("7d"));
    press("Escape");
    await gone();
    await hashIs("#/inbox");
    expectPageUntouched();
  });

  it("never leaves the last one standing beside a new one", async () => {
    // The browser fades a dialog out; hold it there, as a quick Forward finds it.
    const { motionSettled } = await import("../src/core/motion.js");
    let finish;
    const finished = new Promise((done) => { finish = done; });
    Element.prototype.animate = () => ({ finished, cancel() {} });
    onTestFinished(async () => {
      finish();
      await motionSettled();
      delete Element.prototype.animate;
    });
    await openOverview();
    press("Escape");
    await hashIs("#/inbox");
    history.forward();
    await hashIs(OVERVIEW);
    await settled();
    expect(document.querySelectorAll(".device-dialog")).toHaveLength(1);
  });

  it("opens again on Forward", async () => {
    await openOverview();
    history.back();
    await gone();
    history.forward();
    await shown();
    expect(location.hash).toBe(OVERVIEW);
    expectPageUntouched();
  });

  it("leaves when a pasted link names another page", async () => {
    await openOverview();
    location.hash = "#/account/settings";
    await gone();
    expect(app.App.route.name).toBe("account");
  });
});

describe("a link that opens the app on a device", () => {
  it("stands over Inbox, and closing it goes there without leaving the app", async () => {
    history.replaceState(null, "", OVERVIEW);
    await start();
    await shown();
    expect(app.App.route).toMatchObject(inbox);
    const entries = history.length;
    press("Escape");
    await gone();
    expect(location.hash).toBe("#/inbox");
    expect(history.length).toBe(entries);
  });

  it("stands over the page it was opened on after a reload", async () => {
    app.go({ name: "account", page: "settings" });
    await vi.waitFor(() => expect(app.App.route.name).toBe("account"));
    await settled();
    await openOverview();
    await start();
    await shown();
    expect(app.App.route.name).toBe("account");
    press("Escape");
    await gone();
    await hashIs("#/account/settings");
  });
});

describe("a device's settings", () => {
  it("are a page of their own, and Back restores the dialog on the link to them", async () => {
    await openOverview();
    dialog().querySelector("#device-dashboard-settings").click();
    await gone();
    expect(app.App.route.name).toBe("device");
    history.back();
    await shown();
    expect(location.hash).toBe(OVERVIEW);
    expect(app.App.route).toMatchObject(inbox);
    await vi.waitFor(() => expect(document.activeElement.id).toBe("device-dashboard-settings"));
    press("Escape");
    await gone();
    await hashIs("#/inbox");
  });
});

describe("a project's settings", () => {
  it("give focus back to the row's own link, which is drawn after the dialog", async () => {
    const { writeCached } = await import("../src/core/localCache.js");
    const { deviceProjectsAddress } = await import("../src/core/settingsRecords.js");
    await writeCached(deviceProjectsAddress(laptop.id), [{ project_id: "p1", name: "Site", path: "/site", base_branch: "main", is_git: true, sources: [] }]);
    await openOverview();
    const link = await vi.waitFor(() => {
      const found = dialog().querySelector("a.projsettings");
      expect(found).not.toBeNull();
      return found;
    });
    link.click();
    await gone();
    history.back();
    await shown();
    await vi.waitFor(() => expect(document.activeElement.id).toBe(link.id));
    expect(dialog().contains(document.activeElement)).toBe(true);
  });
});

describe("the page under the dialog", () => {
  it("keeps its own link in step without writing over the dialog's", async () => {
    history.replaceState(null, "", "#/account/settings");
    await start();
    writeOnPage();
    await openOverview();
    app.markRoute({ name: "account", page: "settings", section: "devices" });
    expect(location.hash).toBe(OVERVIEW);
    const moved = app.App.route;
    press("Escape");
    await gone();
    const { hashFromRoute } = await import("../src/core/router.js");
    await hashIs(hashFromRoute(moved));
    expectPageUntouched();
  });

  it("takes the dialog away with it when a gate screen replaces it", async () => {
    await openOverview();
    app.unmountView();
    await gone();
  });
});
