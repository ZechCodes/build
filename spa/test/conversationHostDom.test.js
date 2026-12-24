// @vitest-environment jsdom
// #1667: one conversation host for the whole app. A row of the list opens its
// conversation in the panel's detail pane, whichever page stands behind it:
// an agent's chat through the shell, a task's discussion through the task
// chat. Back returns to the list, Open in project moves the page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP, EMPTY_FEED, MEDIUM, PHONE, adoptDevice, resetShellPage, widthIs } from "./shellHostFixture.js";

const mountAgentRail = vi.fn((host) => {
  host.innerHTML = `<header class="rail-head"><button data-chat-back>Inbox</button>
    <a data-chat-open-project href="#/elsewhere">Open in project</a>
    <a data-chat-head-link class="to-project" href="${hashFromRoute({ name: "project", deviceId: "dev-1", projectId: "p-1" })}">Project</a>
    <a data-chat-head-link class="to-scope" href="${hashFromRoute(workspace("w-2", { agent: "agent-2" }))}">Workspace</a>
    </header><textarea></textarea>`;
  return { dispose: vi.fn(() => { host.innerHTML = ""; }), setAgentView: vi.fn(() => true), hostChanged: vi.fn() };
});
vi.mock("../src/core/agentRail.js", () => ({ mountAgentRail: (...args) => mountAgentRail(...args) }));
vi.mock("../src/core/console.js", () => ({ mountConsole: () => ({ dispose: vi.fn() }) }));
const feedListeners = new Set();
vi.mock("../src/core/taskFeed.js", () => ({
  ...EMPTY_FEED,
  subscribeFeed: (fn) => {
    feedListeners.add(fn);
    fn({ items: [], projects: [], revision: 1 });
    return () => feedListeners.delete(fn);
  },
}));

const shell = await import("../src/core/shell.js");
const layout = await import("../src/core/layoutController.js");
const host = await import("../src/core/conversationHost.js");
const { adoptDeviceSession, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
const { App } = await import("../src/app.js");
const { hashFromRoute, routeFromHash } = await import("../src/core/router.js");
const { chatRowKey } = await import("../src/core/inboxConversations.js");
const { surfaceContext } = await import("../src/core/surfaceContext.js");
const { writeCached } = await import("../src/core/localCache.js");

const workspace = (workspaceId, more = {}) =>
  ({ name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId, tab: "changes", ...more });
const chatRow = (workspaceId, agentId) => ({
  key: chatRowKey("dev-1/p-1", agentId), kind: "chat", agentId, deviceId: "dev-1", projectId: "p-1",
  projectKey: "dev-1/p-1", workspaceId, route: workspace(workspaceId, { agent: agentId }),
});
const taskRow = (taskId) => ({
  key: `task:${taskId}`, kind: "trackerTask", taskId, deviceId: "dev-1", projectId: "p-1", projectKey: "dev-1/p-1",
  route: { name: "trackerTask", deviceId: "dev-1", projectId: "p-1", taskId },
});

const taskChats = [];
const mountTaskChat = vi.fn((element, options) => {
  element.innerHTML = `<header><span data-task-chat-header-slot></span></header><textarea></textarea>`;
  const chat = {
    options,
    setHeader: vi.fn(),
    feedMoved: vi.fn(),
    visibilityChanged: vi.fn(),
    focusComposer: vi.fn(() => element.querySelector("textarea").focus()),
    dispose: vi.fn(() => { element.innerHTML = ""; }),
  };
  taskChats.push(chat);
  return chat;
});

const hostEl = () => document.querySelector("#conversation-host");
const face = () => document.body.dataset.panelFace;
const listRows = (...keys) => {
  document.querySelector("#inbox-rail").innerHTML = `<div id="inbox-list">${keys.map((key) =>
    `<div class="conversation-row" data-key='${key}'><button>row</button></div>`).join("")}</div>`;
};
/** The control of a row: the row itself is a box around it, as the list draws it. */
const rowFor = (key) => [...document.querySelectorAll(".conversation-row")]
  .find((row) => row.dataset.key === key).querySelector("button");
const frames = async (count = 3) => {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
};

function standOn(route) {
  history.replaceState(null, "", hashFromRoute(route));
  App.route = routeFromHash(location.hash);
  return shell.standShell(App.route);
}

let stopHost = null;
const navigate = (route) => {
  standOn(route);
  return true;
};

/** Two columns is the reader's choice here, so the width alone decides: side
 *  by side on a desktop, one panel below that, floating on a phone. */
async function mountAt(width = DESKTOP, options = {}) {
  resetShellPage(width);
  await layout.initLayout();
  layout.setLayoutPreference("two");
  adoptDevice(adoptDeviceSession);
  stopHost = host.initConversationHost({ mountTaskChat, navigate, ...options });
}

beforeEach(async () => {
  vi.clearAllMocks();
  taskChats.length = 0;
  feedListeners.clear();
  App.gated = false;
  await mountAt();
  standOn(workspace("w-1"));
});

afterEach(() => {
  stopHost?.();
  shell.stopShell();
  layout.disposeLayout();
  resetDeviceContexts();
});

describe("the conversation host with nothing chosen", () => {
  it("says so, and names no conversation", () => {
    expect(hostEl().dataset.conversation).toBe("none");
    expect(host.selectedConversationKey()).toBeNull();
  });

  it("uses the compact header only where list and detail stand side by side", () => {
    expect(hostEl().dataset.header).toBe("compact");
    widthIs(MEDIUM);
    expect(hostEl().dataset.header).toBe("single");
    widthIs(PHONE);
    expect(hostEl().dataset.header).toBe("single");
  });
});

describe("opening an agent's conversation", () => {
  it("stands it in the host without moving the page", () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    expect(mountAgentRail.mock.calls.at(-1)[1]).toMatchObject({ workspaceId: "w-2", openAgentId: "agent-2", hosted: true });
    expect(location.hash).toBe(hashFromRoute(workspace("w-1")));
    expect(hostEl().dataset.conversation).toBe("agent");
    expect(host.selectedConversationKey()).toBe(chatRowKey("dev-1/p-1", "agent-2"));
  });

  it("keeps the page's URL and selection when Projects opens a conversation over its own page", () => {
    const pageRoute = workspace("w-1", { agent: "page-agent" });
    const pageSelection = standOn(pageRoute);
    const origin = { key: "project-agent:dev-1/p-1", projectKey: "dev-1/p-1" };
    host.openConversation(chatRow("w-1", "selected-agent"), { projectOrigin: origin });
    const rail = mountAgentRail.mock.calls.at(-1)[1];
    expect(rail.selection).not.toBe(pageSelection);
    rail.selection.set("selected-agent");
    expect(shell.standShell(App.route)).toBe(pageSelection);
    expect(shell.chosenChat()).toMatchObject({ agentId: "selected-agent", projectOrigin: origin });
    expect(location.hash).toBe(hashFromRoute(pageRoute));
    host.closeConversation();
    host.openConversation(taskRow("t-7"), { projectOrigin: { ...origin, key: "task:t-7" } });
    host.closeConversation();
    expect(location.hash).toBe(hashFromRoute(pageRoute));
  });

  it("tells its subscribers, until they leave", () => {
    const heard = vi.fn();
    const leave = host.subscribeConversation(heard);
    host.openConversation(chatRow("w-2", "agent-2"));
    expect(heard).toHaveBeenCalled();
    leave();
    heard.mockClear();
    host.openConversation(chatRow("w-3", "agent-3"));
    expect(heard).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on the list where both stand side by side", async () => {
    listRows(chatRowKey("dev-1/p-1", "agent-2"));
    const row = rowFor(chatRowKey("dev-1/p-1", "agent-2"));
    row.focus();
    host.openConversation(chatRow("w-2", "agent-2"));
    await frames();
    expect(document.activeElement).toBe(row);
  });

  it("moves focus into the conversation on a single panel", async () => {
    widthIs(MEDIUM);
    host.openConversation(chatRow("w-2", "agent-2"));
    await frames();
    expect(face()).toBe("detail");
    expect(document.activeElement).toBe(document.querySelector("#agent-rail textarea"));
  });

  it("goes to the composer, not to an alert's answer above it", async () => {
    widthIs(MEDIUM);
    mountAgentRail.mockImplementationOnce((element) => {
      element.innerHTML = `<header class="rail-head"></header><div data-alert-panel><textarea></textarea></div><textarea id="reply"></textarea>`;
      return { dispose: vi.fn(), setAgentView: vi.fn(() => true), hostChanged: vi.fn() };
    });
    host.openConversation(chatRow("w-2", "agent-2"));
    await frames();
    expect(document.activeElement.id).toBe("reply");
  });

  describe("whose rail stands up late (a project's, found in the cache)", () => {
    const projectRow = {
      key: chatRowKey("dev-1/p-1", "agent-9"), kind: "chat", agentId: "agent-9", deviceId: "dev-1", projectId: "p-1",
      projectKey: "dev-1/p-1", workspaceId: null,
      route: { name: "project", deviceId: "dev-1", projectId: "p-1", agent: "agent-9" },
    };
    const composer = () => document.querySelector("#agent-rail textarea");

    beforeEach(async () => {
      widthIs(MEDIUM);
      await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" },
        [{ project_id: "p-1", id: "p-1", entity_id: "owner-1", name: "Line" }]);
      listRows(projectRow.key);
      rowFor(projectRow.key).focus();
      mountAgentRail.mockClear();
    });

    it("holds focus on the panel, off the row that left, then gives it to the composer", async () => {
      host.openConversation(projectRow);
      expect(mountAgentRail).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(hostEl());
      // Longer than the frames a move of focus keeps asking for.
      await frames(16);
      await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalled());
      expect(document.activeElement).toBe(composer());
    });

    it("goes back to the list from the head that stands in for it", () => {
      host.openConversation(projectRow);
      hostEl().querySelector("[data-chat-waiting] [data-chat-back]").click();
      expect(face()).toBe("list");
      expect(host.selectedConversationKey()).toBe(projectRow.key);
    });

    it("leaves focus where the reader took it meanwhile", async () => {
      document.querySelector("#root").innerHTML = "<button id='elsewhere'>Elsewhere</button>";
      host.openConversation(projectRow);
      document.querySelector("#elsewhere").focus();
      await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalled());
      await frames();
      expect(document.activeElement).toBe(document.querySelector("#elsewhere"));
    });

    it("leaves focus on the panel where typing is on glass", async () => {
      window.matchMedia = (query) => ({ matches: query === "(pointer: coarse)" });
      try {
        host.openConversation(projectRow);
        await vi.waitFor(() => expect(mountAgentRail).toHaveBeenCalled());
        await frames();
        expect(document.activeElement).toBe(hostEl());
      } finally {
        delete window.matchMedia;
      }
    });
  });

  it("waits on the panel while the conversation has a head and no composer, not on a head it will repaint", async () => {
    widthIs(MEDIUM);
    mountAgentRail.mockImplementationOnce((element) => {
      element.innerHTML = `<header class="rail-head"><button data-chat-back>Inbox</button></header>`;
      return { dispose: vi.fn(), setAgentView: vi.fn(() => true), hostChanged: vi.fn() };
    });
    host.openConversation(chatRow("w-2", "agent-2"));
    // Longer than the frames a move of focus keeps asking for.
    await frames(16);
    expect(document.activeElement).toBe(hostEl());
    document.querySelector("#agent-rail").innerHTML = `<header class="rail-head"><button data-chat-back>Inbox</button></header><textarea></textarea>`;
    await frames(2);
    expect(document.activeElement).toBe(document.querySelector("#agent-rail textarea"));
  });

  it("leaves focus alone when asked to", async () => {
    widthIs(MEDIUM);
    host.openConversation(chatRow("w-2", "agent-2"), { focus: false });
    await frames();
    expect(document.querySelector("#agent-rail").contains(document.activeElement)).toBe(false);
  });
});

describe("opening a task's discussion", () => {
  it("mounts the task chat over the task's machine, with the layout button in its header", () => {
    host.openConversation(taskRow("t-7"));
    expect(mountTaskChat).toHaveBeenCalledTimes(1);
    const [element, options] = mountTaskChat.mock.calls[0];
    expect(element).toBe(document.querySelector("#task-chat"));
    expect(options).toMatchObject({
      deviceId: "dev-1", projectId: "p-1", projectKey: "dev-1/p-1", taskId: "t-7", header: "compact", hosted: true,
    });
    const machine = surfaceContext({ deviceId: "dev-1" });
    expect(typeof options.callRpc).toBe("function");
    expect(options.callRpc).toBe(machine.rpc);
    expect(options.writeOperations).toBe(machine.writeOperations);
    expect(options.feed()).toMatchObject({ revision: 1 });
    expect(element.querySelector("[data-task-chat-header-slot] [data-layout-menu]")).not.toBeNull();
    expect(hostEl().dataset.conversation).toBe("task");
    expect(host.selectedConversationKey()).toBe("task:t-7");
    expect(location.hash).toBe(hashFromRoute(workspace("w-1")));
  });

  it("lets go of the agent conversation that was chosen", () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    host.openConversation(taskRow("t-7"));
    expect(shell.chosenChat()).toBeNull();
    expect(host.selectedConversationKey()).toBe("task:t-7");
  });

  it("keeps the mounted chat when the same task is opened again", () => {
    host.openConversation(taskRow("t-7"));
    layout.revealFace("list");
    host.openConversation(taskRow("t-7"));
    expect(mountTaskChat).toHaveBeenCalledTimes(1);
    expect(face()).toBe("detail");
  });

  it("mounts one chat per task, disposing the last", () => {
    host.openConversation(taskRow("t-7"));
    host.openConversation(taskRow("t-8"));
    expect(taskChats[0].dispose).toHaveBeenCalledTimes(1);
    expect(mountTaskChat.mock.calls[1][1].taskId).toBe("t-8");
  });

  it("gives way to an agent conversation, from a row or a link", () => {
    host.openConversation(taskRow("t-7"));
    host.openConversation(chatRow("w-2", "agent-2"));
    expect(taskChats[0].dispose).toHaveBeenCalledTimes(1);
    expect(hostEl().dataset.conversation).toBe("agent");

    host.openConversation(taskRow("t-8"));
    standOn(workspace("w-3", { agent: "agent-3" }));
    expect(taskChats[1].dispose).toHaveBeenCalledTimes(1);
    expect(host.selectedConversationKey()).toBe(chatRowKey("dev-1/p-1", "agent-3"));
  });

  it("suspends task reads immediately on Back and when the floating panel closes", () => {
    widthIs(MEDIUM);
    host.openConversation(taskRow("t-7"));
    const chat = taskChats[0];
    expect(chat.options.shown()).toBe(true);
    chat.visibilityChanged.mockClear();
    chat.options.onBack();
    expect(chat.options.shown()).toBe(false);
    expect(chat.visibilityChanged).toHaveBeenCalledTimes(1);
    host.openConversation(taskRow("t-7"));
    expect(chat.options.shown()).toBe(true);
    expect(chat.visibilityChanged).toHaveBeenCalledTimes(2);
    layout.setLayoutPreference("workspace");
    layout.setPanelOpen(true);
    chat.visibilityChanged.mockClear();
    layout.setPanelOpen(false);
    expect(chat.options.shown()).toBe(false);
    expect(chat.visibilityChanged).toHaveBeenCalledTimes(1);
    layout.setPanelOpen(true);
    expect(chat.options.shown()).toBe(true);
    expect(chat.visibilityChanged).toHaveBeenCalledTimes(2);
    expect(mountTaskChat).toHaveBeenCalledTimes(1);
  });

  it("follows the layout with its header, without mounting again", () => {
    host.openConversation(taskRow("t-7"));
    widthIs(MEDIUM);
    expect(taskChats[0].setHeader).toHaveBeenLastCalledWith("single");
    widthIs(DESKTOP);
    expect(taskChats[0].setHeader).toHaveBeenLastCalledWith("compact");
    expect(mountTaskChat).toHaveBeenCalledTimes(1);
  });

  it("hands every feed update to the chat, and none after it is gone", () => {
    host.openConversation(taskRow("t-7"));
    for (const listener of [...feedListeners]) listener({ items: [], projects: [], revision: 2 });
    expect(taskChats[0].feedMoved).toHaveBeenCalledTimes(1);
    expect(mountTaskChat.mock.calls[0][1].feed()).toMatchObject({ revision: 2 });
    host.openConversation(chatRow("w-2", "agent-2"));
    expect(feedListeners.size).toBe(0);
  });

  it("puts focus in its composer on a single panel", async () => {
    widthIs(MEDIUM);
    host.openConversation(taskRow("t-7"));
    await frames();
    expect(taskChats[0].focusComposer).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.querySelector("#task-chat textarea"));
  });

  it("locks the discussion of an archived project's task, and lets go with it", async () => {
    const sendButton = () => {
      const send = document.createElement("button");
      send.className = "composer-send";
      document.querySelector("#task-chat").append(send);
      return send;
    };
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" },
      [{ id: "p-1", archived_at: "2026-12-01T00:00:00Z" }, { id: "p-2" }]);
    host.openConversation(taskRow("t-7"));
    const locked = sendButton();
    await vi.waitFor(() => expect(locked.disabled).toBe(true));
    expect(taskChats.at(-1).options.readOnly()).toBe(true);
    host.openConversation({ ...taskRow("t-8"), projectId: "p-2", projectKey: "dev-1/p-2" });
    const send = sendButton();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send.disabled).toBe(false);
    expect(taskChats.at(-1).options.readOnly()).toBe(false);
  });

  it("opens the task's page instead where no task chat is built in", async () => {
    stopHost();
    shell.stopShell();
    layout.disposeLayout();
    await mountAt(DESKTOP, { mountTaskChat: null });
    standOn(workspace("w-1"));
    await host.openConversation(taskRow("t-7"));
    expect(App.route).toMatchObject({ name: "trackerTask", taskId: "t-7" });
    expect(hostEl().dataset.conversation).toBe("none");
  });
});

describe("Back", () => {
  beforeEach(() => widthIs(MEDIUM));

  it("returns to the list and keeps the conversation chosen", () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    hostEl().querySelector("[data-chat-back]").click();
    expect(face()).toBe("list");
    expect(host.selectedConversationKey()).toBe(chatRowKey("dev-1/p-1", "agent-2"));
    expect(mountAgentRail.mock.results.at(-1).value.dispose).not.toHaveBeenCalled();
  });

  it("puts focus back on the row it came from", async () => {
    const key = chatRowKey("dev-1/p-1", "agent-2");
    listRows("task:t-1", key);
    host.openConversation(chatRow("w-2", "agent-2"));
    await frames();
    host.closeConversation();
    await frames();
    expect(document.activeElement).toBe(rowFor(key));
  });

  it("falls to the first control of the list when the row is gone", async () => {
    listRows("task:t-1");
    host.openConversation(chatRow("w-2", "agent-2"));
    await frames();
    host.closeConversation();
    await frames();
    expect(document.activeElement).toBe(rowFor("task:t-1"));
  });

  it("keeps focus on the list when the conversation only becomes focusable afterwards", async () => {
    const key = chatRowKey("dev-1/p-1", "agent-2");
    listRows(key);
    host.openConversation(chatRow("w-2", "agent-2"));
    // Nothing in the conversation takes focus yet, so the move is still asking.
    document.querySelector("#agent-rail").innerHTML = "";
    document.activeElement.blur();
    host.openConversation(chatRow("w-2", "agent-2"));
    host.closeConversation();
    document.querySelector("#agent-rail").innerHTML = "<textarea></textarea>";
    await frames(14);
    expect(document.activeElement).toBe(rowFor(key));
  });

  it("is what a task chat's own Back does", () => {
    host.openConversation(taskRow("t-7"));
    taskChats[0].options.onBack();
    expect(face()).toBe("list");
    expect(taskChats[0].dispose).not.toHaveBeenCalled();
  });
});

describe("Open in project", () => {
  it("moves the page to the agent's workspace, sharing the open conversation", async () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    const mounts = mountAgentRail.mock.calls.length;
    const link = hostEl().querySelector("[data-chat-open-project]");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    await frames(1);
    expect(click.defaultPrevented).toBe(true);
    expect(App.route).toMatchObject({ name: "workspace", workspaceId: "w-2", agent: "agent-2" });
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts);
    expect(host.selectedConversationKey()).toBe(chatRowKey("dev-1/p-1", "agent-2"));
  });

  it("moves the page to the task, as the task chat asks", async () => {
    host.openConversation(taskRow("t-7"));
    await taskChats[0].options.onOpenInProject({ name: "trackerTask", deviceId: "dev-1", projectId: "p-1", taskId: "t-7" });
    expect(App.route).toMatchObject({ name: "trackerTask", taskId: "t-7" });
    expect(host.selectedConversationKey()).toBe("task:t-7");
  });

  it("puts the floating panel away so the project is in view", async () => {
    widthIs(PHONE);
    host.openConversation(chatRow("w-2", "agent-2"));
    expect(document.body.classList.contains("panel-open")).toBe(true);
    await host.openConversationInProject();
    expect(document.body.classList.contains("panel-open")).toBe(false);
  });

  it("does nothing with nothing chosen", () => {
    expect(host.openConversationInProject()).toBe(false);
    expect(App.route).toMatchObject({ workspaceId: "w-1" });
  });
});

describe("the chat head's project and scope links", () => {
  const press = (selector, init = {}) => {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
    hostEl().querySelector(selector).dispatchEvent(click);
    return click;
  };

  it("moves the page to the project the link names", async () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    const click = press(".to-project");
    await frames(1);
    expect(click.defaultPrevented).toBe(true);
    expect(App.route).toMatchObject({ name: "project", projectId: "p-1" });
    expect(host.selectedConversationKey()).toBe(chatRowKey("dev-1/p-1", "agent-2"));
  });

  it("moves the page to the agent's workspace and puts the floating panel away", async () => {
    widthIs(PHONE);
    host.openConversation(chatRow("w-2", "agent-2"));
    press(".to-scope");
    await frames(1);
    expect(App.route).toMatchObject({ name: "workspace", workspaceId: "w-2", agent: "agent-2" });
    expect(document.body.classList.contains("panel-open")).toBe(false);
  });

  it("leaves a modified press to the browser", () => {
    host.openConversation(chatRow("w-2", "agent-2"));
    const click = press(".to-project", { metaKey: true });
    expect(click.defaultPrevented).toBe(false);
    expect(App.route).toMatchObject({ workspaceId: "w-1" });
  });
});
