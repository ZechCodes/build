// @vitest-environment jsdom
// Where the box you write in lives.
//
// It used to be the last thing in the timeline, so it scrolled away with the
// conversation: reading back through a thread took the composer off screen, and
// a message typed into a grown box pushed its own bottom edge past the panel.
//
// The panel is a column now — head, thread, composer — and only the middle row
// scrolls. The composer is a SIBLING of the scroller, pinned to the panel's
// bottom edge, so growth takes its room from the thread above and the box's
// bottom edge never moves.

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

// The rail paints from the cache: give the modules a database before they are
// imported, and the work item a place to be read from.
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

/** The one bridge this file's device answers through: a test that hands over
 *  a new `call` is that bridge answering differently, not another machine. */
const bridge = { call: null };

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const shellCss = readFileSync(resolve("src/styles/shell.css"), "utf8");
const composerCss = readFileSync(resolve("src/styles/composer.css"), "utf8");

vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: () => () => {},
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: async () => [],
}));
vi.mock("../src/core/inboxView.js", () => ({
  markSeen: async () => {},
  noteSelfAction: async () => {},
  mountInboxList: () => {},
  inboxListRouteChanged: () => {},
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {}, notifySuccess: () => {} }));
const mountAgentTab = vi.fn(() => ({ dispose: () => {} }));
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: (...args) => mountAgentTab(...args) }));

const { App } = await import("../src/app.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { wipeCache } = await import("../src/core/localCache.js");
const { writeRailWorkItem } = await import("./railCacheFixture.js");

const message = (body) => ({ type: "message", data: { role: "agent", body, sequence: body.length } });

const branchRow = (items = []) => ({
  kind: "branch",
  project_id: "p1",
  branch: "build/login",
  run_id: "run-3",
  worktree_id: "wt-3",
  agents: [{ id: "ag-1", ordinal: 1, provider: "claude", state: "live", unread_count: 0, working: false }],
  run: { run_id: "run-3", thread: { items, sessions: [] } },
});

let payload = branchRow();
let rail = null;

// The rail settles over the disk: its row, and the conversation in it —
// every record it opens is a turn.
const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise((done) => setTimeout(done, 0));
};

const panel = () => document.getElementById("rail-panel");
const tuiToggle = () => panel().querySelector(".rail-tui");
const scroller = () => document.getElementById("rail-body");
const footer = () => document.getElementById("rail-footer");
const composerRow = () => document.getElementById("rail-composer");

const mount = async () => {
  await writeRailWorkItem(payload);
  rail = mountAgentRail(document.getElementById("agent-rail"), {
    kind: "branch",
    deviceId: "dev-1",
    projectId: "p1",
    branch: "build/login",
    // A standalone mount brings its own caller: the rail makes its repository
    // over the machine it was handed, not over an ambient one.
    call: (method, params) => bridge.call(method, params),
  });
  await flush();
};

beforeEach(async () => {
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  await wipeCache();
  resetAgentRailMemory();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  mountAgentTab.mockClear();
  payload = branchRow();
  bridge.call = vi.fn(async () => ({}));
});

afterEach(() => {
  if (rail) rail.dispose();
  rail = null;
  vi.useRealTimers();
});

describe("the conversation panel's column", () => {
  it("puts the composer beside the scroller, not inside it", async () => {
    await mount();
    expect(composerRow()).toBeTruthy();
    expect(scroller().contains(composerRow())).toBe(false);
    expect(composerRow().parentElement).toBe(footer());
    expect(footer().parentElement).toBe(panel());
    expect(scroller().parentElement).toBe(panel());
  });

  it("lays the activity panel under the header, outside the scroller and the footer", async () => {
    await mount();
    const [head, activity, body, foot] = panel().children;
    expect(panel().children).toHaveLength(4);
    expect(head.classList.contains("rail-head")).toBe(true);
    expect(activity.classList.contains("floating-panels")).toBe(true);
    expect(body).toBe(scroller());
    expect(foot).toBe(footer());
  });

  it("leaves the scroller holding the conversation and nothing else", async () => {
    payload = branchRow([message("the agent replied")]);
    await mount();
    expect(scroller().querySelector(".thread-composer")).toBe(null);
    expect(scroller().querySelector("#railinput")).toBe(null);
    expect(scroller().textContent).toContain("the agent replied");
    expect(composerRow().querySelector("#railinput")).toBeTruthy();
  });

  it("keeps the pinned box through a repaint of the thread under it", async () => {
    await mount();
    const input = document.getElementById("railinput");
    input.focus();
    input.value = "half a thought";

    payload = branchRow([message("the agent replied")]);
    await writeRailWorkItem(payload);
    await flush();

    expect(document.getElementById("railinput")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("half a thought");
    expect(scroller().textContent).toContain("the agent replied");
  });

  // A second agent arriving on the branch — added from another device, or by a
  // dispatch — moves the strip, not the box being typed into.
  it("keeps the pinned box through a row that brings another agent", async () => {
    await mount();
    const input = document.getElementById("railinput");
    input.value = "half a thought";

    payload = branchRow();
    payload.agents = [...payload.agents, { ...payload.agents[0], id: "ag-2", ordinal: 2 }];
    await writeRailWorkItem(payload);
    await flush();

    expect(document.getElementById("railinput")).toBe(input);
    expect(input.value).toBe("half a thought");
    expect(input.placeholder).toBe("Message Claude…");
  });

  it("gives the PTY the whole panel: no composer beside the agent's screen", async () => {
    await mount();
    tuiToggle().click();
    await flush();
    expect(composerRow()).toBe(null);
    expect(scroller().classList.contains("rail-body-tui")).toBe(true);

    tuiToggle().click();
    await flush();
    expect(composerRow()).toBeTruthy();
    expect(scroller().contains(composerRow())).toBe(false);
  });

  it("brings the draft back with the box when the panel returns from the terminal", async () => {
    await mount();
    document.getElementById("railinput").value = "unsent words";
    document.getElementById("railinput").dispatchEvent(new Event("input", { bubbles: true }));

    tuiToggle().click();
    await flush();
    tuiToggle().click();
    await flush();

    expect(document.getElementById("railinput").value).toBe("unsent words");
  });

  it("still sends what the pinned box holds", async () => {
    await mount();
    document.getElementById("railinput").value = "ship it";
    document.getElementById("railsend").click();
    await flush();

    const post = bridge.call.mock.calls.find(([method]) => method === "thread.post");
    expect(post[1]).toMatchObject({ entity_id: "run-3", agent_id: "ag-1", body: "ship it" });
  });
});

describe("the panel's stylesheet", () => {
  const panelRule = () => shellCss.match(/^\.rail-panel \{[^}]*\}/m)[0];
  const headRule = () => shellCss.match(/\.rail-head \{[^}]*\}/)[0];
  const bodyRule = () => shellCss.match(/\.rail-body \{[^}]*\}/)[0];
  const footerRule = () => shellCss.match(/\.rail-footer \{[^}]*\}/)[0];
  const openComposerRule = () => composerCss.match(/\.composer\.composer-row\.is-expanded \{[^}]*\}/)[0];

  it("makes the panel a column whose middle row is the only scroller", () => {
    expect(panelRule()).toMatch(/display:flex/);
    expect(panelRule()).toMatch(/flex-direction:column/);
    expect(bodyRule()).toMatch(/flex:1 1 auto/);
    expect(bodyRule()).toMatch(/overflow-y:auto/);
    expect(bodyRule()).toMatch(/min-height:0/);
  });

  it("holds the glass header and composer over the scrolling conversation", () => {
    expect(headRule()).toMatch(/position:absolute/);
    expect(footerRule()).toMatch(/position:absolute/);
  });

  // Growth has to stop somewhere: a pasted paragraph that kept growing would
  // swallow the conversation it is a reply to.
  it("caps how far the box may grow upward", () => {
    expect(openComposerRule()).toMatch(/max-height:calc\(var\(--composer-text-max, 40dvh\)/);
  });
});
