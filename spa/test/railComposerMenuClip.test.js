// @vitest-environment jsdom
// How far the composer's model settings may reach. They are wider than the
// button that opens them, so they stand on the page's body, where no box of the
// panel can clip them. The boxes themselves stay unclipped for the tooltips and
// focus rings on the row.

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const bridge = { call: null };

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const shellCss = readFileSync(resolve("src/styles/shell.css"), "utf8");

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
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: () => ({ dispose: () => {} }) }));

await import("../src/app.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { mountComposerModelMenu } = await import("../src/core/composer.js");
const { wipeCache } = await import("../src/core/localCache.js");
const { writeRailWorkItem } = await import("./railCacheFixture.js");
const { settingsButton, settingsPopover } = await import("./composerSettingsControl.js");

const CATALOG = {
  default_provider: "claude",
  providers: [{
    id: "claude",
    label: "Claude Code",
    models: [
      { id: "claude-opus-5", label: "Claude Opus 5", supports_effort: true },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supports_effort: true },
    ],
    efforts: ["low", "high"],
  }],
};

const branchRow = () => ({
  kind: "branch",
  project_id: "p1",
  branch: "build/login",
  run_id: "run-3",
  worktree_id: "wt-3",
  agents: [{ id: "ag-1", ordinal: 1, provider: "claude", state: "live", unread_count: 0, working: false }],
  run: { run_id: "run-3", thread: { items: [], sessions: [] } },
});

let rail = null;

const panel = () => document.getElementById("rail-panel");

/** The rail's own composer under ag-1's conversation, with its settings painted
 *  on it. The rail reads its agents off the cache, so the row goes there, and
 *  the agent's bubble says the conversation is up rather than the new-agent
 *  panel (#258). The rail asks its device for the catalog and this mount has no
 *  device, so the settings are hung here the way the rail hangs them once its
 *  answer lands. */
const mountRailWithSettings = async () => {
  await writeRailWorkItem(branchRow());
  rail = mountAgentRail(document.getElementById("agent-rail"), {
    kind: "branch",
    deviceId: "dev-1",
    projectId: "p1",
    branch: "build/login",
    call: (method, params) => bridge.call(method, params),
  });
  await vi.waitFor(() => {
    expect(document.querySelector('#agent-rail [data-bubble="agent"][data-agent="ag-1"]')).toBeTruthy();
    expect(panel()?.querySelector("#railinputmodel")).toBeTruthy();
  });
  mountComposerModelMenu(panel(), {
    ids: { input: "railinput", send: "railsend", hint: "railhint" },
    onChoose: () => {},
  }).set(CATALOG, "claude", { provider: "claude", model: "claude-haiku-4-5", effort: "high" });
};

beforeEach(async () => {
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  resetAgentRailMemory();
  await wipeCache();
  bridge.call = vi.fn(async () => ({}));
});

afterEach(() => {
  if (rail) rail.dispose();
  rail = null;
});

describe("the model settings on the composer's row", () => {
  it("open outside every box of the panel, so none of them can cut it", async () => {
    await mountRailWithSettings();
    settingsButton(panel()).click();
    expect(settingsPopover()).not.toBeNull();
    expect(settingsPopover().parentElement).toBe(document.body);
  });
});

describe("the rail composer's stylesheet", () => {
  const threadComposerRule = () => shellCss.match(/\.rail-composer \.thread-composer \{[^}]*\}/)[0];
  const composerBoxRule = () => shellCss.match(/\.rail-composer \.composer \{[^}]*\}/)[0];

  it("cuts nothing off at the composer's edge", () => {
    expect(threadComposerRule()).not.toMatch(/overflow:(hidden|clip|auto|scroll)/);
    expect(composerBoxRule()).not.toMatch(/overflow:(hidden|clip|auto|scroll)/);
  });
});
