// @vitest-environment jsdom
// The layout on the page: what the body says, which panes take input, and the
// one preference that survives a reload, read back from the real UI cache.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const WIDE = 1440;
const MEDIUM = 1000;
const NARROW = 700;

const PAGE = `
  <button id="inbox-open" aria-expanded="false"></button>
  <div id="side-panel">
    <aside id="inbox-rail"><button id="row">A conversation</button></aside>
    <section id="conversation-host"><textarea id="composer"></textarea></section>
  </div>
  <div id="view">
    <main id="root"><button id="work">Work</button></main>
    <div id="menu" data-keeps-panel><button id="menu-item">Two columns</button></div>
  </div>
  <div id="sheet"><button id="sheet-item">Create</button></div>`;

let layout, uiStore;
const body = () => document.body;
const inert = (selector) => document.querySelector(selector).hasAttribute("inert");
const resizeTo = (width) => {
  window.innerWidth = width;
  window.dispatchEvent(new Event("resize"));
};
const press = (selector) => document.querySelector(selector)
  .dispatchEvent(new Event("pointerdown", { bubbles: true }));
const escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
const saved = async () => (await uiStore.readUiRecord(layout.LAYOUT_ADDRESS))?.value;

async function mountAt(width) {
  window.innerWidth = width;
  await layout.initLayout();
}

beforeEach(async () => {
  vi.resetModules();
  sessionStorage.clear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = PAGE;
  document.body.className = "";
  for (const key of Object.keys(document.body.dataset)) delete document.body.dataset[key];
  uiStore = await import("../src/core/localUiStore.js");
  layout = await import("../src/core/layoutController.js");
});

afterEach(() => layout.disposeLayout());

describe("what the page says", () => {
  it("docks one column with the list facing on a wide window", async () => {
    await mountAt(WIDE);
    expect(body().dataset).toMatchObject({ layout: "one", layoutPref: "one", panelFace: "list" });
    expect(inert("#side-panel")).toBe(false);
    expect(inert("#inbox-rail")).toBe(false);
    expect(inert("#conversation-host")).toBe(true);
    expect(body().classList.contains("inbox-collapsed")).toBe(false);
  });

  it("floats closed below the one-column width and keeps the preference", async () => {
    await mountAt(NARROW);
    expect(body().dataset).toMatchObject({ layout: "workspace", layoutPref: "one" });
    expect(body().classList.contains("panel-open")).toBe(false);
    expect(inert("#side-panel")).toBe(true);
    expect(document.querySelector("#inbox-open").getAttribute("aria-expanded")).toBe("false");
    // The geometry rules written for the collapsed rail read the same fact.
    expect(body().classList.contains("inbox-collapsed")).toBe(true);
  });

  it("follows the width down and back up", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("two");
    expect(body().dataset.layout).toBe("two");
    resizeTo(MEDIUM);
    expect(body().dataset).toMatchObject({ layout: "one", layoutPref: "two" });
    resizeTo(NARROW);
    expect(body().dataset.layout).toBe("workspace");
    resizeTo(WIDE);
    expect(body().dataset.layout).toBe("two");
  });

  it("shows both panes in two columns", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("two");
    expect(inert("#inbox-rail")).toBe(false);
    expect(inert("#conversation-host")).toBe(false);
  });

  it("tells subscribers the state and the one before it", async () => {
    await mountAt(WIDE);
    const seen = vi.fn();
    const stop = layout.subscribeLayout(seen);
    layout.revealFace("detail");
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0][0].face).toBe("detail");
    expect(seen.mock.calls[0][1].face).toBe("list");
    layout.revealFace("detail");
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
    layout.revealFace("list");
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("the outgoing pane", () => {
  it("loses input and focus the moment the detail takes the panel", async () => {
    await mountAt(WIDE);
    document.querySelector("#row").focus();
    layout.revealFace("detail");
    expect(body().dataset.panelFace).toBe("detail");
    expect(inert("#inbox-rail")).toBe(true);
    expect(inert("#conversation-host")).toBe(false);
    expect(document.activeElement).not.toBe(document.querySelector("#row"));
  });

  it("keeps the pane that holds focus when two columns no longer fit", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("two");
    document.querySelector("#composer").focus();
    resizeTo(MEDIUM);
    expect(body().dataset.panelFace).toBe("detail");
    expect(document.activeElement).toBe(document.querySelector("#composer"));
  });
});

describe("the floating panel", () => {
  beforeEach(() => mountAt(NARROW));

  it("opens and closes from its button", () => {
    layout.togglePanel();
    expect(body().classList.contains("panel-open")).toBe(true);
    expect(inert("#side-panel")).toBe(false);
    expect(document.querySelector("#inbox-open").getAttribute("aria-expanded")).toBe("true");
    layout.togglePanel();
    expect(body().classList.contains("panel-open")).toBe(false);
    expect(inert("#side-panel")).toBe(true);
  });

  it("opens to show a revealed face", () => {
    layout.revealFace("detail");
    expect(body().classList.contains("panel-open")).toBe(true);
    expect(body().dataset.panelFace).toBe("detail");
  });

  it("closes on Escape and hands focus back to its button", () => {
    layout.togglePanel();
    document.querySelector("#row").focus();
    escape();
    expect(body().classList.contains("panel-open")).toBe(false);
    expect(document.activeElement).toBe(document.querySelector("#inbox-open"));
  });

  it("leaves Escape alone once something else has taken it", () => {
    layout.togglePanel();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    expect(body().classList.contains("panel-open")).toBe(true);
  });

  it("closes on a press outside without taking focus for itself", () => {
    layout.togglePanel();
    document.querySelector("#row").focus();
    press("#work");
    expect(body().classList.contains("panel-open")).toBe(false);
    expect(document.activeElement).not.toBe(document.querySelector("#inbox-open"));
  });

  it("stays open for a press inside it, on its button, or in a menu it owns", () => {
    layout.togglePanel();
    press("#row");
    press("#inbox-open");
    press("#menu-item");
    expect(body().classList.contains("panel-open")).toBe(true);
  });

  it("stays open for a press in a menu or sheet laid over the page", () => {
    layout.togglePanel();
    press("#sheet-item");
    expect(body().classList.contains("panel-open")).toBe(true);
  });

  it("is docked, and never dismissed, once there is room", () => {
    layout.togglePanel();
    resizeTo(WIDE);
    press("#work");
    escape();
    expect(inert("#side-panel")).toBe(false);
    expect(body().classList.contains("panel-open")).toBe(false);
  });
});

describe("choosing a layout", () => {
  it("closes the panel and focuses its button when Workspace is chosen from inside it", async () => {
    await mountAt(WIDE);
    document.querySelector("#row").focus();
    layout.setLayoutPreference("workspace");
    expect(body().dataset.layout).toBe("workspace");
    expect(inert("#side-panel")).toBe(true);
    expect(document.activeElement).toBe(document.querySelector("#inbox-open"));
  });

  it("ignores a layout that does not exist", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("three");
    expect(body().dataset.layoutPref).toBe("one");
  });

  it("persists only the preference", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("two");
    layout.revealFace("detail");
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "two" }));
  });

  it("settles on the last of two quick choices", async () => {
    await mountAt(WIDE);
    layout.setLayoutPreference("two");
    layout.setLayoutPreference("workspace");
    await vi.waitFor(async () => expect(await saved()).toEqual({ mode: "workspace" }));
    await layout.layoutSettled();
    expect(body().dataset.layoutPref).toBe("workspace");
  });

  it("restores a cached preference at mount without motion", async () => {
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "two" });
    const moved = vi.fn();
    layout.subscribeLayout(moved);
    await mountAt(WIDE);
    expect(body().dataset).toMatchObject({ layout: "two", layoutPref: "two" });
    expect(body().classList.contains("layout-still")).toBe(false);
    expect(moved.mock.calls.every(([, , change]) => change.still)).toBe(true);
  });

  it("keeps this tab’s layout through a competing write and a reload", async () => {
    await mountAt(WIDE);
    await uiStore.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: "two" });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(body().dataset.layout).toBe("one");
    layout.disposeLayout();
    await mountAt(WIDE);
    expect(body().dataset.layout).toBe("one");
  });
});
