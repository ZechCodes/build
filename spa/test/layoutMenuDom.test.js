// @vitest-environment jsdom
// The layout menu: opened from its button, a panel head's context menu or the
// keyboard; closed by a choice, Escape or a press elsewhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const WIDE = 1440;
const NARROW = 700;

let layout, menu, unmount;
const body = () => document.body;
const $ = (selector) => document.querySelector(selector);
const popup = () => $(".layout-menu");
const rows = () => [...popup().querySelectorAll('[role="menuitemradio"]')];
const row = (mode) => popup().querySelector(`[data-layout-choice="${mode}"]`);
const key = (target, name, init = {}) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const press = (target) => target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
const rightClick = (target, point = { clientX: 40, clientY: 30 }) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...point });
  target.dispatchEvent(event);
  return event;
};

async function mountAt(width) {
  window.innerWidth = width;
  await layout.initLayout();
  unmount = menu.mountLayoutMenu();
}

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.className = "";
  for (const name of Object.keys(document.body.dataset)) delete document.body.dataset[name];
  layout = await import("../src/core/layoutController.js");
  menu = await import("../src/core/layoutMenu.js");
  document.body.innerHTML = `
    <button id="inbox-open"></button>
    <div id="side-panel">
      <aside id="inbox-rail">
        <div class="inbox-head" id="inbox-header">
          <span id="title">Inbox</span><a id="link" href="#/x">A link</a>
          ${menu.layoutMenuButtonHtml()}
        </div>
        <button id="row">A conversation</button>
      </aside>
      <section id="conversation-host">
        <div class="rail-head"><button id="chat-menu" data-layout-menu></button></div>
      </section>
    </div>
    <main id="root"><button id="work">Work</button></main>`;
});

afterEach(() => {
  unmount?.();
  layout.disposeLayout();
});

describe("opening", () => {
  it("lists the three layouts from its button, with the chosen one checked and focused", async () => {
    await mountAt(WIDE);
    const button = $("[data-layout-menu]");
    button.click();
    expect(popup().getAttribute("role")).toBe("menu");
    expect(rows().map((item) => item.dataset.layoutChoice)).toEqual(["workspace", "one", "two"]);
    expect(rows().map((item) => item.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(document.activeElement).toBe(row("one"));
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens from the conversation head's button too", async () => {
    await mountAt(WIDE);
    $("#chat-menu").click();
    expect(popup()).not.toBeNull();
  });

  it("opens where a panel head was right-clicked", async () => {
    await mountAt(WIDE);
    const event = rightClick($("#title"), { clientX: 60, clientY: 20 });
    expect(event.defaultPrevented).toBe(true);
    expect(popup().style.left).toBe("60px");
    expect(popup().style.top).toBe("20px");
  });

  it("leaves a link its own context menu", async () => {
    await mountAt(WIDE);
    expect(rightClick($("#link")).defaultPrevented).toBe(false);
    expect(popup()).toBeNull();
  });

  it("leaves the rest of the page its own context menu", async () => {
    await mountAt(WIDE);
    expect(rightClick($("#work")).defaultPrevented).toBe(false);
    expect(popup()).toBeNull();
  });

  it("opens from the keyboard on a panel head", async () => {
    await mountAt(WIDE);
    key($("[data-layout-menu]"), "F10", { shiftKey: true });
    expect(popup()).not.toBeNull();
  });

  it("says when a layout waits for a wider window", async () => {
    await mountAt(NARROW);
    layout.togglePanel();
    $("[data-layout-menu]").click();
    expect(row("workspace").textContent).not.toMatch(/wider/);
    expect(row("two").textContent).toMatch(/wider window/);
  });
});

describe("choosing", () => {
  beforeEach(() => mountAt(WIDE));

  it("walks the rows with the arrows, Home and End", () => {
    $("[data-layout-menu]").click();
    key(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(row("two"));
    key(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(row("workspace"));
    key(document.activeElement, "End");
    expect(document.activeElement).toBe(row("two"));
    key(document.activeElement, "Home");
    expect(document.activeElement).toBe(row("workspace"));
    key(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(row("two"));
  });

  it("takes the focused row on Enter and hands focus back to the button", () => {
    const button = $("[data-layout-menu]");
    button.click();
    key(document.activeElement, "ArrowDown");
    key(document.activeElement, "Enter");
    expect(body().dataset.layoutPref).toBe("two");
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("takes a clicked row", () => {
    $("[data-layout-menu]").click();
    row("two").click();
    expect(body().dataset.layout).toBe("two");
    expect(popup()).toBeNull();
  });

  it("hands focus to the panel's button when the choice puts the panel away", () => {
    $("[data-layout-menu]").click();
    row("workspace").click();
    expect(body().dataset.layout).toBe("workspace");
    expect(document.activeElement).toBe($("#inbox-open"));
  });

  it("returns focus to where it was when opened from a context menu", () => {
    $("#row").focus();
    rightClick($("#title"));
    row("two").click();
    expect(document.activeElement).toBe($("#row"));
  });
});

describe("closing", () => {
  it("closes on Escape, back to its button, before the floating panel does", async () => {
    await mountAt(NARROW);
    layout.togglePanel();
    const button = $("[data-layout-menu]");
    button.click();
    key(document.activeElement, "Escape");
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(body().classList.contains("panel-open")).toBe(true);
    key(document.activeElement, "Escape");
    expect(body().classList.contains("panel-open")).toBe(false);
  });

  it("closes on a press elsewhere without taking focus back", async () => {
    await mountAt(WIDE);
    $("[data-layout-menu]").click();
    $("#work").focus();
    press($("#work"));
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe($("#work"));
  });

  it("keeps the floating panel open for a press inside the menu", async () => {
    await mountAt(NARROW);
    layout.togglePanel();
    $("[data-layout-menu]").click();
    press(row("one"));
    expect(popup()).not.toBeNull();
    expect(body().classList.contains("panel-open")).toBe(true);
  });

  it("closes when its own button is pressed again", async () => {
    await mountAt(WIDE);
    const button = $("[data-layout-menu]");
    button.click();
    press(button);
    button.click();
    expect(popup()).toBeNull();
    button.click();
    expect(popup()).not.toBeNull();
  });

  it("toggles from the opener without a preceding pointer press", async () => {
    await mountAt(WIDE);
    const button = $("[data-layout-menu]");
    button.click();
    button.click();
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("closes on Tab and when the window is resized", async () => {
    await mountAt(WIDE);
    $("[data-layout-menu]").click();
    key(document.activeElement, "Tab");
    expect(popup()).toBeNull();
    $("[data-layout-menu]").click();
    window.dispatchEvent(new Event("resize"));
    expect(popup()).toBeNull();
  });

  it("opens under a mouse resting on the Inbox header's button, and only there", async () => {
    const { HOVER_LEAVE_MS, HOVER_OPEN_MS } = await import("../src/core/hoverOpen.js");
    await mountAt(WIDE);
    const chosen = layout.layoutState().preferred;
    const over = (target) => {
      const event = new MouseEvent("pointerover", { bubbles: true });
      Object.defineProperty(event, "pointerType", { value: "mouse" });
      target.dispatchEvent(event);
    };
    vi.useFakeTimers();
    try {
      const outside = body().appendChild(document.createElement("button"));
      outside.dataset.layoutMenu = "";
      over(outside);
      vi.advanceTimersByTime(HOVER_OPEN_MS);
      expect(popup()).toBeNull();
      over($("#inbox-header [data-layout-menu]"));
      vi.advanceTimersByTime(HOVER_OPEN_MS - 1);
      expect(popup()).toBeNull();
      vi.advanceTimersByTime(1);
      expect(popup()).not.toBeNull();
      over(rows()[2]);
      vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
      expect(popup()).not.toBeNull();
      expect(layout.layoutState().preferred).toBe(chosen);
      over(body());
      vi.advanceTimersByTime(HOVER_LEAVE_MS);
      expect(popup()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes with the page when unmounted", async () => {
    await mountAt(WIDE);
    $("[data-layout-menu]").click();
    unmount();
    expect(popup()).toBeNull();
    $("[data-layout-menu]").click();
    expect(popup()).toBeNull();
  });
});
