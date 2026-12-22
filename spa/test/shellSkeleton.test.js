// @vitest-environment jsdom
// The universal shell: the side panel and the page exist, the grid puts them
// where the architecture says, and every route paints into the page.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The one bridge this file's device answers through: a test that hands over
 *  a new `call` is that bridge answering differently, not another machine. */
const bridge = { call: null };

// jsdom gives import.meta.url an http origin, so the sources are read from the
// package root (vitest's cwd), as the other jsdom suites do.
const indexSource = readFileSync(resolve("index.html"), "utf8");
const shellCss = readFileSync(resolve("src/styles/shell.css"), "utf8");
const layoutCss = readFileSync(resolve("src/styles/layout.css"), "utf8");
const bodyHtml = indexSource.match(/<body>([\s\S]*)<\/body>/)[1];

// The feed the legacy-URL holding screen resolves against.
const feedItems = [
  { kind: "branch", project_id: "p-1", branch: "build/login", run_id: "run-1", worktree_id: "wt-1" },
];
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    fn({ items: feedItems, plans: [], runs: [], externalWorktrees: [], projects: [] });
    return () => {};
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: async () => [],
  dropFeedDevice: () => {},
}));

const { App, render } = await import("../src/app.js");
const { adoptDeviceSession, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
const { consoleHeadHtml } = await import("../src/core/console.js");
const { stopShell } = await import("../src/core/shell.js");
const { wipeCache } = await import("../src/core/localCache.js");

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const rpc = (method) => {
  if (method === "branch.get")
    return { kind: "branch", branch: "build/login", worktree_id: "wt-1", state: "building", stat: "+4 −1" };
  if (method === "task.get")
    return {
      task_id: "i-1",
      project_id: "p-1",
      goal: "Rebuild",
      state: "plan_review",
      docs_available: false,
      stages: [{ id: "s1", state: "planned" }],
      implementation_lineage: [],
      thread: { items: [] },
    };
  if (method === "task.stages")
    return { stages: [{ id: "s1", title: "First half", state: "planned", approval: "planned", execution: "pending" }] };
  return {};
};

const flush = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const root = () => document.getElementById("root");

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = bodyHtml;
  document.body.className = "";
  location.hash = "";
  App.gated = false;
  bridge.call = vi.fn(async (method, params) => rpc(method, params));
  App.poll = null;
  App.viewDispose = null;
  App.devices = [{ id: "dev-1", name: "This device", status: "online" }];
  App.selectedDeviceId = "dev-1";
});

/** A work route is about one machine: the view reads its caller off that
 *  device's context, so a surface case opens the device its route names. */
const openDevice = () =>
  adoptDeviceSession({
    deviceId: "dev-1",
    call: (...args) => bridge.call(...args),
    close: () => {},
    peer: () => {},
    onCarrier: () => {},
  });

afterEach(() => {
  if (document.body.classList.contains("settings-open")) {
    App.route = { name: "inbox" };
    render();
  }
  App.viewDispose?.();
  stopShell();
  if (App.poll) clearInterval(App.poll);
  App.poll = null;
  App.viewDispose = null;
  resetDeviceContexts();
});

describe("the shell's markup", () => {
  it("carries the side panel, the page, the console slot and the chrome that outlives views", () => {
    const regions = ["shell", "side-panel", "inbox-rail", "inbox-list", "conversation-host", "agent-rail", "task-chat",
      "view", "toolbar", "view-body", "dir-rail", "root", "console-region", "status-tools"];
    for (const id of regions) {
      expect([id, !!document.getElementById(id)]).toEqual([id, true]);
    }
    // The banners, the sheet scrim and the device picker survive the rebuild.
    for (const id of ["verbar", "scrim", "sheet", "connection-status"]) {
      expect([id, !!document.getElementById(id)]).toEqual([id, true]);
    }
    // Account lives at the foot of the inbox rail.
    expect(document.querySelector("#inbox-rail .inbox-foot #nav-account")).toBeTruthy();
    expect(document.getElementById("nav-account").tagName).toBe("BUTTON");
    expect(document.getElementById("nav-account").getAttribute("aria-label")).toBe("Settings");
    // The retired sidebar model is gone.
    expect(document.getElementById("sidebar")).toBeNull();
    expect(document.getElementById("side-open")).toBeNull();
    expect(document.getElementById("fab")).toBeNull();
  });

  it("stands the one conversation in the side panel, beside the list and outside the page", () => {
    const host = document.getElementById("conversation-host");
    expect(document.getElementById("agent-rail").parentElement).toBe(host);
    expect(document.getElementById("task-chat").parentElement).toBe(host);
    expect([...document.getElementById("side-panel").children].map((child) => child.id))
      .toEqual(["inbox-rail", "conversation-host"]);
    // The page is the toolbar, the body and the console, with the page's own
    // status over the console's bar. No conversation is a column of it.
    expect([...document.getElementById("view").children].map((child) => child.id))
      .toEqual(["toolbar", "view-body", "console-region", "status-tools"]);
    expect([...document.getElementById("view-body").children].map((child) => child.id)).toEqual(["dir-rail", "root"]);
  });

  it("gives the panel's opener a name, a target and a state before any script runs", () => {
    const opener = document.getElementById("inbox-open");
    expect(opener.getAttribute("aria-controls")).toBe("side-panel");
    expect(opener.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the shell's grid", () => {
  it("lays the side panel beside the page, and the page in three rows", () => {
    expect(shellCss).toMatch(/#shell \{[^}]*display:grid/);
    expect(shellCss).toMatch(/#shell \{[^}]*grid-template-columns:var\(--side-space, 0px\) minmax\(0, 1fr\)/);
    expect(shellCss).toMatch(/#view \{[^}]*grid-template-rows:auto minmax\(0, 1fr\) auto/);
    // The directory rail and the work: no third track for a rail on the right.
    expect(shellCss).toMatch(/#view-body \{[^}]*grid-template-columns:auto minmax\(0, 1fr\);/);
  });

  it("pins each region to its own track, so the page never lands in the panel's", () => {
    // The panel leaves the flow where it floats, and auto-placement would then
    // drop the page into the panel's empty track. Naming both tracks keeps the
    // page viewport-wide with the panel away.
    expect(layoutCss).toMatch(/#side-panel \{[^}]*grid-column:1/);
    expect(shellCss).toMatch(/#view \{[^}]*grid-column:2/);
  });

  it("sizes the panel's track by the layout, and gives a floating panel none", () => {
    expect(layoutCss).toMatch(/body\[data-layout="one"\] #shell \{[^}]*--side-space:clamp\(/);
    expect(layoutCss).toMatch(/body\[data-layout="two"\] #shell \{[^}]*--side-space:calc\(var\(--list-space\)/);
    expect(layoutCss).toMatch(/body\[data-layout="workspace"\] #shell \{[^}]*--side-space:0px/);
    const floating = layoutCss.match(/body\[data-layout="workspace"\] #side-panel \{[^}]*\}/)[0];
    expect(floating).toMatch(/position:absolute/);
    expect(floating).toMatch(/visibility:hidden/);
  });

  it("gives the view column one definite track, so the rail cannot be pushed off the frame", () => {
    // #view is a grid with named rows and, without this, an implicit `auto`
    // column — which sizes to the widest child's max-content. The toolbar is
    // that child (its 42% cap on each name is not a constraint an intrinsic
    // sizing pass can honour), so on a phone the whole view body rendered
    // wider than the viewport and the agent rail sat past the right edge,
    // clipped by #view's own overflow with no way to reach it.
    expect(shellCss).toMatch(/#view \{[^}]*grid-template-columns:minmax\(0, 1fr\)/);
  });

  it("keeps nothing of the right rail, the pins or the scrim", () => {
    for (const gone of ["--agent-strip", "--agent-rail-space", "--agent-panel", "--inbox-space", "--console-space",
      "#inbox-scrim", "#inbox-collapse", "inbox-transitioning", "data-panel-transition"]) {
      expect([gone, (shellCss + layoutCss).includes(gone)]).toEqual([gone, false]);
    }
    for (const id of ["inbox-scrim", "inbox-collapse", "inbox-pin"]) {
      expect([id, document.getElementById(id)]).toEqual([id, null]);
    }
  });

  it("paints the list on the inbox surface and the conversation on the chat surface, in every layout", () => {
    // Unconditional rules: no layout or width restyles either surface.
    expect(shellCss).toMatch(/\n#inbox-rail \{[^}]*background:var\(--inbox, var\(--panel\)\)/);
    expect(layoutCss).toMatch(/\n#conversation-host \{[^}]*background:var\(--chat, var\(--panel\)\)/);
    expect(layoutCss).toMatch(/\.splitmenu\.layout-menu \{[^}]*background:var\(--raised, var\(--panel\)\)/);
  });

  it("reaches every page through the one CSS entry, after the sheets it overrides", () => {
    const entry = readFileSync(resolve("src/styles.css"), "utf8");
    const imports = [...entry.matchAll(/^@import "\.\/styles\/([\w-]+)\.css";$/gm)].map((found) => found[1]);
    expect(imports).toContain("layout");
    expect(imports.indexOf("layout")).toBeGreaterThan(imports.indexOf("shell"));
    expect(imports.indexOf("layout")).toBeGreaterThan(imports.indexOf("toolbar"));
    expect(imports.indexOf("layout")).toBeGreaterThan(imports.indexOf("window-controls"));
  });

  it("gives the gate the whole frame", () => {
    const hidden = shellCss.match(/body\.gated[^{]*\{[^}]*display:none[^}]*\}/g).join("\n");
    for (const region of ["#global-controls", "#side-panel", "#toolbar", "#status-tools", "#console-region"]) {
      expect([region, hidden.includes(region)]).toEqual([region, true]);
    }
    // One track, not a panel's track at zero: a change in the number of tracks
    // cannot be animated, so the page does not slide over when the gate lifts.
    expect(shellCss).toMatch(/body\.gated #shell \{[^}]*grid-template-columns:minmax\(0, 1fr\)/);
    expect(shellCss).toMatch(/body\.gated #view \{[^}]*grid-column:1/);
  });

  it("moves nothing where motion is unwelcome or the page is only arriving", () => {
    // `transition:none` and not a zero duration: the app's global reduced
    // motion rule sets a .01ms duration with !important, which would leave an
    // outgoing pane visible for a frame.
    const still = layoutCss.match(/body\.layout-still :is\(([^)]*)\) \{[^}]*\}/);
    expect(still[0]).toMatch(/transition:none !important/);
    const reduced = layoutCss.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/)[0];
    expect(reduced).toMatch(/transition:none !important/);
    for (const moving of ["#shell", "#side-panel", "#inbox-rail", "#conversation-host"]) {
      expect([moving, still[1].includes(moving), reduced.includes(moving)]).toEqual([moving, true, true]);
    }
  });

  it("ties the hidden face's delayed visibility to the slide's own duration", () => {
    const outgoing = layoutCss.match(/\[data-panel-face="list"\] #conversation-host \{[^}]*\}/)[0];
    expect(outgoing).toMatch(/visibility:hidden/);
    expect(outgoing).toMatch(/transition-delay:0s, 0s, var\(--panel-motion\)/);
  });
});

describe("render dispatch", () => {
  it("lands the inbox route on the inbox surface", async () => {
    App.route = { name: "inbox" };
    render();
    await flush();
    expect(root().querySelector(".shell-stub")).toBeTruthy();
  });

  it("keeps a legacy branch conversation reachable, with its two tabs and the console slot", async () => {
    openDevice();
    App.route = { name: "branch", deviceId: "dev-1", projectId: "p-1", branch: "build/login", tab: "changes" };
    render();
    await flush();
    // The PAGE first — a shell case standing over a frame that never mounted
    // tests half of what it names, and passes (#36).
    expect(root().querySelector(".gitpane")).toBeTruthy();
    const tabs = [...document.querySelectorAll("#dir-rail [data-tab]")].map((cell) => cell.dataset.tab);
    expect(tabs).toEqual(["changes", "files"]);
    // Icon-only at every width: the words are the tooltip and the accessible
    // name, and the rail is a tablist rather than a row of links.
    expect(document.querySelector("#dir-rail [role='tablist']").getAttribute("aria-orientation")).toBe("vertical");
    expect(document.querySelector('#dir-rail [data-tab="files"]').textContent.trim()).toBe("");
    expect(document.querySelector("#conversation-host #agent-rail .rail-strip")).not.toBeNull();
    expect(root().classList.contains("surface")).toBe(true);
    // The console is reserved and shut.
    const bar = document.querySelector("#console-region .console-bar");
    expect(bar).toBeTruthy();
    expect(bar.getAttribute("aria-expanded")).toBe("false");
    // The row is tabs and nothing else: the identity and the status are the
    // toolbar's (core/toolbar.js), and the project cluster is gone.
    expect(root().querySelector("#branch-status")).toBeNull();
    expect(root().querySelector(".tabs-right")).toBeNull();
    expect(root().querySelector(".tback")).toBeNull();
  });

  it("navigates between the branch tabs by URL", async () => {
    openDevice();
    App.route = { name: "branch", deviceId: "dev-1", projectId: "p-1", branch: "build/login", tab: "changes" };
    render();
    await flush();
    document.querySelector('#dir-rail [data-tab="files"]').click();
    // The link the tab writes keeps the machine the surface is standing on.
    expect(location.hash).toBe("#/device/dev-1/project/p-1/branch/build%2Flogin/files");
  });

  it("keeps a legacy task transcript reachable, as two columns with no tabs", async () => {
    openDevice();
    App.route = { name: "task", deviceId: "dev-1", projectId: "p-1", id: "i-1" };
    render();
    await flush();
    expect(document.querySelector("#conversation-host #agent-rail .rail-strip")).not.toBeNull();
    expect(root().querySelector(".ivsplit")).toBeTruthy();
    expect(document.querySelector("#dir-rail").children).toHaveLength(0);
    expect(root().querySelector('[data-stage="s1"]').textContent).toContain("First half");
  });

  it("opens a direct archive route on the App settings page", async () => {
    App.route = { name: "account", page: "archive" };
    render();
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(root().querySelector("#app-settings-heading").textContent).toBe("Archived work");
    expect(root().querySelector('[data-settings-section="archive"]').getAttribute("aria-current")).toBe("page");
  });

  it("rewrites a legacy URL to the work item the feed says it is", async () => {
    App.route = { name: "resolve", kind: "run", id: "run-1", tab: "files" };
    render();
    await flush();
    expect(location.hash).toBe("#/project/p-1/branch/build%2Flogin/files");
  });

  it("lands a legacy URL nothing carries on the inbox", async () => {
    App.route = { name: "resolve", kind: "run", id: "run-gone", tab: "changes" };
    render();
    await flush();
    expect(location.hash).toBe("#/inbox");
  });

  it("hands each view a clean #root and runs the outgoing view's teardown", async () => {
    openDevice();
    App.route = { name: "branch", deviceId: "dev-1", projectId: "p-1", branch: "build/login", tab: "changes" };
    render();
    await flush();
    expect(document.querySelector("#dir-rail").children.length).toBeGreaterThan(0);
    App.route = { name: "inbox" };
    render();
    expect(document.getElementById("console-region").innerHTML).toBe("");
    expect(document.querySelector("#dir-rail").children.length).toBe(0);
    expect(App.poll).toBeNull();
  });

  // A device's settings are configuration, not a place: they open OVER the branch and the
  // branch keeps running underneath. The teardown above is what a NAVIGATION
  // does; opening a modal is not one, and the console's sessions, the rail and
  // every read the page holds are still there when it closes.
  it("opens device settings over the standing page without taking it down", async () => {
    openDevice();
    App.route = { name: "branch", deviceId: "dev-1", projectId: "p-1", branch: "build/login", tab: "changes" };
    render();
    await flush();
    expect(root().querySelector(".gitpane")).toBeTruthy();
    const console = document.getElementById("console-region").innerHTML;
    expect(console).not.toBe("");
    App.route = { name: "device", id: "dev-1" };
    render();
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    // The page under the scrim is still the branch's, not a rebuilt frame.
    expect(root().querySelector(".gitpane")).toBeTruthy();
    expect(document.getElementById("console-region").innerHTML).toBe(console);
    expect(document.querySelector("#conversation-host #agent-rail .rail-strip")).not.toBeNull();
  });
});

describe("the console", () => {
  it("renders its head into the region the skeleton gives it", () => {
    const region = document.getElementById("console-region");
    region.innerHTML = `<div class="console"><div class="console-head">${consoleHeadHtml("collapsed")}</div></div>`;
    expect(region.querySelector(".console-head #console-toggle")).toBeTruthy();
    expect(region.querySelector(".console-head .console-tabs")).toBeTruthy();
  });

  it("takes the bottom row of the page, and overlays it at full size", () => {
    expect(shellCss).toMatch(/#console-region \{[^}]*height:var\(--console-bar\)/);
    expect(shellCss).toMatch(/#console-region\[data-size="half"\] \{[^}]*height:var\(--console-half\)/);
    const full = shellCss.match(/#console-region\[data-size="full"\] \{[^}]*\}/)[0];
    expect(full).toMatch(/position:absolute/);
    // …and never over the toolbar: where you are standing stays legible under
    // an open console. Nothing stands beside it any more, so it takes the width.
    expect(full).toMatch(/top:var\(--toolbar-h\)/);
    expect(full).toMatch(/left:0; right:0/);
  });

  it("leaves the end of its bar to the page's status", () => {
    expect(layoutCss).toMatch(/#status-tools \{[^}]*position:absolute[^}]*height:var\(--console-bar\)/);
    expect(layoutCss).toMatch(/#view \.console-head \{[^}]*padding-right:calc\(var\(--status-room\) \+ 8px\)/);
  });
});
