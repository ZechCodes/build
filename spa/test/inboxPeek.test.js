// @vitest-environment jsdom
// The inbox has a stable global trigger, a transient floating card and a
// separate persisted pin choice.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const indexSource = readFileSync(resolve("index.html"), "utf8");
const shellCss = readFileSync(resolve("src/styles/shell.css"), "utf8");
const bodyHtml = indexSource.match(/<body>([\s\S]*)<\/body>/)[1];

vi.mock("../src/app.js", () => ({
  App: { route: { name: "inbox" } },
  go: vi.fn(),
}));
vi.mock("../src/core/inboxView.js", () => ({
  mountInboxList: vi.fn(),
  inboxListRouteChanged: vi.fn(),
  openNewProject: vi.fn(),
  setInboxView: vi.fn(),
}));
vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));
vi.mock("../src/core/localUiStore.js", () => import("./memoryUiStore.js"));

const hover = (element, type) =>
  element.dispatchEvent(new window.MouseEvent(type, { bubbles: false }));

let setInboxCollapsed, initInboxRail, whenInboxCollapsedPainted;
let readCached, writeCached;
const COLLAPSED_ADDRESS = { deviceId: "", entityId: "", kind: "ui-fold", sub: "inbox:rail" };
const VIEW_ADDRESS = { deviceId: "", entityId: "", kind: "ui-filter", sub: "inbox:face" };
const collapsedValue = async () => (await readCached(COLLAPSED_ADDRESS))?.value?.collapsed;
let publishInboxAttentionCount;
let hoverCapability;
let overlayCapability;

function mediaCapability(matches) {
  const listeners = new Set();
  return {
    matches,
    addEventListener: vi.fn((type, listener) => {
      if (type === "change") listeners.add(listener);
    }),
    change(next) {
      this.matches = next;
      listeners.forEach((listener) => listener({ matches: next }));
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  document.body.innerHTML = bodyHtml;
  document.body.className = "";
  localStorage.clear();
  const cache = await import("../src/core/localCache.js");
  cache.resetMemoryCache();
  ({ readCached, writeCached } = cache);
  hoverCapability = mediaCapability(true);
  // A width query is the other thing the rail asks the media about, and it has
  // to be able to answer differently: this suite starts wide, where the rail is
  // a column beside the view rather than a layer over it.
  overlayCapability = mediaCapability(false);
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query) => (query.includes("max-width") ? overlayCapability : hoverCapability)),
  );
  ({ setInboxCollapsed, initInboxRail, whenInboxCollapsedPainted } = await import("../src/core/inboxShell.js"));
  ({ publishInboxAttentionCount } = await import("../src/core/inboxAttention.js"));
  await initInboxRail();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the inbox head", () => {
  it("keeps the global inbox control outside the persistent rail content", async () => {
    const head = document.querySelector(".inbox-head");
    const order = [...head.children].map((child) => child.id || child.className);
    expect(order).toEqual(["inbox-views", "inbox-add", "inbox-new-project", "inbox-collapse"]);
    expect(document.querySelector("#global-controls #inbox-open")).toBeTruthy();
    expect(document.getElementById("inbox-new-project").textContent).toContain("New project");
    expect(document.getElementById("inbox-collapse").querySelector("svg")).toBeTruthy();
  });

  it("does not render global branding", async () => {
    expect(document.querySelector("#global-controls .logo")).toBeNull();
    expect(document.querySelector("#global-controls .brand-mark")).toBeNull();
  });
});

describe("the collapsed rail's hover peek", () => {
  beforeEach(async () => {
    await setInboxCollapsed(true);
    // Past the after-collapse window in which a hover is treated as the
    // browser's re-hit-test artifact rather than a request.
    vi.advanceTimersByTime(400);
  });

  it("ignores the hover the browser synthesizes right after a collapse", async () => {
    // Collapsing puts the floating toggle under the pointer that clicked, and
    // the browser fires mouseenter on it without the pointer moving. That
    // hover must not peek the rail straight back open.
    await setInboxCollapsed(true);
    hover(document.getElementById("inbox-open"), "mouseenter");
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
  });

  it("lays the rail over the view while the pointer is on the toggle, without docking it", async () => {
    hover(document.getElementById("inbox-open"), "mouseenter");
    expect(document.body.classList.contains("inbox-peek")).toBe(true);
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    // The stored choice is untouched: a peek is not a decision.
    expect(await collapsedValue()).toBe(true);
  });

  it("does not peek for compatibility mouse events on a touch-only device", async () => {
    vi.resetModules();
    document.body.innerHTML = bodyHtml;
    document.body.className = "";
    localStorage.clear();
    hoverCapability = mediaCapability(false);
    vi.stubGlobal("matchMedia", vi.fn(() => hoverCapability));
    ({ setInboxCollapsed, initInboxRail, whenInboxCollapsedPainted } = await import("../src/core/inboxShell.js"));
    await initInboxRail();
    await setInboxCollapsed(true);
    vi.advanceTimersByTime(400);

    const toggle = document.getElementById("inbox-open");
    hover(toggle, "mouseenter");
    hover(toggle, "mouseleave");

    expect(document.body.classList.contains("inbox-peek")).toBe(false);
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith("(hover: hover) and (pointer: fine)");

    toggle.click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    expect(document.body.classList.contains("inbox-popover-open")).toBe(false);
  });

  it("ends a live peek and cancels its close timer when hover capability is lost", async () => {
    const toggle = document.getElementById("inbox-open");
    hover(toggle, "mouseenter");
    hover(toggle, "mouseleave");
    expect(document.body.classList.contains("inbox-peek")).toBe(true);

    hoverCapability.change(false);
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
    hover(toggle, "mouseenter");
    expect(document.body.classList.contains("inbox-peek")).toBe(false);

    hoverCapability.change(true);
    hover(toggle, "mouseenter");
    expect(document.body.classList.contains("inbox-peek")).toBe(true);
    vi.advanceTimersByTime(150);
    expect(document.body.classList.contains("inbox-peek")).toBe(true);
  });

  it("puts the rail away when the pointer leaves the toggle", async () => {
    const toggle = document.getElementById("inbox-open");
    hover(toggle, "mouseenter");
    hover(toggle, "mouseleave");
    vi.runAllTimers();
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
  });

  it("keeps the rail out while the pointer crosses from the toggle onto it", async () => {
    const toggle = document.getElementById("inbox-open");
    const rail = document.getElementById("inbox-rail");
    hover(toggle, "mouseenter");
    hover(toggle, "mouseleave");
    hover(rail, "mouseenter");
    vi.runAllTimers();
    expect(document.body.classList.contains("inbox-peek")).toBe(true);
    hover(rail, "mouseleave");
    vi.runAllTimers();
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
  });

  it("opens the floating rail on trigger click without changing its pin choice", async () => {
    const toggle = document.getElementById("inbox-open");
    hover(toggle, "mouseenter");
    toggle.click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
    expect(document.body.classList.contains("inbox-popover-open")).toBe(false);
    expect(await collapsedValue()).toBe(true);
  });

  it("replaces the reopen icon with the aggregate count and resets at zero", async () => {
    const toggle = document.getElementById("inbox-open");
    publishInboxAttentionCount(3);
    expect(toggle.classList.contains("has-attention")).toBe(true);
    expect(toggle.querySelector(".inbox-open-count").textContent).toBe("3");
    expect(toggle.getAttribute("aria-label")).toContain("3 unread notifications");

    publishInboxAttentionCount(0);
    expect(toggle.classList.contains("has-attention")).toBe(false);
    expect(toggle.querySelector(".inbox-open-count").textContent).toBe("");
    expect(toggle.getAttribute("aria-label")).toContain("the inbox");
  });

  it("keeps large counts inside the fixed-width toggle and still reopens", async () => {
    const toggle = document.getElementById("inbox-open");
    publishInboxAttentionCount(137);
    expect(toggle.querySelector(".inbox-open-count").textContent).toBe("99+");
    expect(toggle.getAttribute("aria-label")).toContain("137 unread notifications");
    toggle.click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
  });

  it("docks the rail on a click of the head toggle inside a peek", async () => {
    hover(document.getElementById("inbox-open"), "mouseenter");
    document.getElementById("inbox-collapse").click();
    await whenInboxCollapsedPainted();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(false);
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
  });
});

describe("the docked rail's head toggle", () => {
  it("gives the persistent trigger a truthful navigation label while pinned", async () => {
    await setInboxCollapsed(false);
    expect(document.getElementById("inbox-open").getAttribute("aria-label")).toBe("Go to inbox");
    expect(document.getElementById("inbox-open").getAttribute("aria-expanded")).toBe("true");
  });

  it("collapses the rail", async () => {
    await setInboxCollapsed(false);
    document.getElementById("inbox-collapse").click();
    await whenInboxCollapsedPainted();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
  });

  it("does not let the hidden pin change state on a narrow viewport", async () => {
    vi.stubGlobal("innerWidth", 900);
    await setInboxCollapsed(true, { persist: false, reveal: false });
    document.getElementById("inbox-collapse").click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
  });
});

describe("the header toggle beside a pinned rail", () => {
  it("is gone while the rail is pinned, and back once it is away", async () => {
    await setInboxCollapsed(false);
    expect(document.getElementById("inbox-open").hidden).toBe(true);
    await setInboxCollapsed(true);
    expect(document.getElementById("inbox-open").hidden).toBe(false);
  });

  it("stays the way back where the rail overlays the view instead", async () => {
    vi.stubGlobal("innerWidth", 900);
    await setInboxCollapsed(false);
    expect(document.getElementById("inbox-open").hidden).toBe(false);
  });

  it("comes back the moment a resize starts the rail overlaying, with nothing else changed", async () => {
    // Which of its two shapes the rail is in is a question about the width, and
    // the width changes without any state of ours changing. Dragging 1440 down
    // to 900 left the rail pinned and lying OVER the view with this toggle —
    // the only way out of it there, and the only way back to the work — still
    // hidden, because the sync ran on state changes alone.
    await setInboxCollapsed(false);
    expect(document.getElementById("inbox-open").hidden).toBe(true);

    vi.stubGlobal("innerWidth", 900);
    overlayCapability.change(true);
    expect(document.getElementById("inbox-open").hidden).toBe(false);

    // …and it goes again when the window is dragged back out, where the rail is
    // a column beside the view and this toggle only stands on top of it.
    vi.stubGlobal("innerWidth", 1440);
    overlayCapability.change(false);
    expect(document.getElementById("inbox-open").hidden).toBe(true);
  });

  it("watches the one width both the sheet and the rail turn on", async () => {
    expect(matchMedia).toHaveBeenCalledWith("(max-width: 900px)");
    expect(shellCss).toMatch(/@media \(max-width: 900px\) \{/);
  });
});

describe("the floating card", () => {
  it("does not persist or animate the responsive startup state", async () => {
    expect(await collapsedValue()).toBeUndefined();
    expect(document.body.classList.contains("inbox-transitioning")).toBe(false);
  });

  it("dismisses on Escape, restores trigger focus, and preserves the pin choice", async () => {
    await setInboxCollapsed(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.body.classList.contains("inbox-popover-open")).toBe(false);
    expect(document.activeElement).toBe(document.getElementById("inbox-open"));
    expect(await collapsedValue()).toBe(true);
  });

  it("dismisses the transient rail before opening the new-project sheet", async () => {
    await setInboxCollapsed(true);
    const saved = await collapsedValue();
    document.getElementById("inbox-new-project").click();
    expect(document.body.classList.contains("inbox-popover-open")).toBe(false);
    expect(document.body.classList.contains("inbox-peek")).toBe(false);
    expect(await collapsedValue()).toBe(saved);
  });

  it("dismisses a docked rail after a resize to the mobile breakpoint", async () => {
    vi.stubGlobal("innerWidth", 900);
    await setInboxCollapsed(false);
    const saved = await collapsedValue();
    document.getElementById("inbox-new-project").click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    expect(await collapsedValue()).toBe(saved);
  });

  it("lets the mobile scrim dismiss a pinned overlay without changing its saved choice", async () => {
    vi.stubGlobal("innerWidth", 760);
    await setInboxCollapsed(false);
    document.getElementById("inbox-scrim").click();
    expect(document.body.classList.contains("inbox-collapsed")).toBe(true);
    expect(await collapsedValue()).toBe(false);
  });

  it("leaves Escape to a higher-priority surface when it was prevented", async () => {
    await setInboxCollapsed(true);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    expect(document.body.classList.contains("inbox-popover-open")).toBe(true);
  });

  it("keeps the rail node and scroll position across pin changes", async () => {
    const rail = document.getElementById("inbox-rail");
    const list = document.getElementById("inbox-list");
    list.scrollTop = 37;
    await setInboxCollapsed(true);
    document.getElementById("inbox-collapse").click();
    await whenInboxCollapsedPainted();
    expect(document.getElementById("inbox-rail")).toBe(rail);
    expect(list.scrollTop).toBe(37);
  });

  it("cancels an in-flight geometry animation when pinning is reversed", async () => {
    hoverCapability.matches = false;
    const rail = document.getElementById("inbox-rail");
    rail.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 288, height: 700 }));
    const animations = [];
    rail.animate = vi.fn(() => {
      const animation = { cancel: vi.fn(() => animation.oncancel?.()), oncancel: null, onfinish: null };
      animations.push(animation);
      return animation;
    });
    await setInboxCollapsed(true);
    await setInboxCollapsed(false);
    vi.advanceTimersByTime(240);
    expect(animations).toHaveLength(1);
    animations[0].onfinish();
    expect(document.body.classList.contains("inbox-transitioning")).toBe(false);
  });

  it("holds a device-safe footer through layout, then moves it with the card", async () => {
    hoverCapability.matches = false;
    const rail = document.getElementById("inbox-rail");
    const foot = rail.querySelector(".inbox-foot");
    rail.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 288, height: 700 }));
    const railAnimation = { cancel: vi.fn(), oncancel: null, onfinish: null };
    rail.animate = vi.fn(() => railAnimation);
    const footAnimation = { cancel: vi.fn() };
    foot.animate = vi.fn(() => footAnimation);
    const nativeStyle = getComputedStyle;
    vi.stubGlobal("getComputedStyle", vi.fn((element) => (
      element === foot
        ? { paddingBottom: document.body.classList.contains("inbox-collapsed") ? "6px" : "26px" }
        : nativeStyle(element)
    )));

    await setInboxCollapsed(true);
    expect(foot.style.paddingBottom).toBe("26px");
    expect(foot.animate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(240);
    expect(foot.animate).toHaveBeenCalledWith(
      [{ paddingBottom: "26px" }, { paddingBottom: "6px" }],
      { duration: 160, easing: "cubic-bezier(.2,.8,.2,1)" },
    );
    railAnimation.onfinish();
    expect(footAnimation.cancel).toHaveBeenCalledOnce();
    expect(foot.style.paddingBottom).toBe("");
  });
});

describe("the peek's geometry", () => {
  it("anchors the collapsed rail to the shell above the view", async () => {
    const floating = shellCss.match(/body\.inbox-collapsed #inbox-rail \{[^}]*\}/)[0];
    expect(floating).toMatch(/position:absolute/);
    expect(floating).toMatch(/z-index:46/);
  });

  it("keeps the icon centered and exposes attention as a separate badge", async () => {
    expect(shellCss).toMatch(/#inbox-open \{[^}]*place-items:center/);
    expect(shellCss).toMatch(/#inbox-open \{[^}]*background:none; border:0/);
    expect(shellCss).toMatch(/\.inbox-open-icon \{[^}]*place-items:center/);
    expect(shellCss).toMatch(/\.inbox-open-icon, \.inbox-open-count \{[^}]*transition:/);
    expect(shellCss).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(shellCss).toMatch(/#inbox-open\.has-attention \.inbox-open-count \{[^}]*position:absolute/);
    expect(shellCss).not.toMatch(/inbox-toggle-bubble|inbox-icon-away/);
  });
});
