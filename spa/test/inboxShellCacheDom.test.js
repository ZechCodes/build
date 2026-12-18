// @vitest-environment jsdom
// The side panel's chrome on the real page: its remembered choices come from
// the real IndexedDB cache (a remount needs no click), the opener stands only
// where the panel floats, every list head carries the layout menu, and the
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
const openNewProject = vi.fn();
const openChatRoute = vi.fn(() => true);
const app = { route: { name: "inbox" }, devices: [] };
const go = vi.fn(() => true);
vi.mock("../src/app.js", () => ({ App: app, go: (...args) => go(...args) }));
vi.mock("../src/core/inboxView.js", () => ({
  mountInboxList: vi.fn(),
  inboxListRouteChanged: vi.fn(),
  openNewProject: (...args) => openNewProject(...args),
  setInboxView: (...args) => setInboxView(...args),
}));
vi.mock("../src/core/shell.js", async (original) => ({
  ...(await original()),
  openChatRoute: (...args) => openChatRoute(...args),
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
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  document.body.className = "";
  for (const key of Object.keys(document.body.dataset)) delete document.body.dataset[key];
  window.innerWidth = DESKTOP;
  app.route = { name: "inbox" };
  for (const spy of [setInboxView, openNewProject, openChatRoute, go]) spy.mockClear();
  go.mockImplementation(() => true);
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: () => {} })));
  uiStore = await import("../src/core/localUiStore.js");
  ui = await import("../src/core/localUiState.js");
  layout = await import("../src/core/layoutController.js");
  shell = await import("../src/core/inboxShell.js");
  attention = await import("../src/core/inboxAttention.js");
});

afterEach(() => layout.disposeLayout());

describe("what the cache remembers", () => {
  it("mounts a cached layout and face without a click", async () => {
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "two" });
    await uiStore.writeUiRecord(FACE(), { view: "projects" });
    await shell.initInboxRail();
    expect(body().dataset).toMatchObject({ layout: "two", layoutPref: "two" });
    expect($('[data-inbox-view="projects"]').getAttribute("aria-pressed")).toBe("true");
    expect(setInboxView).toHaveBeenLastCalledWith("projects");
  });

  it("repaints a mounted panel after an external cache write", async () => {
    await shell.initInboxRail();
    expect(body().dataset.layout).toBe("one");
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "workspace" });
    await vi.waitFor(() => expect(body().dataset.layout).toBe("workspace"));
    expect($("#inbox-open").hidden).toBe(false);
    await uiStore.writeUiRecord(FACE(), { view: "projects" });
    await vi.waitFor(() => expect(setInboxView).toHaveBeenLastCalledWith("projects"));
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
    attention.publishInboxAttentionCount(3);
    expect(opener.classList.contains("has-attention")).toBe(true);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("3");
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox, 3 unread notifications");
    attention.publishInboxAttentionCount(1);
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox, 1 unread notification");
    attention.publishInboxAttentionCount(0);
    expect(opener.classList.contains("has-attention")).toBe(false);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("");
    expect(opener.getAttribute("aria-label")).toBe("Open the inbox");
  });

  it("stays inside the fixed-width button however large, and the button still opens", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    const opener = $("#inbox-open");
    attention.publishInboxAttentionCount(137);
    expect(opener.querySelector(".inbox-open-count").textContent).toBe("99+");
    expect(opener.getAttribute("aria-label")).toContain("137 unread notifications");
    opener.click();
    expect(body().classList.contains("panel-open")).toBe(true);
    expect(opener.getAttribute("aria-label")).toBe("Close the inbox, 137 unread notifications");
  });

  it("is the one global control, with no branding beside it", async () => {
    await shell.initInboxRail();
    expect($("#global-controls #inbox-open")).not.toBeNull();
    expect($("#global-controls .logo, #global-controls .brand-mark")).toBeNull();
  });
});

describe("the list's heads", () => {
  const layoutButton = (head) => $(`${head} [data-inbox-layout-slot] [data-layout-menu]`);

  it("carry the way to the layout menu", async () => {
    await shell.initInboxRail();
    expect(layoutButton("#projects-header")).not.toBeNull();
  });

  it("get it again whenever the Inbox lays its own head out", async () => {
    await shell.initInboxRail();
    for (const round of [1, 2]) {
      $("#inbox-header").innerHTML = "<span>Inbox</span><span data-inbox-layout-slot></span>";
      await vi.waitFor(() => expect(layoutButton("#inbox-header"), `round ${round}`).not.toBeNull());
    }
    expect(document.querySelectorAll("#inbox-header [data-layout-menu]")).toHaveLength(1);
  });

  it("show one at a time, following the face", async () => {
    await shell.initInboxRail();
    expect($("#inbox-header").hidden).toBe(false);
    expect($("#projects-header").hidden).toBe(true);
    $('[data-inbox-view="projects"]').click();
    await vi.waitFor(() => expect($("#projects-header").hidden).toBe(false));
    expect($("#inbox-header").hidden).toBe(true);
  });

  it("put the floating panel away for the new-project form", async () => {
    window.innerWidth = PHONE;
    await shell.initInboxRail();
    $("#inbox-open").click();
    $("#inbox-new-project").click();
    expect(openNewProject).toHaveBeenCalledOnce();
    expect(body().classList.contains("panel-open")).toBe(false);
  });
});

describe("the page's agents", () => {
  it("have no button where the page stands on no project", async () => {
    await shell.initInboxRail();
    expect($("#agents-open").hidden).toBe(true);
  });

  it("open as an overview in the conversation pane, leaving the page where it is", async () => {
    await shell.initInboxRail();
    app.route = { ...PROJECT, agent: "agent-1", newAgent: true };
    shell.inboxRouteChanged();
    const agents = $("#agents-open");
    expect(agents.hidden).toBe(false);
    expect(agents.textContent.trim()).toBe("Agents");
    agents.click();
    expect(openChatRoute).toHaveBeenCalledWith({ ...PROJECT, agent: undefined, agentView: "overview", newAgent: undefined });
    expect(go).not.toHaveBeenCalled();
  });

  it("stand beside the connection status, outside the conversation", async () => {
    await shell.initInboxRail();
    expect($("#agents-open").parentElement.id).toBe("status-tools");
    expect($("#connection-status").parentElement.id).toBe("status-tools");
    expect($("#status-tools").closest("#view")).not.toBeNull();
  });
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
