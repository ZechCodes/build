// @vitest-environment jsdom
// The App settings page: one category at a time, a link for each, a search over
// all of them, and the way back to the page that was left.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { trackAppListeners } from "./appListeners.js";
import { downloadsPayload } from "./downloadsFixture.js";

vi.mock("../src/api.js", async (original) => ({
  ...await original(),
  fetchDevices: () => new Promise(() => {}),
  fetchDownloads: async () => downloadsPayload(),
}));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const laptop = { id: "laptop", name: "Laptop", fingerprint: "AABB", status: "offline" };

let App;
let go;
let initRouter;
const root = () => document.querySelector("#root");
const find = (selector) => root().querySelector(selector);
const heading = () => find("#app-settings-heading")?.textContent;
const settings = (section) => ({ name: "account", page: "settings", ...(section && { section }) });
const settled = () => new Promise((done) => setTimeout(done, 20));

async function visit(route) {
  await go(route);
  await settled();
}

async function search(text) {
  const field = find("#app-settings-search");
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return field;
}

let stopListening;
let stopRouter;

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
  ({ App, go, initRouter } = await import("../src/app.js"));
  const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
  await writeCached(DEVICES_ADDRESS, [laptop]);
  Object.assign(App, { devices: [laptop], gated: false, route: { name: "inbox" } });
  stopRouter = initRouter();
});

afterEach(() => {
  stopRouter();
  stopListening();
  App.viewDispose?.();
  App.viewDispose = null;
  App.poll?.dispose?.();
  App.poll = null;
  vi.unstubAllGlobals();
});

describe("the App settings page", () => {
  it("shows one category, marks its link and says what it applies to", async () => {
    await visit(settings("appearance"));
    expect(heading()).toBe("Appearance");
    expect(find("#themepick")).toBeTruthy();
    expect(find("#pushtoggle")).toBeNull();
    expect([...root().querySelectorAll('[data-settings-categories] [aria-current="page"]')].map((link) => link.textContent)).toEqual(["Appearance"]);
    expect(find(".app-settings-scope").textContent).toMatch(/^Applies to: \S/);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("links to every category and mounts each one", async () => {
    await visit(settings());
    const links = [...root().querySelectorAll("[data-settings-section]:not([hidden])")];
    expect(links).toHaveLength(11);
    for (const { dataset: { settingsSection }, hash, textContent } of links.map((link) => ({ dataset: { ...link.dataset }, hash: link.hash, textContent: link.textContent }))) {
      expect(hash).toBe(`#/account/settings/${settingsSection}`);
      await visit(settings(settingsSection));
      expect([settingsSection, heading()]).toEqual([settingsSection, textContent]);
      expect(find("[data-settings-content]").children.length).toBeGreaterThan(0);
      expect(find("[data-settings-content] > [role=alert]")).toBeNull();
      expect(root().querySelectorAll("h1").length).toBe(2);
    }
  });

  it("finds Insights only when supported and distinguishes zero, stale and missing estimates", async () => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee">');
    const updated = "2026-12-31T22:45:00Z";
    const turn = { month: "2026-12", egress_bytes: 0, updated_at: updated, status: "available", reset_at: "2027-01-01T00:00:00Z" };
    const data = {
      plan: { name: "Team <test>", invite_preview: false, turn_limit_bytes: 20e9, tunnel_limit: 1 },
      turn, tunnels: { count: 2, device_ids: ["laptop", "retired"], updated_at: updated },
      history: [turn, { ...turn, month: "2026-11", egress_bytes: 500e6, status: "stale" }],
    };
    const api = vi.fn(async () => Response.json(data));
    vi.stubGlobal("fetch", api);
    try {
      await visit(settings());
      await search("turn usage");
      const result = () => find("#app-settings-results a");
      await vi.waitFor(() => expect(result()?.hash).toBe("#/account/settings/insights"));
      result().click();
      const detail = () => find(".usage-insights")?.textContent;
      await vi.waitFor(() => expect(detail()).toContain("Team <test>"));
      expect(detail()).not.toMatch(/invite-only alpha|invite preview|free/i);
      expect(find(".usage-insights [role=note]")).toBeNull();
      expect(detail()).toContain("0 B of 20 GB");
      expect(detail()).toContain("2 of 1");
      expect(detail()).toContain("Over limit");
      expect(detail()).toContain("Laptop");
      expect(detail()).toMatch(/retired/i);
      expect(detail()).toContain("Jan 1, 2027");
      expect(detail()).toContain("22:45");
      expect(detail()).toContain("Nov 2026");
      expect(detail()).toContain("500 MB");
      expect(detail()).toMatch(/out of date/i);
      expect(detail()).toMatch(/estimat/i);
      expect(detail()).toMatch(/direct WebRTC/i);
      expect(detail()).toMatch(/your own connections/i);
      const { cacheRenamedDevice } = await import("../src/devices.js");
      await cacheRenamedDevice(laptop.id, "Office <desktop>");
      expect(detail()).toContain("Office <desktop>");
      expect(find(".usage-insights desktop")).toBeNull();
      const { refreshAccountUsage } = await import("../src/core/accountUsage.js");
      api.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await refreshAccountUsage();
      await vi.waitFor(() => expect(detail()).toContain("Current usage unavailable"));
      expect(detail()).toContain("Team <test>");
      data.turn = { ...turn, status: "unavailable", egress_bytes: null, updated_at: null };
      await refreshAccountUsage();
      await vi.waitFor(() => expect(detail()).toContain("Unavailable · Limit 20 GB"));
      expect(detail()).not.toContain("Current usage unavailable");
      expect(detail()).not.toContain("0 B of");
      expect(detail()).toContain("Office <desktop>");
      api.mockImplementation(async () => new Response(null, { status: 404 }));
      await refreshAccountUsage();
      await vi.waitFor(() => expect(heading()).toBe("Account"));
      await search("insights");
      expect(result()).toBeNull();
      expect(find('[data-settings-section="insights"]:not([hidden])')).toBeNull();
    } finally {
      document.querySelector('meta[name="build-account-id"]').remove();
    }
  });

  it("opens the category an old account link names", async () => {
    await visit({ name: "account", page: "devices" });
    expect(heading()).toBe("Devices & keys");
    expect(location.hash).toBe("#/account/devices");
  });

  it("links to each device's own settings, offline ones too", async () => {
    await visit(settings());
    expect(find('[data-settings-device="laptop"]').getAttribute("href")).toMatch(/^#\/device\/laptop/);
    expect(find('[data-settings-device="laptop"]').textContent).toContain("offline");
  });

  it("opens the dropdown with the keyboard, walks it and shuts it on Escape", async () => {
    await visit(settings());
    const button = find("#app-settings-choice");
    const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    button.focus();
    press("ArrowDown");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(find('[data-settings-scope="app"]'));
    press("ArrowDown");
    expect(document.activeElement).toBe(find('[data-settings-device="laptop"]'));
    press("Home");
    expect(document.activeElement).toBe(find('[data-settings-scope="app"]'));
    press("Escape");
    expect(find("[data-settings-scopes]").hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("shuts the dropdown on a press outside it", async () => {
    await visit(settings());
    find("#app-settings-choice").click();
    find("[data-settings-scopes]").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(find("[data-settings-scopes]").hidden).toBe(false);
    find("#app-settings-search").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(find("[data-settings-scopes]").hidden).toBe(true);
  });

  it("keeps the category when App is chosen again", async () => {
    await visit(settings("appearance"));
    find("#app-settings-choice").click();
    find('[data-settings-scope="app"]').click();
    await settled();
    expect(heading()).toBe("Appearance");
  });

  it("stays, dropdown shut, when unsaved changes hold the page", async () => {
    await visit(settings("appearance"));
    App.routeLeaveGuard = async () => false;
    find("#app-settings-choice").click();
    find('[data-settings-device="laptop"]').click();
    await settled();
    expect(heading()).toBe("Appearance");
    expect(find("[data-settings-scopes]").hidden).toBe(true);
    App.routeLeaveGuard = null;
  });

  it("names the search by its placeholder, with no label drawn", async () => {
    await visit(settings());
    const field = find("#app-settings-search");
    expect(field.placeholder).toBe("Search App settings");
    expect(field.getAttribute("aria-label")).toBe("Search App settings");
    expect(find("[role=search] label")).toBeNull();
  });

  it("opens with no devices", async () => {
    App.devices = [];
    const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
    await writeCached(DEVICES_ADDRESS, []);
    await visit(settings("devices"));
    expect(find("[data-settings-scopes]").textContent).toContain("No paired devices");
    expect(find("#adddev")).toBeTruthy();
  });
});

describe("App settings search", () => {
  it("lists what matches in place of the categories, and puts them back when cleared", async () => {
    await visit(settings());
    const field = await search("dark");
    expect(find("[data-settings-categories]").hidden).toBe(true);
    expect([...root().querySelectorAll("[data-setting-result]")].map((link) => link.textContent)).toEqual(["AppearanceApp › Appearance"]);
    expect(find("#app-settings-results [role=status]").textContent).toBe("1 setting found");
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(field.value).toBe("");
    expect(find("[data-settings-categories]").hidden).toBe(false);
  });

  it("says when nothing matches", async () => {
    await visit(settings());
    await search("zzz");
    expect(find("#app-settings-results [role=status]").textContent).toBe("No App settings match.");
  });

  it("opens the first result on Enter with focus on its control", async () => {
    await visit(settings());
    (await search("creation")).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(heading()).toBe("New work"));
    await vi.waitFor(() => expect(document.activeElement.id).toBe("creationdev"));
  });

  it("opens the result that was pressed", async () => {
    await visit(settings());
    await search("fingerprint");
    find("[data-setting-result]").click();
    await vi.waitFor(() => expect(heading()).toBe("Devices & keys"));
  });
});

describe("leaving App settings", () => {
  it("steps back to the page that was left", async () => {
    const opener = document.querySelector("#inbox-open");
    opener.focus();
    await visit(settings());
    await visit(settings("diagnostics"));
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/inbox"));
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("goes to the inbox when a link opened the app here", async () => {
    history.replaceState(null, "", "#/account/settings/downloads");
    App.route = settings("downloads");
    const { render } = await import("../src/app.js");
    render();
    await settled();
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(App.route.name).toBe("inbox"));
  });

  it("returns from a category to the index with focus on its link", async () => {
    await visit(settings());
    await visit(settings("downloads"));
    find("[data-settings-index]").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/account/settings"));
    await vi.waitFor(() => expect(document.activeElement.dataset.settingsSection).toBe("downloads"));
  });

  it("goes to a device's settings and back to the category it left", async () => {
    await visit(settings("devices"));
    await visit({ name: "device", id: "laptop" });
    expect(find("#device-settings-title").textContent).toBe("Laptop settings");
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(heading()).toBe("Devices & keys"));
    expect(location.hash).toBe("#/account/settings/devices");
  });
});

it("keeps typed text when the device list changes underneath", async () => {
  await visit(settings());
  const field = await search("pair");
  const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
  await writeCached(DEVICES_ADDRESS, [{ ...laptop, name: "Renamed laptop", status: "online" }]);
  await vi.waitFor(() => expect(find("[data-settings-scopes]").textContent).toContain("Renamed laptop"));
  expect(find("#app-settings-search")).toBe(field);
  expect(field.value).toBe("pair");
});
