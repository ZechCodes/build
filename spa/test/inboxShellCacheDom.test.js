// @vitest-environment jsdom
// The side panel's chrome on the real page: its remembered choices come from
// the real IndexedDB cache (a remount needs no click), the opener stands only
// where the panel floats, the shared list head carries the layout menu, and the
// page keeps a way to its own agents.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DESKTOP = 1400;
const PHONE = 390;
const PROJECT = { name: "project", deviceId: "dev-1", projectId: "p-1" };

const setInboxView = vi.fn();
const mountInboxList = vi.fn();
const app = { route: { name: "inbox" }, devices: [] };
const go = vi.fn(() => true);
vi.mock("../src/app.js", () => ({ App: app, go: (...args) => go(...args), requestSpace: vi.fn() }));
vi.mock("../src/core/inboxView.js", () => ({
  mountInboxList: (...args) => mountInboxList(...args),
  inboxListRouteChanged: vi.fn(),
  setInboxView: (...args) => setInboxView(...args),
}));
let uiStore, ui, layout, shell, attention;
const $ = (selector) => document.querySelector(selector);
const body = () => document.body;
const FACE = () => ui.uiAddress({ view: "inbox", kind: "filter", sub: "face" });
const widthIs = (px) => {
  window.innerWidth = px;
  window.dispatchEvent(new Event("resize"));
};

beforeEach(async () => {
  vi.resetModules();
  sessionStorage.clear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  document.body.className = "";
  for (const key of Object.keys(document.body.dataset)) delete document.body.dataset[key];
  window.innerWidth = DESKTOP;
  app.route = { name: "inbox" };
  for (const spy of [setInboxView, mountInboxList, go]) spy.mockClear();
  go.mockImplementation(() => true);
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: () => {} })));
  uiStore = await import("../src/core/localUiStore.js");
  ui = await import("../src/core/localUiState.js");
  layout = await import("../src/core/layoutController.js");
  shell = await import("../src/core/inboxShell.js");
  attention = await import("../src/core/inboxAttention.js");
});

afterEach(() => layout.disposeLayout());

it("routes a space press through the app's navigation guard", async () => {
  await shell.initInboxRail();
  $('[data-space-id="default"]').click();
  expect((await import("../src/app.js")).requestSpace).toHaveBeenCalledWith("default");
});

describe("what the cache remembers", () => {
  it("mounts the list and saves the next choice after a malformed conversation", async () => {
    const panel = ui.uiAddress({ view: "inbox", kind: "layout", sub: "panel" });
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "two" });
    await uiStore.writeUiRecord(panel, {
      face: "detail", visible: true, selection: { deviceId: "dev-1", projectId: { toString: null }, agentId: "agent" },
    });
    await shell.initInboxRail();
    expect(mountInboxList).toHaveBeenCalledOnce();
    expect(body().dataset).toMatchObject({ layout: "one", panelFace: "list" });
    expect(body().classList.contains("panel-loading")).toBe(false);
    layout.setLayoutPreference("workspace");
    await vi.waitFor(async () => {
      expect((await uiStore.readUiRecord(panel)).value).toMatchObject({ face: "list", visible: false, selection: null });
    });
  });

  it("keeps the list usable when layout, grouping and status reads reject", async () => {
    const read = vi.spyOn(uiStore, "readUiRecord").mockRejectedValue(new Error("unavailable"));
    try {
      await shell.initInboxRail();
    } finally {
      read.mockRestore();
    }
    expect(mountInboxList).toHaveBeenCalledOnce();
    expect(body().dataset).toMatchObject({ layout: "one", panelFace: "list" });
    const { inboxStatusGroups } = await import("../src/core/inboxFolds.js");
    expect([...inboxStatusGroups().expanded]).toEqual(["unread"]);
    inboxStatusGroups().toggle("done");
    const status = ui.uiAddress({ view: "inbox", kind: "fold", sub: "status:done" });
    await vi.waitFor(async () => expect((await uiStore.readUiRecord(status)).value).toBe(true));
  });

  it("mounts a cached layout and face without a click", async () => {
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "two" });
    await uiStore.writeUiRecord(FACE(), { view: "projects" });
    await shell.initInboxRail();
    expect(body().dataset).toMatchObject({ layout: "two", layoutPref: "two" });
    expect(setInboxView).toHaveBeenLastCalledWith("projects");
  });

  it("keeps this tab’s panel when another tab changes the default layout", async () => {
    await shell.initInboxRail();
    expect(body().dataset.layout).toBe("one");
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "workspace" });

    await uiStore.writeUiRecord(FACE(), { view: "projects" });
    await vi.waitFor(() => expect(setInboxView).toHaveBeenLastCalledWith("projects"));
    expect(body().dataset.layout).toBe("one");
    expect($("#inbox-open").hidden).toBe(true);
    expect((await uiStore.readUiRecord(layout.LAYOUT_ADDRESS)).value.mode).toBe("workspace");
  });

  it("keeps no trace of the pin the rail used to remember", async () => {
    await uiStore.writeUiRecord(ui.uiAddress({ view: "inbox", kind: "fold", sub: "rail" }), { collapsed: true });
    await shell.initInboxRail();
    expect(body().dataset.layout).toBe("one");
    expect(body().classList.contains("inbox-collapsed")).toBe(false);
  });
});

describe("the opener", () => {
  it("is off the page while the panel is docked", async () => {
    await shell.initInboxRail();
    expect($("#inbox-open").hidden).toBe(true);
  });

  it("opens and closes the panel where it floats, and says which a press does", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    const opener = $("#inbox-open");
    expect(opener.hidden).toBe(false);
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox");
    opener.click();
    expect(body().classList.contains("panel-open")).toBe(true);
    expect(opener.getAttribute("aria-expanded")).toBe("true");
    expect(opener.getAttribute("aria-label")).toBe("Close the inbox");
    opener.click();
    expect(body().classList.contains("panel-open")).toBe(false);
  });

  it("comes and goes as the window crosses the docking width", async () => {
    await shell.initInboxRail();
    widthIs(PHONE);
    expect($("#inbox-open").hidden).toBe(false);
    widthIs(DESKTOP);
    expect($("#inbox-open").hidden).toBe(true);
  });
});

describe("what waits behind the opener", () => {
  it("shows as a count beside the icon, says so, and goes at zero", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    const opener = $("#inbox-open");
    attention.publishUnreadConversations(3);
    expect(opener.classList.contains("has-attention")).toBe(true);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("3");
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox, 3 unread conversations");
    attention.publishUnreadConversations(1);
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox, 1 unread conversation");
    attention.publishUnreadConversations(0);
    expect(opener.classList.contains("has-attention")).toBe(false);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("");
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox");
  });

  it("retains the unread total through a change of alert kind and a read", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    const opener = $("#inbox-open");
    const count = opener.querySelector(".inbox-open-count");
    attention.publishUnreadConversations(137, { asks: 1, updates: 2 });
    expect(count.textContent).toBe("99");
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox, 137 unread conversations, 1 question");
    attention.publishUnreadConversations(1, { asks: 0, updates: 2 });
    expect(count.textContent).toBe("1");
    expect(opener.title).toBe("Open the inbox, 1 unread conversation, 2 updates");
    attention.publishUnreadConversations(0, { asks: 0, updates: 2 });
    expect(count.hidden).toBe(true);
    expect(opener.title).toBe("Open the inbox");
  });

  it("stays inside the fixed-width button however large, and the button still opens", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    const opener = $("#inbox-open");
    attention.publishUnreadConversations(137);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("99");
    expect(opener.getAttribute("aria-label")).toContain("137 unread conversations");
    opener.click();
    expect(body().classList.contains("panel-open")).toBe(true);
    expect(opener.getAttribute("aria-label")).toBe("Close the inbox, 137 unread conversations");
  });

  it("is the one global control, with no branding beside it", async () => {
    await shell.initInboxRail();
    expect($("#global-controls #inbox-open")).not.toBeNull();
    expect($("#global-controls .logo, #global-controls .brand-mark")).toBeNull();
  });
});

describe("the shared list header", () => {
  it("remembers grouping and refills the layout slot after a header remount", async () => {
    await shell.initInboxRail();
    for (const round of [1, 2]) {
      $("#inbox-header").innerHTML = '<span data-inbox-layout-slot></span>';
      await vi.waitFor(() => expect($("#inbox-header [data-layout-menu]"), `round ${round}`).not.toBeNull());
    }
    mountInboxList.mock.lastCall[0].onGrouping("projects");
    await vi.waitFor(() => expect(setInboxView).toHaveBeenLastCalledWith("projects"));
    expect((await uiStore.readUiRecord(FACE())).value.view).toBe("projects");
    expect(document.querySelectorAll("#inbox-header [data-layout-menu]")).toHaveLength(1);
    expect($("#inbox-rail > #compose-recovery + .space-bar:last-child")).not.toBeNull();
  });
});

describe("the Inbox's X on a phone", () => {
  const openInbox = async (width) => {
    window.innerWidth = width;
    await shell.initInboxRail();
    $("#inbox-header").innerHTML = '<span data-inbox-layout-slot></span>';
    await vi.waitFor(() => expect($("#inbox-header [data-panel-close]")).not.toBeNull());
    $("#inbox-open").click();
  };

  it("closes the Inbox and puts focus back on the opener", async () => {
    await openInbox(PHONE);
    expect(body().dataset.panelFills).toBe("");
    expect($("#view").hasAttribute("inert")).toBe(true);
    const close = $("#inbox-header [data-panel-close]");
    expect(close.getAttribute("aria-label")).toBe("Close Inbox");
    close.click();
    expect(body().classList.contains("panel-open")).toBe(false);
    expect($("#view").hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe($("#inbox-open"));
  });

  it("is no layout button, so nothing that opens the layout menu opens from it", async () => {
    await openInbox(PHONE);
    expect($("#inbox-header [data-panel-close]").matches("[data-layout-menu], [aria-haspopup]")).toBe(false);
    expect($("#inbox-header [data-inbox-layout-slot]").children).toHaveLength(2);
  });

  it("offers no layouts from the header's context menu on a phone, and still does wider", async () => {
    await openInbox(PHONE);
    const ask = () => $("#inbox-header").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 9, clientY: 9 }));
    ask();
    expect($(".layout-menu")).toBeNull();
    widthIs(DESKTOP);
    ask();
    expect($(".layout-menu")).not.toBeNull();
  });
});

it("offers no Agents overview in the console bar or the header menu", async () => {
  await shell.initInboxRail();
  app.route = PROJECT;
  shell.inboxRouteChanged();
  expect($("#agents-open")).toBeNull();
  expect($("#connection-status").parentElement.id).toBe("status-tools");
  const { agentMenuShellHtml } = await import("../src/core/agentMenuView.js");
  const menu = document.createElement("div");
  menu.innerHTML = agentMenuShellHtml(null, "");
  expect(menu.textContent).not.toContain("overview");
});

describe("navigating from the panel", () => {
  const openFloating = async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    $("#inbox-open").click();
  };

  it("puts the floating panel away once the page has moved", async () => {
    await openFloating();
    expect(shell.goFromInbox(PROJECT)).toBe(true);
    expect(go).toHaveBeenCalledWith(PROJECT);
    expect(body().classList.contains("panel-open")).toBe(false);
  });

  it("leaves it open when the page refuses to move", async () => {
    await openFloating();
    go.mockImplementation(() => Promise.resolve(false));
    expect(await shell.goFromInbox(PROJECT)).toBe(false);
    expect(body().classList.contains("panel-open")).toBe(true);
  });
});
