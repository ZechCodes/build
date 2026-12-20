// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";

const state = vi.hoisted(() => ({
  App: { route: {}, devices: [], deviceFilter: null },
  feed: { items: [], projects: [], workspaces: [], devices: {} },
  listeners: new Set(),
  go: vi.fn(),
  openWorkspaceReview: vi.fn(),
  openCreateWorkspaceWizard: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("../src/app.js", () => ({ App: state.App, go: state.go }));
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed(listener) {
    state.listeners.add(listener);
    listener(state.feed);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("../src/core/workspaceReviewEntry.js", () => ({ openWorkspaceReview: state.openWorkspaceReview }));
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: state.openCreateWorkspaceWizard }));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
vi.mock("../src/core/deviceContexts.js", () => ({ contextFor: () => ({ rpc: state.rpc }), whenGreeted: vi.fn() }));

import { initToolbar, stopToolbar, toolbarRouteChanged } from "../src/core/toolbar.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { wipeUiRecords } from "../src/core/localUiStore.js";
import { rememberReviewSupport } from "../src/core/taskReviewSupport.js";
import { rememberWorkspaceLockSupport } from "../src/core/workspaceLockSupport.js";
import { stampWorkspace } from "../src/core/feedMerge.js";
import { hashFromRoute } from "../src/core/router.js";
import { rememberProjectRailRoute } from "../src/core/projectRailState.js";

const route = (extra = {}) => ({ name: "workspace", deviceId: "device", projectId: "project", workspaceId: "workspace", ...extra });
const workspace = (extra = {}) => ({ id: "workspace", project_id: "project", name: "Feature work", status: "ready", locked: false, ...extra });
const activeReview = (extra = {}) => ({ task_id: "task", workspace_id: "workspace", version: 2, status: "open", ...extra });
const menu = () => document.querySelector(".tbmenu");
const actionTrigger = () => document.querySelector('[data-select="workspace-actions"]');
const reviewButton = () => document.querySelector("[data-workspace-review]:not(:disabled)");
const openActions = async () => {
  await vi.waitFor(() => expect(actionTrigger()?.hidden).toBe(false));
  actionTrigger().click();
};
const support = (reviews) => rememberReviewSupport("device", { reviews });
const deliver = (workspaces) => {
  const rows = workspaces.map((row) => stampWorkspace(row, "device"));
  state.feed = { ...state.feed, workspaces: rows, devices: { device: { workspaces: rows } } };
  for (const listener of state.listeners) listener(state.feed);
};
const openJump = async () => {
  document.querySelector('[data-select="workspace"]').click();
  expect(document.activeElement).toBe(menu()?.querySelector(".tb-filter"));
  await vi.waitFor(() => expect(menu()?.dataset.list).toBe("workspaces"));
};
const mount = async (reviews = { pullRequests: true, open: true, get: true }) => {
  await support(reviews);
  await initToolbar();
  await openJump();
};

beforeEach(async () => {
  await stopToolbar();
  await wipeCache();
  await wipeUiRecords();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '<div id="toolbar"></div>';
  state.App.route = route();
  state.App.devices = [{ id: "device", name: "Laptop" }];
  state.App.deviceFilter = null;
  state.feed = {
    items: [],
    projects: [
      { id: "project", deviceId: "device", projectKey: "device/project", name: "Build" },
      { id: "other", deviceId: "device", projectKey: "device/other", name: "Other" },
    ],
    workspaces: [], devices: {},
  };
  deliver([workspace()]);
  state.go.mockClear();
  state.openWorkspaceReview.mockClear();
  state.openCreateWorkspaceWizard.mockClear();
  state.rpc.mockClear();
});
afterEach(async () => { await stopToolbar(); });

describe("workspace actions review entry", () => {
  it("requests no review of a workspace waiting for manual recovery, and still opens one it has", async () => {
    await mount();
    await vi.waitFor(() => expect(actionTrigger()?.hidden).toBe(false));
    deliver([workspace({ status: "recovery_blocked" })]);
    await vi.waitFor(() => expect(actionTrigger().hidden).toBe(true));
    deliver([workspace({ status: "recovery_blocked", active_review: activeReview() })]);
    await openActions();
    expect(reviewButton().textContent).toBe("View review");
  });

  it("keeps scoped creation in the picker and reviews in workspace actions", async () => {
    await mount();
    expect(reviewButton()).toBeNull();
    expect(menu().querySelector('[data-create="workspace"]')).not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector('[data-select="workspace-actions"]')?.hidden).toBe(false));
    document.querySelector('[data-select="workspace-actions"]').click();
    expect(reviewButton()?.textContent).toContain("Request review");
    expect(menu().querySelector(".tb-filter, [data-create]")).toBeNull();
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it.each([
    {}, { get: true, snapshot: true }, { pullRequests: true }, { open: true },
    { pullRequests: true, update: true },
  ])("does not offer PR creation without its exact cached capability pair (%j)", async (reviews) => {
    await mount(reviews);
    expect(reviewButton()).toBeNull();
    if (!reviews.pullRequests) {
      await openActions();
      expect(menu().textContent).toContain("Update the bridge to request reviews");
      expect(reviewButton()).toBeNull();
    } else {
      expect(actionTrigger().hidden).toBe(true);
    }
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("opens the shared form from workspace actions using cached support alone", async () => {
    await mount();
    await openActions();
    await vi.waitFor(() => expect(reviewButton()?.textContent).toContain("Request review"));
    expect(document.querySelector('#toolbar [data-workspace-review]')).toBeNull();
    expect(document.querySelector('#toolbar #tb-verb')).toBeNull();
    reviewButton().click();
    await vi.waitFor(() => expect(state.openWorkspaceReview).toHaveBeenCalledExactlyOnceWith({
      deviceId: "device", projectId: "project", workspaceId: "workspace", navigate: state.go,
    }));
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("links to the cached active PR's task without needing the open mutation capability", async () => {
    deliver([workspace({ active_review: activeReview() })]);
    await mount({ pullRequests: true, get: true });
    await openActions();
    await vi.waitFor(() => expect(reviewButton()?.textContent).toContain("View review"));
    reviewButton().click();
    expect(state.go).toHaveBeenCalledExactlyOnceWith({ name: "trackerTask", deviceId: "device", projectId: "project", taskId: "task" });
    expect(state.openWorkspaceReview).not.toHaveBeenCalled();
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it.each([{ get: true }, { pullRequests: true }, { pullRequests: true, open: true }])("gates the active PR link on get and pullRequests (%j)", async (reviews) => {
    deliver([workspace({ active_review: activeReview() })]);
    await mount(reviews);
    expect(reviewButton()).toBeNull();
  });

  it("updates cached review actions and inserts a late lock before the actions trigger", async () => {
    await mount({ pullRequests: true });
    expect(actionTrigger().hidden).toBe(true);
    await support({ pullRequests: true, get: true, open: true });
    await openActions();
    const action = reviewButton();
    expect(action).toBe(document.activeElement);
    expect(action.textContent).toContain("Request review");
    await rememberWorkspaceLockSupport("device", { workspaces: { setLocked: true } });
    await vi.waitFor(() => expect(document.querySelector("[data-workspace-lock]")).not.toBeNull());
    const lock = document.querySelector("[data-workspace-lock]");
    expect(lock.compareDocumentPosition(actionTrigger()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    deliver([workspace({ active_review: activeReview(), locked: true })]);
    await vi.waitFor(() => expect(reviewButton()?.textContent).toContain("View review"));
    expect(reviewButton()).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(document.querySelector("[data-workspace-lock]")).toBe(lock);
    expect(lock.getAttribute("aria-pressed")).toBe("true");
    await support({ pullRequests: true });
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(actionTrigger().hidden).toBe(true);
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("reviews the standing workspace after browsing another project with a same-ID project on another device", async () => {
    state.feed.projects.push({ id: "project", deviceId: "away", projectKey: "away/project", name: "Build" });
    state.App.devices.push({ id: "away", name: "Desktop" });
    await mount();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    menu().querySelector('[data-navigation-browse-project="away/project"]').click();
    expect(menu().querySelector(".tb-scope strong").textContent).toContain("Desktop");
    expect(reviewButton()).toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await openActions();
    reviewButton().click();
    await vi.waitFor(() => expect(state.openWorkspaceReview).toHaveBeenCalledExactlyOnceWith({
      deviceId: "device", projectId: "project", workspaceId: "workspace", navigate: state.go,
    }));
  });

  it("does not borrow another workspace's active review or another device's capability", async () => {
    deliver([workspace({ active_review: activeReview({ workspace_id: "different" }) })]);
    await mount();
    await openActions();
    await vi.waitFor(() => expect(reviewButton()?.textContent).toContain("Request review"));
    state.App.route = route({ deviceId: "other-device" });
    toolbarRouteChanged();
    await vi.waitFor(() => expect(menu()).toBeNull());
    await openJump();
    expect(reviewButton()).toBeNull();
    expect(menu().querySelector(".tb-scope")).toBeNull();
    expect(state.rpc).not.toHaveBeenCalled();
  });
});

describe("current breadcrumb and picker destinations", () => {
  it.each(["link", "click"])("returns via the breadcrumb when only its child roster identifies the URL project (%s)", async (activation) => {
    const saved = { name: "project", deviceId: "device", projectId: "project", tab: "files", sourceId: "docs", file: "README.md", line: 12 };
    await rememberProjectRailRoute(saved);
    state.feed = { ...state.feed, projects: [state.feed.projects[1]] };
    deliver([workspace()]);
    await initToolbar();
    const returned = document.querySelector("[data-project-return]");
    expect(returned).not.toBeNull();
    if (activation === "link") {
      await vi.waitFor(() => expect(returned.getAttribute("href")).toBe(hashFromRoute(saved)));
    } else {
      returned.click();
      await vi.waitFor(() => expect(state.go).toHaveBeenCalledExactlyOnceWith(saved));
      expect(menu()).toBeNull();
    }
    expect(state.openCreateWorkspaceWizard).not.toHaveBeenCalled();
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it.each(["list", "create", "manage"])("does not borrow the first listed project when the URL project is missing (%s)", async (action) => {
    state.App.route = route({ projectId: "missing", workspaceId: "missing-work" });
    state.feed = { ...state.feed, projects: [state.feed.projects[1]] };
    deliver([workspace({ id: "foreign-work", project_id: "other", name: "Other project's checkout" })]);
    await initToolbar();
    await openJump();
    if (action === "list") {
      expect(menu().querySelector('[data-workspace="device/foreign-work"]')).toBeNull();
      expect(menu().textContent).not.toContain("Other project's checkout");
      expect(menu().querySelector(".tb-scope")).toBeNull();
    } else {
      if (action === "create") {
        menu().querySelector('[data-create="workspace"]').click();
        await vi.waitFor(() => expect(menu()).toBeNull());
      } else {
        expect(menu().querySelector("[data-manage-workspaces]").hidden).toBe(true);
      }
      expect(state.openCreateWorkspaceWizard).not.toHaveBeenCalled();
      expect(state.go).not.toHaveBeenCalled();
    }
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("moves ArrowDown from search to the first destination rather than Close", async () => {
    await initToolbar();
    await openJump();
    const filter = menu().querySelector(".tb-filter");
    const first = menu().querySelector('.tbmenu-list a[href]');
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(first);
  });

  it("cycles ShiftTab from search and Tab from the last action within the dialog", async () => {
    await initToolbar();
    await openJump();
    const filter = menu().querySelector(".tb-filter");
    const last = menu().querySelector("[data-manage-workspaces]");
    expect(document.activeElement).toBe(filter);
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(last);
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(filter);
  });

  it("Enter from search activates Current without calling go", async () => {
    state.App.route = { name: "project", deviceId: "device", projectId: "project", tab: "files", sourceId: "docs", file: "README.md" };
    await initToolbar();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    const filter = menu().querySelector(".tb-filter");
    filter.value = "Build";
    filter.dispatchEvent(new Event("input"));
    expect(menu().querySelector('.tbmenu-list a[href]').classList.contains("current")).toBe(true);
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(state.go).not.toHaveBeenCalled();
  });

  it("Enter from filtered search opens the first matching sibling", async () => {
    deliver([workspace(), workspace({ id: "sibling", name: "Other checkout" })]);
    await initToolbar();
    await openJump();
    const filter = menu().querySelector(".tb-filter");
    filter.value = "Other checkout";
    filter.dispatchEvent(new Event("input"));
    expect(menu().querySelector('.tbmenu-list a[href]').dataset.workspace).toBe("device/sibling");
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(state.go).toHaveBeenCalledExactlyOnceWith({
      name: "workspace", deviceId: "device", projectId: "project", workspaceId: "sibling", tab: "changes",
    }, { newEntry: true, beforeCommit: expect.any(Function) }));
    expect(menu()).toBeNull();
  });

  it.each([
    { name: "workspace", deviceId: "device", projectId: "project", workspaceId: "workspace", tab: "files", sourceId: "docs", file: "README.md", line: 12 },
    { name: "workspace", deviceId: "device", projectId: "project", workspaceId: "workspace", tab: "tasks", taskId: "task", view: "board" },
  ])("closes a Current picker row without navigating or dropping context (%j)", async (standing) => {
    state.App.route = standing;
    const hash = hashFromRoute(standing);
    history.replaceState(null, "", hash);
    await initToolbar();
    await openJump();
    const current = menu().querySelector('[data-workspace="device/workspace"]');
    expect(current.classList.contains("current")).toBe(true);
    current.click();
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(state.go).not.toHaveBeenCalled();
    expect(state.App.route).toBe(standing);
    expect(location.hash).toBe(hash);
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { name: "project", deviceId: "device", projectId: "project", tab: "files", sourceId: "docs", file: "README.md", line: 12 },
    { name: "branch", deviceId: "device", projectId: "project", branch: "build/fix/navigation", tab: "files", file: "README.md", line: 12 },
  ])("makes the current leaf an exact self-link and skips go (%j)", async (standing) => {
    state.App.route = standing;
    const hash = hashFromRoute(standing);
    history.replaceState(null, "", hash);
    await initToolbar();
    const current = document.querySelector('#toolbar a[aria-current="page"]');
    expect(current).not.toBeNull();
    expect(current.getAttribute("href")).toBe(hash);
    current.click();
    await Promise.resolve();
    expect(state.go).not.toHaveBeenCalled();
    expect(location.hash).toBe(hash);
    expect(state.rpc).not.toHaveBeenCalled();
    if (standing.name === "branch") expect(current.textContent).toBe("build/fix/navigation");
  });
});

describe("Jump arrow keys move by row and column", () => {
  const press = (key) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(event);
    return event;
  };
  const projectLink = (id) => menu().querySelector(`.tbmenu-list a[data-project="device/${id}"]`);
  const expandControl = (id) => menu().querySelector(`[data-navigation-browse-project="device/${id}"]`);
  const focusSequence = (keys) => keys.map((key) => {
    press(key);
    const node = document.activeElement;
    return node.dataset.navigationBrowseProject ? `expand:${node.dataset.navigationBrowseProject}`
      : node.dataset.destination ? `${node.dataset.destinationKind}:${node.dataset.destination}` : node.className;
  });
  const openGlobalJump = async (query = "") => {
    await initToolbar();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    const filter = menu().querySelector(".tb-filter");
    expect(document.activeElement).toBe(filter);
    if (query) {
      filter.value = query;
      filter.dispatchEvent(new Event("input"));
    }
    await vi.waitFor(() => expect(projectLink("project")).not.toBeNull());
    return filter;
  };

  it("keeps the project column moving Down and Up, then the expand column", async () => {
    await openGlobalJump();
    expect(focusSequence(["ArrowDown", "ArrowDown", "ArrowUp"])).toEqual([
      "project:device/project", "project:device/other", "project:device/project",
    ]);
    expect(focusSequence(["ArrowRight", "ArrowDown", "ArrowUp", "ArrowLeft"])).toEqual([
      "expand:device/project", "expand:device/other", "expand:device/project", "project:device/project",
    ]);
  });

  it("moves Right to the row's expand control and Left back without browsing", async () => {
    await openGlobalJump();
    projectLink("other").focus();
    const scope = menu().dataset.list;
    const right = press("ArrowRight");
    expect(document.activeElement).toBe(expandControl("other"));
    expect(right.defaultPrevented).toBe(true);
    press("ArrowRight");
    expect(document.activeElement).toBe(expandControl("other"));
    press("ArrowLeft");
    expect(document.activeElement).toBe(projectLink("other"));
    press("ArrowLeft");
    expect(document.activeElement).toBe(projectLink("other"));
    expect(menu().dataset.list).toBe(scope);
    expect(state.go).not.toHaveBeenCalled();
  });

  it("wraps at the list boundary in the same column", async () => {
    await openGlobalJump();
    expect(focusSequence(["ArrowUp"])).toEqual(["project:device/other"]);
    expect(focusSequence(["ArrowDown", "ArrowRight", "ArrowUp"])).toEqual([
      "project:device/project", "expand:device/project", "expand:device/other",
    ]);
  });

  it("lands single-target rows on their link and keeps the wanted column past them", async () => {
    deliver([workspace({ name: "Build docs" })]);
    await openGlobalJump("Build");
    await vi.waitFor(() => expect(menu().querySelector('.tbmenu-list a[data-workspace="device/workspace"]')).not.toBeNull());
    expect(focusSequence(["ArrowDown", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowUp"])).toEqual([
      "project:device/project", "expand:device/project", "workspace:device/workspace", "expand:device/project",
      "expand:device/project", "project:device/project", "workspace:device/workspace", "project:device/project",
    ]);
  });

  it("leaves Left and Right to the search field's text editing", async () => {
    const filter = await openGlobalJump();
    filter.value = "Bu";
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      expect(press(key).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(filter);
    }
  });
});
