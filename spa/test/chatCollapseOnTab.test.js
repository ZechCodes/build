// @vitest-environment jsdom
// #62. The maintainer, on their phone with an agent's chat open on a workspace
// page: "On mobile, where the chat takes up the full width of the viewport,
// tapping a tab should collapse the chat. So if I'm looking at this chat and
// then tap 'Tasks' it should collapse so I can see the tasks." And then:
// "That needs to go for deep links too. Very confusing that tapping them
// doesn't collapse the chat."
//
// So the rule is not about tabs. Since #1661 the chat lives in the inbox panel,
// and where that panel floats it is laid OVER the page: ANY navigation from
// inside it changes a page the reader cannot see, so the panel is put away.
// Docked beside the page it takes nothing away, so it stays.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DESKTOP, EMPTY_FEED, PHONE, adoptDevice, resetShellPage, widthIs } from "./shellHostFixture.js";

const dispose = vi.fn();
const mountAgentRail = vi.fn(() => ({ dispose }));
vi.mock("../src/core/agentRail.js", () => ({ mountAgentRail: (...args) => mountAgentRail(...args) }));
vi.mock("../src/core/console.js", () => ({ mountConsole: () => ({ dispose: () => {} }) }));
vi.mock("../src/core/taskFeed.js", () => EMPTY_FEED);

const { collapseChatOverPage, standShell, stopShell } = await import("../src/core/shell.js");
const layout = await import("../src/core/layoutController.js");
const { wipeUiRecords } = await import("../src/core/localUiStore.js");
const { adoptDeviceSession, resetDeviceContexts } = await import("../src/core/deviceContexts.js");

const WORKSPACE = { name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId: "w-1" };
const TASK = { name: "trackerTask", deviceId: "dev-1", projectId: "p-1", taskId: "i-1" };
const panelIsOpen = () => document.body.classList.contains("panel-open");

async function standAt(width, route) {
  resetShellPage(width);
  // The UI store keeps its open database across changes of the fake IDB factory.
  await wipeUiRecords();
  await layout.initLayout();
  adoptDevice(adoptDeviceSession);
  standShell(route);
}

beforeEach(() => {
  dispose.mockClear();
  mountAgentRail.mockClear();
});

afterEach(async () => {
  stopShell();
  layout.disposeLayout();
  resetDeviceContexts();
  await layout.layoutSettled();
});

describe("a navigation with the panel open", () => {
  it("puts the floating panel away on a phone", async () => {
    await standAt(PHONE, WORKSPACE);
    layout.setPanelOpen(true);
    standShell({ ...WORKSPACE }); // painting again is not moving
    expect(panelIsOpen()).toBe(true);
    standShell(TASK);
    expect(panelIsOpen()).toBe(false);
  });

  it("puts it away at any width when the reader chose the floating layout", async () => {
    await standAt(DESKTOP, WORKSPACE);
    layout.setLayoutPreference("workspace");
    layout.setPanelOpen(true);
    standShell(TASK);
    expect(panelIsOpen()).toBe(false);
  });

  it("leaves a docked panel alone, where it covers nothing", async () => {
    await standAt(DESKTOP, WORKSPACE);
    layout.revealFace("detail");
    standShell(TASK);
    expect(document.body.dataset).toMatchObject({ layout: "one", panelFace: "detail" });
    expect(document.querySelector("#side-panel").hasAttribute("inert")).toBe(false);
  });

  // A deep link out of the conversation — a task line, an action line, a
  // link the markdown renderer produced. The rule is at the route change, so a
  // link nobody thought of behaves like the rest.
  it("puts it away for a deep link, not only a tab", async () => {
    await standAt(PHONE, WORKSPACE);
    layout.revealFace("detail");
    standShell({ ...TASK, taskId: "i-9" });
    expect(panelIsOpen()).toBe(false);
  });

  // Nothing is unmounted, so the same conversation is one press away at the
  // place the reader left it.
  it("keeps the rail standing, so the panel reopens on the same chat", async () => {
    await standAt(PHONE, { ...WORKSPACE, tab: "changes" });
    layout.revealFace("detail");
    const mounts = mountAgentRail.mock.calls.length;
    standShell({ ...WORKSPACE, tab: "files" }); // same workspace, same conversation
    expect(panelIsOpen()).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    expect(mountAgentRail.mock.calls.length).toBe(mounts);
    expect(document.body.dataset.panelFace).toBe("detail");
  });

  // A URL that names a conversation is ASKING for the panel.
  it("opens the panel on the conversation a link names", async () => {
    await standAt(PHONE, WORKSPACE);
    standShell({ ...WORKSPACE, workspaceId: "w-2", agent: "agent-7" });
    expect(mountAgentRail.mock.calls.at(-1)[1].openAgentId).toBe("agent-7");
    expect(panelIsOpen()).toBe(true);
    expect(document.body.dataset.panelFace).toBe("detail");
  });
});

describe("the collapse itself", () => {
  it("asks nothing of a route that stands on no conversation", async () => {
    await standAt(PHONE, { name: "inbox" });
    layout.setPanelOpen(true);
    expect(collapseChatOverPage()).toBe(true);
    expect(panelIsOpen()).toBe(false);
  });

  it("says whether the panel was over the page, which is what a caller acts on", async () => {
    await standAt(PHONE, WORKSPACE);
    expect(collapseChatOverPage()).toBe(true);
    widthIs(DESKTOP);
    expect(collapseChatOverPage()).toBe(false);
  });
});
