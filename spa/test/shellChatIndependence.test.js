// @vitest-environment jsdom
// #1661: "Opening a conversation must leave the workspace in place until Open
// in project is chosen." The page and the conversation host are two standings:
// a conversation opens without moving the page, the page moves without closing
// the conversation, and only a route that itself names a conversation — a deep
// link, a notification — brings another one forward.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP, EMPTY_FEED, PHONE, adoptDevice, resetShellPage } from "./shellHostFixture.js";

const mountAgentRail = vi.fn(() => ({ dispose: vi.fn(), setAgentView: vi.fn(() => true), hostChanged: vi.fn() }));
vi.mock("../src/core/agentRail.js", () => ({ mountAgentRail: (...args) => mountAgentRail(...args) }));
const mountConsole = vi.fn(() => ({ dispose: vi.fn() }));
vi.mock("../src/core/console.js", () => ({ mountConsole: (...args) => mountConsole(...args) }));
vi.mock("../src/core/taskFeed.js", () => EMPTY_FEED);

const shell = await import("../src/core/shell.js");
const layout = await import("../src/core/layoutController.js");
const { adoptDeviceSession, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
const { App } = await import("../src/app.js");
const { hashFromRoute, routeFromHash } = await import("../src/core/router.js");
const { writeCached } = await import("../src/core/localCache.js");

const workspace = (workspaceId, more = {}) =>
  ({ name: "workspace", deviceId: "dev-1", projectId: "p-1", workspaceId, tab: "changes", ...more });
const rails = () => mountAgentRail.mock.calls.map(([, context]) => context);
const lastRail = () => rails().at(-1);
const lastHandle = () => mountAgentRail.mock.results.at(-1).value;
const consoles = () => mountConsole.mock.calls.map(([, context]) => context.workspaceId);
const face = () => document.body.dataset.panelFace;

/** Stand the page the way the router does: the URL, the route, then the shell. */
function standOn(route) {
  history.replaceState(null, "", hashFromRoute(route));
  App.route = routeFromHash(location.hash);
  return shell.standShell(App.route);
}

async function mountAt(width = DESKTOP) {
  resetShellPage(width);
  await layout.initLayout();
  adoptDevice(adoptDeviceSession);
}

beforeEach(async () => {
  vi.clearAllMocks();
  App.gated = false;
  await mountAt();
});

afterEach(() => {
  shell.stopShell();
  layout.disposeLayout();
  resetDeviceContexts();
});

describe("opening a conversation", () => {
  it("leaves the page, its console and its selection where they are", () => {
    const selection = standOn(workspace("w-1"));
    expect(shell.openChatRoute(workspace("w-2", { agent: "agent-2" }))).toBe(true);
    expect(lastRail()).toMatchObject({ kind: "workspace", workspaceId: "w-2", openAgentId: "agent-2", hosted: true });
    expect(consoles()).toEqual(["w-1"]);
    expect(shell.shellSelection()).toBe(selection);
    expect(lastRail().selection).not.toBe(selection);
    expect(location.hash).toBe(hashFromRoute(workspace("w-1")));
  });

  it("turns the panel to the conversation", () => {
    standOn(workspace("w-1"));
    expect(face()).toBe("list");
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    expect(face()).toBe("detail");
  });

  it("writes the URL only when the conversation is the page's own", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    expect(location.hash).toBe(hashFromRoute(workspace("w-1", { agent: "agent-1" })));
    expect(lastRail().selection).toBe(shell.shellSelection());
    // Another page's conversation takes the name back off this page's URL.
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    expect(location.hash).toBe(hashFromRoute(workspace("w-1")));
    expect(lastRail().routeBound()).toBe(false);
  });

  it("does not rebuild the conversation that is already open", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const mounts = mountAgentRail.mock.calls.length;
    layout.revealFace("list");
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts);
    expect(face()).toBe("detail");
  });

  it("returns to the open agent when the rail stands on something else", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const mounts = mountAgentRail.mock.calls.length;
    // The new agent form leaves the last agent selected underneath it.
    lastHandle().setAgentView.mockReturnValue(false);
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts + 1);
    expect(lastRail()).toMatchObject({ workspaceId: "w-2", openAgentId: "agent-2" });
  });

  it("moves to another agent of the same workspace", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    shell.openChatRoute(workspace("w-2", { agent: "agent-3" }));
    expect(lastRail()).toMatchObject({ workspaceId: "w-2", openAgentId: "agent-3" });
  });

  it("refuses a route that stands on no conversation", () => {
    standOn(workspace("w-1"));
    expect(shell.openChatRoute({ name: "inbox" })).toBe(false);
    expect(face()).toBe("list");
  });
});

describe("moving the page", () => {
  it("leaves a chosen conversation open", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const chosen = lastHandle();
    const mounts = mountAgentRail.mock.calls.length;
    standOn(workspace("w-3"));
    standOn({ name: "inbox" });
    expect(chosen.dispose).not.toHaveBeenCalled();
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts);
    expect(consoles()).toEqual(["w-1", "w-3"]);
    expect(face()).toBe("detail");
  });

  it("gives the page a selection of its own while the conversation is elsewhere", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const chosen = lastRail().selection;
    expect(standOn(workspace("w-3"))).not.toBe(chosen);
  });

  it("shares the conversation's selection with the page that arrives on it", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const mounts = mountAgentRail.mock.calls.length;
    // Open in project: the page goes where the conversation already is.
    expect(standOn(workspace("w-2", { agent: "agent-2" }))).toBe(lastRail().selection);
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts);
    expect(lastRail().routeBound()).toBe(true);
  });

  it("takes an unchosen conversation along, unseen", () => {
    standOn(workspace("w-1"));
    expect(lastRail().hostShown()).toBe(false);
    standOn(workspace("w-2"));
    expect(lastRail()).toMatchObject({ workspaceId: "w-2", openAgentId: null });
    expect(lastRail().selection).toBe(shell.shellSelection());
    expect(face()).toBe("list");
  });

  it("brings forward the conversation a link names, over a chosen one", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    layout.revealFace("list");
    standOn(workspace("w-3", { agent: "agent-9" }));
    expect(lastRail()).toMatchObject({ workspaceId: "w-3", openAgentId: "agent-9" });
    expect(face()).toBe("detail");
  });

  it("does not turn back to a conversation the URL merely still names", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    layout.revealFace("list"); // Back
    standOn(workspace("w-1", { agent: "agent-1", tab: "files" }));
    expect(face()).toBe("list");
  });

  it("drops an unchosen conversation where the page stands nowhere", () => {
    standOn(workspace("w-1"));
    const followed = lastHandle();
    standOn({ name: "inbox" });
    expect(followed.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("what the reader is looking at", () => {
  it("is the chosen conversation, while the detail pane is on screen", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const { hostShown } = lastRail();
    expect(hostShown()).toBe(true);
    layout.revealFace("list");
    expect(hostShown()).toBe(false);
    layout.setLayoutPreference("two");
    expect(hostShown()).toBe(true);
  });

  it("tells the rail whenever that may have changed", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    const { hostChanged } = lastHandle();
    hostChanged.mockClear();
    layout.revealFace("list");
    expect(hostChanged).toHaveBeenCalledTimes(1);
  });

  it("names the chosen conversation for the list to mark", () => {
    standOn(workspace("w-1"));
    expect(shell.chosenChat()).toBe(null);
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    expect(shell.chosenChat()).toMatchObject({ agentId: "agent-2", route: { name: "workspace", workspaceId: "w-2" } });
  });

  it("is nothing once the reader turns to something else", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    const heard = vi.fn();
    shell.subscribeChat(heard);
    shell.releaseChat();
    expect(heard).toHaveBeenCalled();
    expect(shell.chosenChat()).toBe(null);
    expect(lastRail().hostShown()).toBe(false);
    expect(location.hash).toBe(hashFromRoute(workspace("w-1")));
  });
});

// The rail asks the shell where it stands and tells it where it went, so a
// conversation open over another page keeps its own place: its agent, its
// grants view. The page's URL is the page's.
describe("the conversation's own place", () => {
  const openElsewhere = () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-2", { agent: "agent-2" }));
    return lastRail();
  };
  const pageHash = () => hashFromRoute(workspace("w-1"));

  it("is the conversation's route, not the page's", () => {
    const rail = openElsewhere();
    expect(rail.place()).toMatchObject({ name: "workspace", workspaceId: "w-2", agent: "agent-2" });
  });

  it("is the page's route where the conversation is the page's own", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    expect(lastRail().place()).toBe(App.route);
  });

  it("moves to another agent without touching the page's URL", () => {
    const rail = openElsewhere();
    const heard = vi.fn();
    shell.subscribeChat(heard);
    rail.replacePlace({ agent: "agent-3" });
    expect(location.hash).toBe(pageHash());
    expect(App.route.agent).toBeUndefined();
    expect(rail.place()).toMatchObject({ workspaceId: "w-2", agent: "agent-3" });
    expect(shell.chosenChat().route).toMatchObject({ workspaceId: "w-2", agent: "agent-3" });
    expect(heard).toHaveBeenCalled();
  });

  it("writes the page's URL where the conversation is the page's own", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    lastRail().replacePlace({ agent: "agent-4" });
    expect(location.hash).toBe(hashFromRoute(workspace("w-1", { agent: "agent-4" })));
  });

  it("opens and shuts a view of an agent without touching the page's URL", () => {
    const rail = openElsewhere();
    const { setAgentView } = lastHandle();
    const entries = history.length;
    rail.setAgentView("agent-2", "secrets");
    expect(setAgentView).toHaveBeenLastCalledWith(expect.objectContaining({ openAgentId: "agent-2", agentView: "secrets" }));
    expect(rail.place()).toMatchObject({ workspaceId: "w-2", agent: "agent-2", agentView: "secrets" });
    rail.setAgentView("agent-2", null);
    expect(setAgentView.mock.calls.at(-1)[0].agentView).toBeUndefined();
    expect(rail.place().agentView).toBeUndefined();
    expect(location.hash).toBe(pageHash());
    expect(history.length).toBe(entries);
  });

  it("stands the rail up again when it cannot turn to the view in place", () => {
    const rail = openElsewhere();
    lastHandle().setAgentView.mockReturnValue(false);
    const mounts = mountAgentRail.mock.calls.length;
    rail.setAgentView("agent-2", "secrets");
    expect(mountAgentRail).toHaveBeenCalledTimes(mounts + 1);
    expect(lastRail()).toMatchObject({ workspaceId: "w-2", agentView: "secrets" });
    expect(location.hash).toBe(pageHash());
  });

  it("gives the page's URL the view where the conversation is the page's own", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    lastRail().setAgentView("agent-1", "secrets");
    expect(location.hash).toBe(hashFromRoute(workspace("w-1", { agent: "agent-1", agentView: "secrets" })));
  });
});

describe("a project's conversation whose owner is still being found", () => {
  const project = { name: "project", deviceId: "dev-1", projectId: "p-1", agent: "agent-9" };
  const waiting = () => document.querySelector("#agent-rail [data-chat-waiting]");

  it("has a head with Back and the layout menu from the moment it is opened", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(project);
    expect(mountAgentRail).toHaveBeenCalledTimes(1); // the page's own, before
    expect(waiting().querySelector("[data-chat-back]")).not.toBeNull();
    expect(waiting().querySelector("[data-layout-menu]")).not.toBeNull();
  });

  it("gives that head up to the conversation that takes its place", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(project);
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    expect(waiting()).toBeNull();
  });

  it("gives it up when the shell stops", () => {
    standOn(workspace("w-1"));
    shell.openChatRoute(project);
    shell.stopShell();
    expect(waiting()).toBeNull();
  });
});

describe("an archived project", () => {
  const ARCHIVED = { id: "p-2", name: "Old line", archived_at: "2026-12-01T00:00:00Z" };
  const listProjects = (...rows) => writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, rows);
  const sendButton = () => {
    const send = document.createElement("button");
    send.className = "composer-send";
    document.querySelector("#agent-rail").append(send);
    return send;
  };
  const archivedChat = () => workspace("w-9", { projectId: "p-2", agent: "agent-2" });

  it("locks its own conversation, whatever page stands beside it", async () => {
    await listProjects({ id: "p-1" }, ARCHIVED);
    standOn(workspace("w-1"));
    shell.openChatRoute(archivedChat());
    const send = sendButton();
    await vi.waitFor(() => expect(send.disabled).toBe(true));
    const pressed = vi.fn();
    send.disabled = false;
    send.addEventListener("click", pressed);
    send.click();
    expect(pressed).not.toHaveBeenCalled();
  });

  it("leaves another project's conversation alone while its own page is open", async () => {
    await listProjects({ id: "p-1" }, ARCHIVED);
    standOn(workspace("w-9", { projectId: "p-2" }));
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    const send = sendButton();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send.disabled).toBe(false);
  });

  it("lets go of the host when another project's conversation takes it", async () => {
    await listProjects({ id: "p-1" }, ARCHIVED);
    standOn(workspace("w-1"));
    shell.openChatRoute(archivedChat());
    const locked = sendButton();
    await vi.waitFor(() => expect(locked.disabled).toBe(true));
    locked.remove();
    shell.openChatRoute(workspace("w-1", { agent: "agent-1" }));
    const send = sendButton();
    const pressed = vi.fn();
    send.addEventListener("click", pressed);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send.disabled).toBe(false);
    send.click();
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it("unlocks the conversation when the project is restored", async () => {
    await listProjects(ARCHIVED);
    standOn(workspace("w-1"));
    shell.openChatRoute(archivedChat());
    const send = sendButton();
    await vi.waitFor(() => expect(send.disabled).toBe(true));
    await listProjects({ ...ARCHIVED, archived_at: null });
    await vi.waitFor(() => expect(send.disabled).toBe(false));
  });
});

describe("arriving", () => {
  it("shows the conversation a cold link names without sliding", () => {
    const seen = vi.fn();
    layout.subscribeLayout(seen);
    standOn(workspace("w-1", { agent: "agent-1" }));
    expect(face()).toBe("detail");
    expect(seen.mock.calls.at(-1)[2]).toEqual({ still: true });
    expect(lastRail().hostShown()).toBe(true);
  });

  it("opens the floating panel for a link that names a conversation", async () => {
    shell.stopShell();
    layout.disposeLayout();
    await mountAt(PHONE);
    standOn(workspace("w-1"));
    expect(document.body.classList.contains("panel-open")).toBe(false);
    standOn(workspace("w-1", { agent: "agent-1" }));
    expect(document.body.classList.contains("panel-open")).toBe(true);
  });
});
