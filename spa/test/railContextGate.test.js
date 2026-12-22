// @vitest-environment jsdom
// What a message says about the page, when the conversation is not the page's.
//
// The conversation host shows one conversation over whatever page the reader
// is on (#1661). The page's files, diffs and selections are about one project
// on one machine, so a message carries them only to a conversation of that
// project on that machine. Everywhere else the message leaves with no
// `viewing_context` at all, and these read what was really posted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const feedSubscribers = new Set();
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (listener) => {
    feedSubscribers.add(listener);
    listener({ items: [], projects: [], workspaces: [] });
    return () => feedSubscribers.delete(listener);
  },
  refreshFeed: async () => [],
  dropFeedDevice: () => {},
  startFeed: () => {},
  stopFeed: () => {},
}));
vi.mock("../src/core/inboxView.js", () => ({ markSeen: async () => {} }));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: () => ({ dispose() {} }) }));
vi.mock("../src/core/agentCanvas.js", () => ({
  createPatternRenderer: () => ({
    destroy() {},
    isWorking: () => false,
    setDimmed() {},
    setInk() {},
    setWorking() {},
  }),
}));

const { App, resetApplication } = await import("../src/app.js");
const { adoptDeviceSession, contextFor } = await import("../src/core/deviceContexts.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { resetChangeEvents } = await import("../src/core/changeEvents.js");
const { resetOptimistic } = await import("../src/core/optimistic.js");
const { wipeCache } = await import("../src/core/localCache.js");
const { provisionalThreadItem } = await import("../src/core/thread.js");
const { writeRailBoard, writeRailThread } = await import("./railCacheFixture.js");

const CATALOG = {
  default_provider: "claude_adk",
  providers: [{ id: "claude_adk", label: "Claude Code", models: [], efforts: [] }],
};

const DEVICE_ID = "device-1";
const PROJECT_ID = "proj-1";
const WORKSPACE_ID = "ws-3f2a91c4";
const OWNER = "run-project";
const HERE = { deviceId: DEVICE_ID, projectId: PROJECT_ID };
const OTHER_PROJECT = { deviceId: DEVICE_ID, projectId: "proj-2" };
const OTHER_MACHINE = { deviceId: "device-2", projectId: PROJECT_ID };
const FILE = { kind: "file", path: "src/secret-plan.js" };
const STAMP = { kind: "workspace", workspace_id: WORKSPACE_ID, name: "wire-facade" };

const agent = (id) => ({
  id,
  ordinal: 1,
  topic: id === "pa-1" ? "Sort the workspaces" : "Fix login redirect",
  conversation_id: `conversation-${id}`,
  provider: "claude_adk",
  state: "live",
  unread_count: 0,
  working: false,
});

const flush = async () => {
  for (let count = 0; count < 16; count += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const host = () => document.querySelector("#agent-rail");
const panel = () => host().querySelector("#rail-panel");
const projectBubble = () => host().querySelector('[data-bubble="project"]');
const tray = () => panel().querySelector("#railinputcontext");
const messageChips = () => [...host().querySelectorAll(".message-viewing-context .viewing-context-label")]
  .map((chip) => chip.textContent);
const callsTo = (method) => calls.filter((call) => call.method === method);

let calls;
let posted;
let projectAgents;
let rail;

/** The project's conversation, carrying whatever has been sent into it. */
const projectPayload = () => ({
  kind: "branch",
  entity_id: OWNER,
  run_id: OWNER,
  project_id: PROJECT_ID,
  agents: projectAgents,
  thread: { items: posted, sessions: [] },
});

const workspacePayload = () => ({
  kind: "branch",
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  name: "wire-facade",
  entity_id: "run-workspace",
  agents: [agent("wa-1")],
  directories: [],
});

/** This machine's board on disk, and the workspace list that names the
 *  workspace — which is where the chip on a message gets its wording. */
const writeBoard = async () => {
  await writeRailBoard({
    items: [workspacePayload(), projectPayload()],
    projects: [{ project_id: PROJECT_ID, name: "build", entity_id: OWNER, run_id: OWNER }],
    workspaces: [{
      id: WORKSPACE_ID, project_id: PROJECT_ID, name: "wire-facade", status: "ready", entity_id: "run-workspace",
    }],
  }, { deviceId: DEVICE_ID });
  // What the project's agent has been told, as its conversation holds it.
  if (posted.length) {
    await writeRailThread(OWNER, `conversation-pa-1`, { items: posted }, { deviceId: DEVICE_ID });
  }
};

/** Where the page stands and whether the conversation is its own, as the
 *  shell tells a hosted rail. A test moves the page by writing these. */
let standing;
let onPage;

const mountRail = async (context) => {
  await writeBoard();
  rail = mountAgentRail(host(), {
    deviceId: DEVICE_ID,
    projectId: PROJECT_ID,
    projectAgent: { projectId: PROJECT_ID },
    cacheScope: contextFor(DEVICE_ID).cacheScope,
    chatRepository: contextFor(DEVICE_ID).chatRepository,
    hosted: true,
    hostShown: () => true,
    routeBound: () => onPage,
    standingPlace: () => standing,
    ...context,
  });
  await flush();
};

/** The page turned to something else under the conversation. */
const pageMovesTo = async (place, { own = false } = {}) => {
  standing = place;
  onPage = own;
  rail.hostChanged();
  await flush();
};

const mountWorkspaceRail = () =>
  mountRail({ kind: "workspace", workspaceId: WORKSPACE_ID });

/** The project's own page: the rail stands on the project's conversation from
 *  the start, and there is no workspace behind it to name. */
const mountProjectRail = () =>
  mountRail({ kind: "project", entityId: OWNER, projectAgent: { projectId: PROJECT_ID, entityId: OWNER } });

const send = async (body) => {
  const field = panel().querySelector("#railinput");
  field.value = body;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  panel().querySelector("#railsend").click();
  await flush();
};

beforeEach(async () => {
  document.body.innerHTML = '<div id="agent-rail"></div>';
  localStorage.clear();
  resetAgentRailMemory();
  resetOptimistic();
  resetChangeEvents();
  feedSubscribers.clear();
  calls = [];
  posted = [];
  standing = HERE;
  onPage = false;
  projectAgents = [agent("pa-1")];
  adoptDeviceSession({
    deviceId: DEVICE_ID,
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "models.list") return CATALOG;
      if (method === "project.ensure_conversation") {
        return { project_id: PROJECT_ID, entity_id: OWNER, run_id: OWNER };
      }
      if (method === "agent.add") return { entity_id: OWNER, agent: agent("pa-new") };
      if (method === "thread.post") {
        posted.push({
          id: `m-${posted.length + 1}`,
          type: "message",
          data: {
            sequence: posted.length + 1,
            role: "user",
            body: params.body,
            created_at: "2026-09-18T12:00:00Z",
            viewing_context: params.viewing_context,
          },
        });
        return { posted_sequence: posted.length };
      }
      return {};
    },
  });
  // The stamp rides `viewing_context`, which the SPA sends only where the
  // bridge offers it.
  contextFor(DEVICE_ID).chatRepository.configureCapabilities({ api_version: "3.24.0", capabilities: ["messages.context"], message_context: { version: 1 } });
  App.viewingContext.set(FILE);
  await wipeCache();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  rail?.dispose();
  rail = null;
  resetApplication();
  resetChangeEvents();
  vi.useRealTimers();
});

const lastPost = () => callsTo("thread.post").at(-1).params;
const trayChips = () => [...tray().querySelectorAll(".viewing-context-label")].map((chip) => chip.textContent);

describe("a message from the conversation host", () => {
  it("carries the page's context to a conversation of the page's project and machine", async () => {
    await mountProjectRail();

    await send("what is this file for?");

    expect(lastPost()).toMatchObject({ body: "what is this file for?", viewing_context: { version: 1, items: [FILE] } });
  });

  it.each([
    ["another project's page", OTHER_PROJECT],
    ["the same project on another machine", OTHER_MACHINE],
    ["a page that is about no project", null],
  ])("carries nothing over %s", async (_, place) => {
    standing = place;
    await mountProjectRail();

    await send("what is this file for?");

    expect(callsTo("thread.post")).toHaveLength(1);
    expect(lastPost().body).toBe("what is this file for?");
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("carries it in the page's own conversation, whatever the route names", async () => {
    standing = null;
    onPage = true;
    await mountProjectRail();

    await send("what is this file for?");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [FILE] });
  });

  it("decides when the message is sent, not when it was typed", async () => {
    await mountProjectRail();
    const field = panel().querySelector("#railinput");
    field.value = "typed on the project's page";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(tray().querySelector('[data-context-gate="open"]')?.textContent.trim()).toBe("Context");
    await pageMovesTo(OTHER_PROJECT);

    expect(tray().hidden).toBe(false);
    expect(tray().querySelector('[data-context-gate="closed"]')?.textContent.trim())
      .toBe("No context shared · Different project");
    expect(trayChips()).toEqual([]);
    panel().querySelector("#railsend").click();
    await flush();

    expect(lastPost().body).toBe("typed on the project's page");
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("carries it again once the page is the conversation's project again", async () => {
    standing = OTHER_PROJECT;
    await mountProjectRail();
    await send("first");
    await pageMovesTo(HERE);

    await send("second");

    expect(callsTo("thread.post").map(({ params }) => params.viewing_context)).toEqual([
      undefined,
      { version: 1, items: [FILE] },
    ]);
  });

  it("carries nothing to the next conversation the host turns to", async () => {
    await mountProjectRail();
    await send("to the page's project");
    rail.dispose();

    standing = OTHER_PROJECT;
    await mountProjectRail();
    await send("to a conversation the page is not about");

    expect(callsTo("thread.post")[0].params.viewing_context).toEqual({ version: 1, items: [FILE] });
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("carries nothing on the first message to an agent it has yet to start", async () => {
    standing = OTHER_PROJECT;
    projectAgents = [];
    await mountProjectRail();

    await send("start with this file");

    expect(callsTo("agent.add")).toHaveLength(1);
    expect(callsTo("agent.add")[0].params).not.toHaveProperty("viewing_context");
    expect(lastPost().body).toBe("start with this file");
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("leaves the workspace it stood in off a message sent over another page", async () => {
    standing = OTHER_PROJECT;
    await mountWorkspaceRail();
    projectBubble().click();
    await flush();

    await send("what is running here?");

    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("names no workspace from another page of the same project", async () => {
    await mountWorkspaceRail();
    projectBubble().click();
    await flush();

    await send("what is running here?");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [FILE] });
  });

  it("names the workspace on the workspace's own page", async () => {
    onPage = true;
    await mountWorkspaceRail();
    projectBubble().click();
    await flush();

    await send("what is running here?");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [STAMP, FILE] });
  });
});

// The reader chose the project's conversation and then walked to one of the
// project's workspaces. The host keeps the conversation (#1667), so no route
// says where it was reached from: the page the reader stands on does.
describe("the project's conversation shown over a workspace's page", () => {
  const ON_WORKSPACE = { ...HERE, workspaceId: WORKSPACE_ID };

  it("says which workspace the reader stands on", async () => {
    standing = ON_WORKSPACE;
    await mountProjectRail();

    await send("merge this workspace");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [STAMP, FILE] });
    expect(trayChips()[0]).toBe("from wire-facade");
  });

  it("follows the page: the workspace it turned to, and none once it turns away", async () => {
    await mountProjectRail();
    await pageMovesTo(ON_WORKSPACE);
    expect(trayChips()[0]).toBe("from wire-facade");

    await send("merge this workspace");
    expect(lastPost().viewing_context).toEqual({ version: 1, items: [STAMP, FILE] });

    await pageMovesTo(HERE);
    await send("and now?");
    expect(lastPost().viewing_context).toEqual({ version: 1, items: [FILE] });
  });

  it("decides as the message leaves, with no word from the host", async () => {
    standing = ON_WORKSPACE;
    await mountProjectRail();
    standing = HERE;

    await send("which workspace?");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [FILE] });
  });

  it("names no workspace of another project or another machine", async () => {
    standing = { ...OTHER_PROJECT, workspaceId: WORKSPACE_ID };
    await mountProjectRail();
    await send("which workspace?");
    expect(lastPost()).not.toHaveProperty("viewing_context");

    await pageMovesTo({ ...OTHER_MACHINE, workspaceId: WORKSPACE_ID });
    await send("and now?");
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("goes by the workspace's id until its name is on disk", async () => {
    standing = { ...HERE, workspaceId: "ws-unlisted" };
    await mountProjectRail();

    await send("which workspace?");

    expect(lastPost().viewing_context.items[0]).toEqual({ kind: "workspace", workspace_id: "ws-unlisted", name: "ws-unlisted" });
  });

  it("leaves a workspace's own conversation as it is over another workspace's page", async () => {
    standing = { ...HERE, workspaceId: "ws-other" };
    await mountWorkspaceRail();

    await send("what is running here?");

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [FILE] });
  });
});

describe("the composer's tray in the conversation host", () => {
  it("offers the page's context to the page's project", async () => {
    await mountProjectRail();

    expect(trayChips()).toEqual(["File: src/secret-plan.js"]);
  });

  it("offers nothing over another project's page", async () => {
    standing = OTHER_PROJECT;
    await mountProjectRail();

    expect(trayChips()).toEqual([]);
  });

  it("empties when the page turns to another project, and fills when it comes back", async () => {
    await mountProjectRail();

    await pageMovesTo(OTHER_PROJECT);
    expect(trayChips()).toEqual([]);

    await pageMovesTo(HERE);
    expect(trayChips()).toEqual(["File: src/secret-plan.js"]);
  });
});

describe("a message that was already carrying context", () => {
  const TASK = { kind: "task", task_id: "task-12", number: 12, title: "Login" };
  const failedPost = () => provisionalThreadItem({
    operationId: "failed-post",
    deliveryStatus: "failed",
    message: { body: "tighten the login flow", viewing_context: { version: 1, items: [TASK] } },
  });
  const editFailed = () => host().querySelector('[data-thread-post-action="edit-failed"]');
  const restoreFailedPost = async () => {
    await writeRailThread(OWNER, "conversation-pa-1", { items: [failedPost()] }, { deviceId: DEVICE_ID });
    await vi.waitFor(() => expect(editFailed()).toBeTruthy());
    editFailed().click();
    await vi.waitFor(() => expect(panel().querySelector("#railinput").value).toBe("tighten the login flow"));
  };

  it("sends a restored draft with the context it had, on its own project's page", async () => {
    await mountProjectRail();
    await restoreFailedPost();

    panel().querySelector("#railsend").click();
    await flush();

    expect(lastPost().viewing_context).toEqual({ version: 1, items: [TASK] });
  });

  it("sends a restored draft bare once the page is about another project", async () => {
    await mountProjectRail();
    await restoreFailedPost();
    await pageMovesTo(OTHER_PROJECT);
    expect(trayChips()).toEqual([]);

    panel().querySelector("#railsend").click();
    await flush();

    expect(lastPost().body).toBe("tighten the login flow");
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });

  it("sends a pressed option bare over another project's page", async () => {
    standing = OTHER_PROJECT;
    posted.push({
      type: "message",
      data: {
        id: "offer-1", sequence: 1, role: "agent", body: "What should I do next?",
        options: [{ id: "inspect", label: "Inspect the log" }],
      },
    });
    await mountProjectRail();
    const option = () => host().querySelector('[data-option-id="inspect"]');
    await vi.waitFor(() => expect(option()?.disabled).toBe(false));

    option().click();
    host().querySelector(".thread-options-send").click();
    await flush();

    expect(lastPost().option_reply).toEqual({ message_id: "offer-1", option_ids: ["inspect"] });
    expect(lastPost()).not.toHaveProperty("viewing_context");
  });
});
