// @vitest-environment jsdom
// The one search in its two places: the panel over the Inbox and the dialog in
// the middle of the window. Real layout and navigation are
// browser/globalSearch.test.js; ranking is globalSearchModel.test.js.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGlobalSearch } from "../src/core/globalSearch.js";

const at = (selector) => document.querySelector(selector);
const row = (kind, key, name, more = {}) => ({
  kind, key, name, context: "Build", status: "", badge: { key: "one/p", name: "Build" },
  finished: false, at: 0, hash: `#/${key}`, target: { key }, ...more,
});
const agents = (count) => Array.from({ length: count }, (_, index) => row("agent", `a${index}`, `Agent ${index}`, { at: 100 - index }));

let sources, chosen, landing, search, button;
const box = () => at(".global-search-input");
const dialog = () => at('[role="dialog"][aria-modal="true"]');
const shown = () => [...document.querySelectorAll("[data-search-row]")].map((link) => link.dataset.key);
const active = () => document.getElementById(box().getAttribute("aria-activedescendant"))?.dataset.key;
const tab = (name) => at(`[data-search-tab="${name}"]`);
const chosenTab = () => at('.global-search-tabs [aria-selected="true"]').dataset.searchTab;
const type = (text) => {
  box().value = text;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (name, init = {}) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  document.activeElement.dispatchEvent(event);
  return event;
};
const gone = () => vi.waitFor(() => expect(dialog()).toBeNull());

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  document.body.innerHTML = `<div id="inbox-rail"><div id="inbox-header"><button id="search"></button></div></div>
    <textarea id="composer">Half a thought</textarea>`;
  sources = {
    agents: [row("agent", "a1", "Inbox agent", { at: 4 })],
    tasks: [row("task", "t1", "Inbox panels", { number: 234, at: 3 }), row("task", "t2", "Other", { number: 5 })],
    projects: [row("project", "project:one/p", "Inbox project", { at: 2 })],
    workspaces: [row("workspace", "workspace:one/w", "Inbox workspace", { at: 1 })],
    uncachedProjects: 0,
  };
  chosen = vi.fn();
  landing = null;
  search = createGlobalSearch({
    sources: () => sources,
    choose: (picked) => {
      chosen(picked.key);
      return landing;
    },
  });
  button = at("#search");
  at("#inbox-header").append(search.mountInline(button).element);
});

describe("in the Inbox", () => {
  beforeEach(() => button.click());

  it("opens on All with the box focused and every kind listed", () => {
    expect(document.activeElement).toBe(box());
    expect(chosenTab()).toBe("all");
    expect([...document.querySelectorAll(".global-search-heading")].map((heading) => heading.textContent))
      .toEqual(["Agents", "Tasks", "Projects", "Workspaces"]);
  });

  it("keeps the query and the caret when the tab changes", () => {
    type("inbox");
    for (const [name, expected] of [
      ["agents", "agents/a1"], ["tasks", "tasks/t1"], ["projects", "projects/project:one/p"], ["workspaces", "workspaces/workspace:one/w"],
    ]) {
      tab(name).click();
      expect(shown()).toEqual([expected]);
      expect(box().value).toBe("inbox");
    }
    expect(document.activeElement).toBe(box());
  });

  it("walks the results with the arrow keys and opens one with Enter", () => {
    type("inbox");
    expect(active()).toBe(shown()[0]);
    key("ArrowDown");
    expect(active()).toBe(shown()[1]);
    key("ArrowUp");
    key("ArrowUp");
    expect(active()).toBe(shown().at(-1));
    expect(document.activeElement).toBe(box());
    const last = active();
    key("Enter");
    expect(`${last}`.endsWith(chosen.mock.calls[0][0])).toBe(true);
    expect(search.isOpen()).toBe(false);
  });

  it("moves between tabs with the arrow keys and returns to the box", () => {
    tab("all").focus();
    key("ArrowRight");
    expect([chosenTab(), document.activeElement]).toEqual(["agents", tab("agents")]);
    key("ArrowLeft");
    key("ArrowLeft");
    expect(chosenTab()).toBe("workspaces");
    key("Home");
    expect(chosenTab()).toBe("all");
    key("End");
    expect(chosenTab()).toBe("workspaces");
    key("ArrowDown");
    expect(document.activeElement).toBe(box());
  });

  it("opens a clicked result, and leaves a modified click to the browser", () => {
    const link = at('[data-key="tasks/t1"]');
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(chosen).not.toHaveBeenCalled();
    link.click();
    expect(chosen).toHaveBeenCalledWith("t1");
  });

  it("does not take a key from an input method", () => {
    key("Enter", { isComposing: true });
    key("ArrowDown", { isComposing: true });
    expect(chosen).not.toHaveBeenCalled();
    expect(active()).toBe(shown()[0]);
  });

  it("starts afresh the next time it opens", () => {
    type("inbox");
    tab("tasks").click();
    button.click();
    button.click();
    expect([box().value, chosenTab()]).toEqual(["", "all"]);
  });

  it("holds the box, the chosen row and the order when new activity arrives", () => {
    const input = box();
    type("inbox");
    key("ArrowDown");
    const [before, order] = [active(), shown()];
    sources = { ...sources, workspaces: [row("workspace", "workspace:one/w", "Inbox workspace", { at: 99 })],
      agents: [...sources.agents, row("agent", "a2", "Inbox latecomer", { at: 100 })] };
    search.refresh();
    expect(box()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(active()).toBe(before);
    expect(shown().filter((one) => order.includes(one))).toEqual(order);
    expect(shown()).toContain("agents/a2");
  });

  it("shows five of a kind, then all of them from the keyboard", () => {
    sources = { ...sources, agents: agents(8), tasks: [], projects: [], workspaces: [] };
    search.refresh();
    expect(shown()).toHaveLength(5);
    expect(at("[data-search-more]").textContent).toBe("Show all 8 agents");
    key("ArrowUp");
    key("Enter");
    expect(shown()).toHaveLength(8);
    expect(active()).toBe("agents/a5");
    expect(chosen).not.toHaveBeenCalled();
  });

  it("says when nothing matches and which tasks it could not search", () => {
    sources = { ...sources, uncachedProjects: 2 };
    type("zzz");
    expect(at(".global-search-empty").textContent).toBe("Nothing found for “zzz”.");
    search.refresh();
    expect(at(".global-search-note").textContent).toBe("Tasks in 2 projects aren't stored in this browser yet, so they aren't searched.");
    tab("workspaces").click();
    expect(at(".global-search-empty").textContent).toBe("No workspaces found for “zzz”.");
    expect(at(".global-search-note").hidden).toBe(true);
  });
});

describe("in the middle of the window", () => {
  it("opens over a drafted message and gives the caret back on Escape", async () => {
    const composer = at("#composer");
    composer.focus();
    composer.setSelectionRange(4, 6);
    search.openCentered();
    expect(dialog().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(box());
    type("inbox");
    key("Escape");
    expect(search.isOpen()).toBe(false);
    await gone();
    expect(document.activeElement).toBe(composer);
    expect([composer.value, composer.selectionStart, composer.selectionEnd]).toEqual(["Half a thought", 4, 6]);
  });

  it("takes over an open panel's query, tab and caret", async () => {
    button.click();
    type("inbox");
    tab("tasks").click();
    box().setSelectionRange(2, 3);
    const input = box();
    search.openCentered();
    expect(document.querySelectorAll(".global-search-input")).toHaveLength(1);
    expect(dialog().contains(input)).toBe(true);
    expect(at(".inbox-search-panel").hidden).toBe(true);
    expect([input.value, chosenTab(), input.selectionStart, input.selectionEnd]).toEqual(["inbox", "tasks", 2, 3]);
    expect(document.activeElement).toBe(input);
    key("Escape");
    await gone();
    expect(document.activeElement).toBe(button);
  });

  it("selects what was typed when it is asked for again", () => {
    search.openCentered();
    type("inbox");
    search.openCentered();
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    expect([box().selectionStart, box().selectionEnd]).toEqual([0, 5]);
  });

  it("keeps an input method's Escape from closing it", () => {
    search.openCentered();
    box().dispatchEvent(new Event("compositionstart", { bubbles: true }));
    key("Escape", { isComposing: true });
    expect(search.isOpen()).toBe(true);
    box().dispatchEvent(new Event("compositionend", { bubbles: true }));
    key("Escape");
    expect(search.isOpen()).toBe(false);
  });

  it("does not pull the focus back from what a result opened", async () => {
    at("#composer").focus();
    search.openCentered();
    landing = button;
    key("Enter");
    expect(chosen).toHaveBeenCalledTimes(1);
    key("Enter");
    expect(chosen).toHaveBeenCalledTimes(1);
    await gone();
    expect(document.activeElement).toBe(button);
  });

  it("leaves by a press outside it", async () => {
    search.openCentered();
    at("#global-search-scrim").click();
    expect(search.isOpen()).toBe(false);
    await gone();
  });
});
