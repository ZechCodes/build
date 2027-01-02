// @vitest-environment jsdom
// The inbox's create modal, driven the way a reader drives it: pick a project,
// fill the form, press create, and see what reached the bridge.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

import { cacheAlertSupport } from "./alertsFixture.js";

const mocks = vi.hoisted(() => ({
  call: vi.fn(), navigate: vi.fn(), newRepo: vi.fn(), wizard: vi.fn(), notifyError: vi.fn(), draftWrite: null, capabilities: { agents: { projectWorkers: true } },
}));
vi.mock("../src/core/inboxShell.js", () => ({ goFromInbox: mocks.navigate }));
vi.mock("../src/sheets/newRepo.js", () => ({ openNewRepo: mocks.newRepo }));
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: mocks.wizard }));
vi.mock("../src/core/inboxDevices.js", () => ({
  creationCall: () => mocks.call, deviceCatalog: async () => null, followDeviceCatalog: () => () => {},
}));
vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...await original(), bridgeCapabilities: () => mocks.capabilities,
}));
vi.mock("../src/core/notify.js", async (original) => ({ ...await original(), notifyError: mocks.notifyError }));
// `draftWrite`, when a test sets it, answers the modal's immediate draft write.
vi.mock("../src/core/localUiState.js", async (original) => {
  const actual = await original();
  return { ...actual, watchUiState: (...args) => {
    const watched = actual.watchUiState(...args);
    return { ...watched, write: (value) => (mocks.draftWrite ? mocks.draftWrite(value) : watched.write(value)) };
  } };
});
vi.mock("../src/core/motion.js", async (original) => ({ ...await original(),
  reveal: async (el) => { el.hidden = false; }, hide: async (el) => { el.hidden = true; }, settleHidden: (el) => { el.hidden = true; },
}));

const { openInboxCreate } = await import("../src/core/inboxCreate.js");
const { SURFACE_SETTLE_MS } = await import("../src/core/inboxCreateProject.js");
const { wipeUiRecords } = await import("../src/core/localUiStore.js");

const projects = [
  { id: "proj-1", name: "Build", deviceId: "dev-1", projectKey: "dev-1/proj-1" },
  { id: "proj-2", name: "Atlas", deviceId: "dev-1", projectKey: "dev-1/proj-2" },
];
const workspaces = [{ id: "ws-1", workspace_id: "ws-1", name: "wire", deviceId: "dev-1", projectKey: "dev-1/proj-1" }];
const devices = [{ id: "dev-1", name: "Laptop" }];

const answers = {
  "project.ensure_conversation": { entity_id: "run-p" },
  "workspace.ensure_conversation": { entity_id: "run-w" },
  "workspace.create": { id: "ws-new", name: "fresh" },
  "agent.add": { agent: { id: "agent-9" } },
  "tasks.create": { task: { id: "task-1", number: 4 } },
};

const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise((done) => setTimeout(done, 0));
};
const settle = () => new Promise((done) => setTimeout(done, SURFACE_SETTLE_MS + 60));
const dialog = () => document.querySelector(".inbox-create");
const picker = () => dialog().querySelector("[data-create-project]");
const field = (selector) => dialog().querySelector(selector);
const type = (selector, value) => {
  const input = field(selector);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const choosePlacement = (value) => {
  const select = field("[name=workspace]");
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};
const pick = (value) => {
  picker().value = value;
  picker().dispatchEvent(new Event("change", { bubbles: true }));
};
const methods = () => mocks.call.mock.calls.map(([method]) => method);

let opened;
const open = async (kind, over = {}) => {
  opened = openInboxCreate(kind, { projects, workspaces, devices, items: [], ...over });
  await opened.ready;
  await flush();
  return opened;
};

beforeEach(async () => {
  globalThis.indexedDB ||= new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  await wipeUiRecords();
  document.body.innerHTML = '<button id="opener">New</button><div id="scrim"></div><div id="sheet"></div>';
  document.querySelector("#opener").focus();
  vi.clearAllMocks();
  mocks.draftWrite = null;
  history.replaceState(null, "", "#/inbox");
  mocks.capabilities = { agents: { projectWorkers: true } };
  mocks.call.mockImplementation(async (method) => answers[method]);
  mocks.wizard.mockReturnValue({ ready: Promise.resolve(), close: vi.fn() });
});

afterEach(async () => {
  await opened?.close();
  opened = null;
  await flush();
});

describe("the project picker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [true, ["Choose a project", "Atlas", "Build", "New project…"]],
    [false, ["Choose a project", "New project…", "Atlas", "Build"]],
  ])("keeps the filter and puts creation within reach (base-select supported: %s)", async (supported, labels) => {
    vi.stubGlobal("CSS", { ...globalThis.CSS, supports: () => supported });
    await open("agent", { projectKey: "dev-1/proj-1" });
    expect(field("#inbox-create-title").textContent).toBe("New agent");
    expect(picker().value).toBe("dev-1/proj-1");
    expect([...picker().options].map((option) => option.textContent.trim()))
      .toEqual(labels);
  });

  it.each([
    [true, ["Project (no workspace)", "HR", "wire", "New workspace…"]],
    [false, ["Project (no workspace)", "New workspace…", "HR", "wire"]],
  ])("offers workspace placement in a single menu (base-select supported: %s)", async (supported, labels) => {
    vi.stubGlobal("CSS", { ...globalThis.CSS, supports: () => supported });
    await open("agent", { projectKey: "dev-1/proj-1" });
    expect(field('input[type="radio"]')).toBeNull();
    const select = field("[name=workspace]");
    expect(select.value).toBe("project");
    expect([...select.children].map(el => el.label || el.tagName)).toEqual(labels);
  });

  it.each(["project", "new_workspace"])("keeps real workspace %s distinct from the special choices", async (id) => {
    await open("agent", { projectKey: "dev-1/proj-1", workspaces: [{ id, name: id, projectKey: "dev-1/proj-1" }] });
    choosePlacement(`workspace:${id}`);
    field("form").requestSubmit();
    await flush();
    expect(mocks.call.mock.calls[0].slice(0, 2)).toEqual(["workspace.ensure_conversation", { workspace_id: id }]);
  });

  it("asks for a project when there is no filter and more than one", async () => {
    await open("agent");
    expect(picker().value).toBe("");
    expect(field("[name=workspace]").disabled).toBe(true);
    expect(field("[name=workspace]").closest("[hidden]")).toBeNull();
    expect(field(".inbox-create-agent")).toBeNull();
  });
});

describe("making an agent", () => {
  it("never carries a workspace assignment into a different project", async () => {
    const other = { id: "ws-2", name: "other", projectKey: "dev-1/proj-2" };
    await open("agent", { projectKey: "dev-1/proj-1", workspaces: [...workspaces, other] });
    choosePlacement("workspace:ws-1");
    pick("dev-1/proj-2");
    expect(field("[name=workspace]").value).toBe("project");
  });

  describe("on a device that keeps levels", () => {
    beforeEach(() => cacheAlertSupport("dev-1"));
    afterEach(() => cacheAlertSupport("dev-1", false));
    const added = () => mocks.call.mock.calls.find(([method]) => method === "agent.add")[1];

    it("starts the agent on Messages unless another level is chosen", async () => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      expect(field("[data-level-choice]").value).toBe("messages");
      expect([...field("[data-level-choice]").options].map((option) => option.textContent)).toEqual(["Messages & Alerts", "Alerts Only", "Escalations Only"]);
      type("[name=agent-label]", "Rail");
      field("form").requestSubmit();
      await flush();
      expect(added()).toMatchObject({ level: "messages" });
    });

    it("sends the level chosen", async () => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      type("[name=agent-label]", "Rail");
      field("[data-level-choice]").value = "alerts";
      field("[data-level-choice]").dispatchEvent(new Event("change", { bubbles: true }));
      field("form").requestSubmit();
      await flush();
      expect(added()).toMatchObject({ level: "alerts" });
    });
  });

  it("offers no level on an older device", async () => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    expect(field("[data-level-choice]")).toBeNull();
    type("[name=agent-label]", "Rail");
    field("form").requestSubmit();
    await flush();
    expect(mocks.call.mock.calls.at(-1)[1]).not.toHaveProperty("level");
  });

  it("adds a named project worker and opens its conversation", async () => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    type("[name=agent-label]", "Rail");
    field("form").requestSubmit();
    await flush();
    expect(mocks.call.mock.calls).toEqual([
      ["project.ensure_conversation", { project_id: "proj-1" }],
      ["agent.add", expect.objectContaining({ entity_id: "run-p", project_role: "worker", name: "Rail", provider: "claude_adk" })],
    ]);
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj-1", deviceId: "dev-1", agent: "agent-9" }));
    expect(dialog()).toBeNull();
  });

  describe("while the device is still answering", () => {
    /** Submit with `agent.add` held; the returned handle settles it. */
    const submitHeld = async (name = "") => {
      const held = {};
      mocks.call.mockImplementation((method) => (method === "agent.add"
        ? new Promise((resolve, reject) => { Object.assign(held, { resolve: () => resolve(answers[method]), reject }); })
        : Promise.resolve(answers[method])));
      await open("agent", { projectKey: "dev-1/proj-1" });
      if (name) type("[name=agent-label]", name);
      field("form").requestSubmit();
      await flush();
      return held;
    };
    const escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const added = () => methods().filter((method) => method === "agent.add");

    it("leaves a reader who dismissed the modal where they are", async () => {
      const held = await submitHeld();
      escape();
      await flush();
      held.resolve();
      await flush();
      expect(dialog()).toBeNull();
      expect(mocks.navigate).not.toHaveBeenCalled();
    });

    it("leaves a reader who went to another page there", async () => {
      const held = await submitHeld();
      history.replaceState(null, "", "#/device/dev-1/project/proj-2");
      held.resolve();
      await flush();
      expect(dialog()).toBeNull();
      expect(mocks.navigate).not.toHaveBeenCalled();
    });

    it("reports a refusal that comes back after the modal was dismissed", async () => {
      const held = await submitHeld();
      escape();
      await flush();
      held.reject(new Error("The device refused."));
      await flush();
      expect(mocks.notifyError).toHaveBeenCalledExactlyOnceWith("Could not create the agent", "The device refused.");
    });

    describe("and the reader has dismissed the modal and opened another", () => {
      const reopen = async () => {
        escape();
        await flush(20);
        await open("agent");
      };
      const dismissAndReopen = async () => {
        escape();
        await new Promise((done) => setTimeout(done, 220));
        await flush(20);
        await open("agent");
      };
      const creationIds = () => mocks.call.mock.calls.filter(([method]) => method === "agent.add").map(([, params]) => params.creation_id);

      it("keeps the newer draft when the first agent is made, and makes it as its own agent", async () => {
        const held = await submitHeld();
        await reopen();
        type("[name=agent-label]", "Second");
        held.resolve();
        await flush(20);
        expect(field("[name=agent-label]").value).toBe("Second");
        await dismissAndReopen();
        expect(field("[name=agent-label]").value).toBe("Second");
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(added()).toHaveLength(1);

        field("form").requestSubmit();
        await flush();
        expect(new Set(creationIds()).size).toBe(2);
      });

      it("keeps the newer draft when it was saved before the first agent was made", async () => {
        const held = await submitHeld();
        await reopen();
        type("[name=agent-label]", "Second");
        escape();
        await flush(20);
        held.resolve();
        await flush(20);
        await open("agent");
        expect(field("[name=agent-label]").value).toBe("Second");
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(added()).toHaveLength(1);
      });

      it("keeps the newer draft when the first agent's workspace is cut late", async () => {
        const held = {};
        mocks.call.mockImplementation((method) => (method === "workspace.create"
          ? new Promise((resolve) => { held.resolve = () => resolve(answers[method]); }) : Promise.resolve(answers[method])));
        await open("agent", { projectKey: "dev-1/proj-1" });
        choosePlacement("new_workspace");
        type("[name=workspace-label]", "first");
        field("form").requestSubmit();
        await flush();
        await reopen();
        choosePlacement("new_workspace");
        type("[name=workspace-label]", "second");
        escape();
        await flush(20);
        held.resolve();
        await new Promise((done) => setTimeout(done, 220));
        await flush(20);
        await open("agent");
        expect(field("[name=workspace]").value).toBe("new_workspace");
        expect(field("[name=workspace-label]").value).toBe("second");
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(methods().filter((method) => method === "workspace.create")).toHaveLength(1);
      });

      it.each([
        ["gives the refused draft back when nothing newer was typed", "", "First"],
        ["keeps the newer draft when the first agent is refused", "Second", "Second"],
      ])("%s", async (_name, typed, kept) => {
        const held = await submitHeld("First");
        await reopen();
        if (typed) type("[name=agent-label]", typed);
        escape();
        await flush(20);
        held.reject(new Error("The device refused."));
        await flush(20);
        await open("agent");
        expect(field("[name=agent-label]").value).toBe(kept);
      });
    });

    it("shows a refusal in the open form and lets the reader retry", async () => {
      const held = await submitHeld();
      held.reject(new Error("The device refused."));
      await flush();
      expect(field(".inbox-create-error").textContent).toBe("The device refused.");
      expect(mocks.notifyError).not.toHaveBeenCalled();
      expect([picker().disabled, field("[data-create-agent]").disabled]).toEqual([false, false]);
    });

    it("makes one agent however often Create is pressed, and holds the project", async () => {
      const held = await submitHeld();
      field("form").requestSubmit();
      await flush();
      expect(picker().disabled).toBe(true);
      held.resolve();
      await flush();
      expect(added()).toHaveLength(1);
      expect(mocks.navigate).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["never finishes", () => new Promise(() => {})],
    ["fails", () => Promise.reject(new Error("disk"))],
  ])("opens the new agent when clearing its draft %s", async (_name, write) => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    mocks.draftWrite = write;
    field("form").requestSubmit();
    await flush();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agent: "agent-9" }));
  });

  it("joins an existing workspace", async () => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    choosePlacement("workspace:ws-1");
    field("form").requestSubmit();
    await flush();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-1", agent: "agent-9" }));
  });

  it("will not cut a new workspace without a name", async () => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    field("[name=workspace]").focus();
    choosePlacement("new_workspace");
    await vi.waitFor(() => expect(document.activeElement).toBe(field("[name=workspace-label]")));
    field("form").requestSubmit();
    await flush();
    expect(field(".inbox-create-error").textContent).toBe("A new workspace needs a name.");
    expect(mocks.call).not.toHaveBeenCalled();

    type("[name=workspace-label]", "fresh");
    field("form").requestSubmit();
    await flush();
    expect(mocks.call.mock.calls[0]).toEqual(["workspace.create", { project_id: "proj-1", name: "fresh" }, { operationId: expect.any(String) }]);
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-new" }));
  });

  it("keeps the workspace it cut when the agent is refused, so a retry does not cut another", async () => {
    mocks.call.mockImplementation(async (method) => {
      if (method === "agent.add") throw new Error("The device is busy.");
      return answers[method];
    });
    await open("agent", { projectKey: "dev-1/proj-1" });
    choosePlacement("new_workspace");
    type("[name=workspace-label]", "fresh");
    field("form").requestSubmit();
    await flush();
    expect(field(".inbox-create-error").textContent).toBe("The device is busy.");
    expect(field("[name=workspace]").value).toBe("workspace:ws-new");
    expect(field("[name=workspace]").selectedOptions[0].label).toBe("fresh");

    mocks.call.mockClear();
    mocks.call.mockImplementation(async (method) => answers[method]);
    field("form").requestSubmit();
    await flush();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
  });

  it.each(["ready", "suspended"])("uses the feed once a created workspace is listed as %s", async (status) => {
    mocks.call.mockImplementation(async (method) => {
      if (method === "agent.add") throw new Error("The device is busy.");
      return answers[method];
    });
    await open("agent", { projectKey: "dev-1/proj-1", workspaces: [] });
    choosePlacement("new_workspace");
    type("[name=workspace-label]", "fresh");
    field("form").requestSubmit();
    await vi.waitFor(() => expect(field("[name=workspace]").value).toBe("workspace:ws-new"));
    await opened.close();
    await open("agent", { workspaces: [{ workspace_id: "ws-new", name: "Listed", projectKey: "dev-1/proj-1", status }] });
    const select = field("[name=workspace]");
    const listed = [...select.options].filter(option => option.value === "workspace:ws-new");
    expect(listed.map(option => option.label)).toEqual(status === "ready" ? ["Listed"] : []);
    expect(select.value).toBe(status === "ready" ? "workspace:ws-new" : "project");
  });

  describe("the agent name's limits", () => {
    const name = () => field("[name=agent-label]");
    const note = () => name().getAttribute("aria-describedby").split(" ").map((id) => document.getElementById(id).textContent);

    it("shows the limits up front and labels the field", async () => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      expect(note()).toEqual(["2–24 characters", "0 of 24"]);
      expect(name().labels[0].textContent).toContain("Agent name");
    });

    it.each(["a", "a".repeat(25)])("makes nothing with %j, then sends the corrected name", async (refused) => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      choosePlacement("new_workspace");
      type("[name=workspace-label]", "fresh");
      type("[name=agent-label]", refused);
      field("form").requestSubmit();
      await flush();
      expect(mocks.call).not.toHaveBeenCalled();
      expect(name().value).toBe(refused);
      expect(name().getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(name());

      type("[name=agent-label]", "  Prompt  &  tool polish ");
      expect(note()).toEqual(["2–24 characters", "20 of 24"]);
      field("form").requestSubmit();
      await flush();
      expect(methods()).toEqual(["workspace.create", "workspace.ensure_conversation", "agent.add"]);
      expect(mocks.call.mock.calls[2][1].name).toBe("Prompt & tool polish");
    });

    it("leaves a whitespace-only name to the agent", async () => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      type("[name=agent-label]", " \u0085 ");
      field("form").requestSubmit();
      await flush();
      expect(methods()).toEqual(["project.ensure_conversation", "agent.add"]);
      expect(mocks.call.mock.calls[1][1]).not.toHaveProperty("name");
    });

    it("counts a restored draft", async () => {
      await open("agent", { projectKey: "dev-1/proj-1" });
      type("[name=agent-label]", "x".repeat(26));
      await opened.close();
      await flush(20);
      await open("agent");
      expect(name().value).toBe("x".repeat(26));
      expect(note()).toEqual(["Too long. Use 2–24 characters.", "26 of 24"]);
    });

    it("keeps an older bridge's own refusal", async () => {
      mocks.call.mockImplementation(async (method) => {
        if (method === "agent.add") throw new Error("a name is at most three words");
        return answers[method];
      });
      await open("agent", { projectKey: "dev-1/proj-1" });
      type("[name=agent-label]", "one two three four");
      field("form").requestSubmit();
      await flush();
      expect(field(".inbox-create-error").textContent).toBe("a name is at most three words");
      expect(name().value).toBe("one two three four");
    });
  });

  it("says so when the device cannot add project workers", async () => {
    mocks.capabilities = {};
    await open("agent", { projectKey: "dev-1/proj-1" });
    field("form").requestSubmit();
    await flush();
    expect(field(".inbox-create-error").textContent).toBe("Update this device to use project workers.");
    expect(mocks.call).not.toHaveBeenCalled();
  });

  it("keeps the draft through Escape and reopens with it", async () => {
    await open("agent", { projectKey: "dev-1/proj-1" });
    choosePlacement("new_workspace");
    type("[name=workspace-label]", "half-typed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush(20);
    expect(dialog()).toBeNull();
    expect(document.activeElement.id).toBe("opener");

    await open("agent");
    expect(picker().value).toBe("dev-1/proj-1");
    expect(field("[name=workspace]").value).toBe("new_workspace");
    expect(field("[name=workspace-label]").value).toBe("half-typed");
  });
});

describe("filing a task", () => {
  it("stops recording synchronously when a space change closes the modal", async () => {
    const { voiceRecorderFor } = await import("../src/core/voiceRecordings.js");
    const { closeSpaceModals } = await import("../src/core/modal.js");
    const { fakeRecorder, RECORDING, mockVoiceBrowser } = await import("./voiceRecorderFake.js");
    mockVoiceBrowser();
    const recorder = voiceRecorderFor(JSON.stringify(["task-new", "dev-1", "proj-2", ""]), fakeRecorder);
    await open("task", { projectKey: "dev-1/proj-2" });
    try {
      recorder.move(RECORDING);
      closeSpaceModals();
      expect(recorder.stop).toHaveBeenCalledOnce();
    } finally {
      recorder.discard();
    }
  });

  it("mounts the task composer for the project and files through tasks.create", async () => {
    const onTaskFiled = vi.fn();
    await open("task", { projectKey: "dev-1/proj-2", onTaskFiled });
    expect(field(".task-compose").getAttribute("aria-label")).toBe("File a task in Atlas");
    expect(field("[data-assignee-select], .task-compose-assignee")).not.toBeNull();
    const title = field(".task-compose-title");
    title.value = "Ship the inbox";
    title.dispatchEvent(new Event("input"));
    field("[data-compose-file]").click();
    await flush(20);
    expect(mocks.call).toHaveBeenCalledWith("tasks.create", expect.objectContaining({ project_id: "proj-2", title: "Ship the inbox" }));
    expect(onTaskFiled).toHaveBeenCalledWith(answers["tasks.create"], expect.anything());
    expect(mocks.navigate).toHaveBeenCalledWith({
      name: "trackerTask", projectId: "proj-2", deviceId: "dev-1", taskId: "task-1",
    });
    expect(dialog()).toBeNull();
  });

  it("offers a new agent in a ready workspace and not in one held for manual recovery", async () => {
    const offered = () => {
      const select = field("[data-assignee-select]");
      select.value = [...select.options].find(one => one.label === "New agent…").value;
      select.dispatchEvent(new Event("change"));
      return [...field("[data-assignee-workspace]").options].map(option => option.value);
    };
    const withStatus = (status) => workspaces.map((workspace) => ({ ...workspace, status }));
    await open("task", { projectKey: "dev-1/proj-1", workspaces: withStatus("ready") });
    expect(offered()).toContain("new_agent:ws-1");
    await opened.close();

    await open("task", { projectKey: "dev-1/proj-1", workspaces: withStatus("recovery_blocked") });
    expect(field("[data-assignee-select] option[value=project_agent]")).not.toBeNull();
    expect(offered()).not.toContain("new_agent:ws-1");
  });
});

describe("making a project on the way", () => {
  it("steps aside for the New project sheet and returns with the project chosen", async () => {
    mocks.newRepo.mockImplementation(() => document.querySelector("#scrim").classList.add("show"));
    await open("agent", { projectKey: "dev-1/proj-1" });
    type("[name=agent-label]", "Keeper");
    pick("__new__");
    expect(dialog()).toBeNull();
    expect(mocks.newRepo).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ devices, defaultDeviceId: "dev-1" }));

    const [onDone] = mocks.newRepo.mock.calls[0];
    onDone({ id: "proj-9", name: "Zephyr" }, { id: "dev-1" });
    document.querySelector("#scrim").classList.remove("show");
    await settle();
    expect(picker().value).toBe("dev-1/proj-9");
    expect(picker().selectedOptions[0].textContent).toBe("Zephyr");
    expect(field("[name=agent-label]").value).toBe("Keeper");
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it("returns after cancellation even as background views continue to paint", async () => {
    mocks.newRepo.mockImplementation(() => document.querySelector("#scrim").classList.add("show"));
    await open("agent", { projectKey: "dev-1/proj-2" });
    pick("__new__");
    document.querySelector("#scrim").classList.remove("show");
    const update = setInterval(() => document.querySelector("#opener").classList.toggle("active"), 30);
    try {
      await settle();
      expect(dialog()).not.toBeNull();
    } finally {
      clearInterval(update);
    }
  });

  it("returns to the project it was on when the sheet is cancelled", async () => {
    mocks.newRepo.mockImplementation(() => document.querySelector("#scrim").classList.add("show"));
    await open("agent", { projectKey: "dev-1/proj-2" });
    pick("__new__");
    document.querySelector("#scrim").classList.remove("show");
    await settle();
    expect(picker().value).toBe("dev-1/proj-2");
  });

  it("keeps the editor hidden across slow wizard startup and progress handoff", async () => {
    const startup = Promise.withResolvers();
    mocks.wizard.mockReturnValue({ ready: startup.promise });
    await open("agent", { projectKey: "dev-1/proj-1", environmentNavigation: { creationSupport: { "dev-1": true } } });
    type("[name=agent-label]", "Keeper");
    pick("__new__");
    await settle();
    expect(dialog()).toBeNull();
    const wizard = document.body.appendChild(document.createElement("div"));
    wizard.id = "create-scrim";
    startup.resolve();
    await flush();
    wizard.remove();
    await flush();
    const progress = document.body.appendChild(document.createElement("div"));
    progress.id = "create-workspace-progress-scrim";
    await settle();
    expect(dialog()).toBeNull();
    progress.remove();
    await settle();
    expect(field("[name=agent-label]").value).toBe("Keeper");
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it("returns the editor if the wizard cannot read its targets", async () => {
    const startup = Promise.withResolvers();
    mocks.wizard.mockReturnValue({ ready: startup.promise });
    await open("agent", { projectKey: "dev-1/proj-2", environmentNavigation: { creationSupport: { "dev-1": true } } });
    pick("__new__");
    startup.reject(new Error("Targets unavailable"));
    await settle();
    expect(picker().value).toBe("dev-1/proj-2");
    expect(dialog().textContent).toContain("Targets unavailable");
  });

  describe("on an environment device", () => {
    async function makeProject(kind, { workspaceId, ...options } = {}) {
      const scrim = Object.assign(document.createElement("div"), { id: "create-scrim" });
      mocks.wizard.mockImplementationOnce(() => {
        document.body.append(scrim);
        return { ready: Promise.resolve(), close: vi.fn() };
      });
      await open(kind, { workspaces: [], environmentNavigation: { creationSupport: { "dev-1": true } }, ...options });
      pick("__new__");
      expect(mocks.wizard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectOnly: true, navigate: expect.any(Function) }));
      expect(mocks.newRepo).not.toHaveBeenCalled();
      const location = { deviceId: "dev-1", projectId: "proj-7" };
      if (workspaceId) mocks.wizard.mock.calls[0][0].navigate({ ...location, name: "workspace", workspaceId });
      else mocks.wizard.mock.calls[0][0].navigate({ ...location, name: "project" }, { id: "proj-7", name: "Nova" });
      scrim.remove();
      await settle();
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(picker().value).toBe("dev-1/proj-7");
      expect(picker().selectedOptions[0].textContent).toBe("Nova");
    }

    it("adds a project worker after creating the first project with no workspace", async () => {
      await makeProject("agent", { projects: [] });
      expect(field("[name=workspace]").value).toBe("project");
      expect([...field("[name=workspace]").options].map(option => option.label)).toEqual(["Project (no workspace)", "New workspace…"]);
      expect(field("[name=workspace] hr")).toBeNull();
      type("[name=agent-label]", "Keeper");
      field("form").requestSubmit();
      await flush();
      expect(mocks.call.mock.calls).toEqual([
        ["project.ensure_conversation", { project_id: "proj-7" }],
        ["agent.add", expect.objectContaining({ entity_id: "run-p", project_role: "worker", name: "Keeper" })],
      ]);
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ name: "project", deviceId: "dev-1", projectId: "proj-7", agent: "agent-9" });
    });

    it("files a task after creating a project with no workspace", async () => {
      await makeProject("task");
      expect(field(".task-compose").getAttribute("aria-label")).toBe("File a task in Nova");
      type(".task-compose-title", "Review the notes");
      field("[data-compose-file]").click();
      await flush();
      expect(mocks.call).toHaveBeenCalledExactlyOnceWith("tasks.create", expect.objectContaining({ project_id: "proj-7", title: "Review the notes" }));
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ name: "trackerTask", deviceId: "dev-1", projectId: "proj-7", taskId: "task-1" });
    });

    it("preselects the workspace a legacy wizard created with the project", async () => {
      const getProjects = () => [{ id: "proj-7", name: "Nova", deviceId: "dev-1", projectKey: "dev-1/proj-7" }];
      await makeProject("agent", { projects: [], getProjects, workspaceId: "ws-7" });
      expect(field("[name=workspace]").value).toBe("workspace:ws-7");
    });
  });
});
