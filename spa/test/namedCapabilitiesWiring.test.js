/** @vitest-environment jsdom */
// Keep the bridge's real session.hello and the SPA's greeting, adapter, gate,
// and task page on one path. A names-only greeting must reach the watch
// control without a minor-version guess making up a missing capability.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { BRIDGE_FIXTURE_TEST_MS, runBridgeProbe } from "./bridgeFixture.js";
import { columns, comment, task as wireTask, taskSecretDetail } from "./trackerWireFixture.js";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
import versions from "../../fixtures/api/versions.json";
import greetingFixture from "../../fixtures/api/v1/session.hello.json";
import { readSyncEnvironments, readSyncLists } from "../src/core/syncLists.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { bridgeCapabilities, greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
const { carriesWatching } = await import("../src/core/trackerWatch.js");
const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
const { writeTasksRecord } = await import("../src/core/trackerCache.js");
const { taskMutationsPending } = await import("../src/core/taskMutationFence.js");
const { wipeCache } = await import("../src/core/localCache.js");

describe("watching from the real bridge", () => {
  const taskAnswer = taskSecretDetail(
    task({ id: "task-1", number: 122, watched: false }),
    [comment({ id: "tc-1", task_id: "task-1" })],
  );
  let realGreeting;
  let host;
  let page;
  let calls;
  let releaseWatchRefresh;

  beforeAll(async () => {
    // The Rust test calls the real FrameHandler and prints the wire envelope.
    // Generate it on demand so plain `npx vitest run` needs no prepared file.
    const stdout = await runBridgeProbe("the_greeting_and_the_probe_report_the_api_version", {
      env: { BUILD_PRINT_HELLO_CAPABILITIES: "1" }, maxBuffer: 2 * 1024 * 1024,
    });
    const marked = stdout.split(/\r?\n/).find((line) => line.includes("BUILD_REAL_HELLO="));
    expect(marked, "Rust must emit the actual session.hello reply").toBeDefined();
    const envelope = JSON.parse(marked.slice(marked.indexOf("BUILD_REAL_HELLO=") + "BUILD_REAL_HELLO=".length));
    expect(envelope.ok).toBe(true);
    realGreeting = envelope.result;
    expect(realGreeting.api_version).toBe(versions.current);
    expect(realGreeting.capabilities).toContain("tasks.watching");
  }, BRIDGE_FIXTURE_TEST_MS);

  beforeEach(async () => {
    resetChangeEvents();
    // Clear the database behind the cache's open connection.
    await wipeCache();
    document.body.innerHTML = '<div id="task"></div>';
    host = document.querySelector("#task");
    await writeTasksRecord("dev-1", "proj-1", { tasks: [], columns: columns() });
    calls = [];
    page = null;
    releaseWatchRefresh = null;
  });

  afterEach(async () => {
    page?.dispose();
    releaseWatchRefresh?.();
    resetChangeEvents();
    await vi.waitFor(() => expect(taskMutationsPending("dev-1")).toBe(0));
  });

  async function mountWith(greeting) {
    let watchSent = false, firstWatchPaint;
    // Leave the optimistic value on disk until the fixture has disposed
    // this page. Its covering read cannot correct the next fixture's setup.
    const watchRefresh = new Promise((resolve) => {
      releaseWatchRefresh = () => resolve(taskAnswer);
    });
    const call = async (method, params) => {
      calls.push([method, params]);
      if (method === "session.hello") return greeting;
      if (method === "tasks.watch") watchSent = true;
      if (method === "tasks.secretDetail") return watchSent ? watchRefresh : taskAnswer;
      return {};
    };
    await greetBridge(call, { deviceId: "dev-1", strict: true });
    const firstPaint = new MutationObserver(() => {
      const button = host.querySelector(".rail-watch");
      if (!button) return;
      firstWatchPaint = button.getAttribute("aria-pressed");
      firstPaint.disconnect();
    });
    firstPaint.observe(host, { childList: true, subtree: true });
    page = mountTaskPage(host, {
      projectId: "proj-1", deviceId: "dev-1", projectKey: "dev-1|proj-1", taskId: "task-1",
      callRpc: call,
      catalog: () => ({ providers: [] }),
      refreshCatalog: async () => ({ providers: [] }),
      feed: () => ({ workspaces: [], items: [], projects: [] }),
      navigate: () => {},
    });
    try {
      await vi.waitFor(() => expect(host.querySelector(".task-page-title")).not.toBeNull());
      return firstWatchPaint;
    } finally {
      firstPaint.disconnect();
    }
  }

  it("renders and wires watching from the real names-only bridge greeting", async () => {
    await mountWith(realGreeting);
    expect(bridgeCapabilities("dev-1").tasks.watching).toBe(true);
    expect(carriesWatching("dev-1")).toBe(true);
    const button = host.querySelector(".rail-watch");
    expect(button).not.toBeNull();
    button.click();
    await vi.waitFor(() => expect(calls).toContainEqual(["tasks.watch", { task_id: "task-1" }]));
  });

  it("still offers watching when the same bridge version omits its name", async () => {
    const greeting = {
      ...realGreeting,
      capabilities: realGreeting.capabilities.filter((name) => name !== "tasks.watching"),
    };
    const firstWatchPaint = await mountWith(greeting);
    expect(bridgeCapabilities("dev-1").tasks.watching).toBe(false);
    expect(carriesWatching("dev-1")).toBe(false);
    expect(firstWatchPaint).toBe("false");
    expect(host.querySelector(".rail-watch")?.getAttribute("aria-pressed")).toBe("false");
    expect(calls.some(([method]) => method === "tasks.read_through")).toBe(false);
  });
});


describe("environment list capability wiring", () => {
  beforeEach(async () => {
    resetChangeEvents();
    await wipeCache();
  });
  afterEach(() => resetChangeEvents());

  const greet = (capabilities) => greetBridge(async (method) => method === "session.hello"
    ? { ...greetingFixture.result, capabilities } : {}, { deviceId: "dev-1", strict: true });
  const readLists = async () => {
    const ask = vi.fn(async () => ({ projects: [], workspaces: [], environments: [] }));
    const landList = vi.fn();
    await readSyncLists({ deviceId: "dev-1", active: () => true }, { ask, landList, landBoard: vi.fn() });
    return { ask, landList };
  };

  it.each([[], ["environment-support"], ["environment.list"], ["environments.create"]])(
    "asks no environment.list when the greeting only names %j", async (capabilities) => {
      await greet(capabilities);
      const { ask, landList } = await readLists();
      expect(ask.mock.calls.map(([, method]) => method)).toEqual(["board.list", "project.list", "workspace.list"]);
      expect(landList.mock.calls.map(([kind]) => kind)).toEqual(["projects", "workspaces"]);
    });

  it("asks environment.list only when its greeting names environments", async () => {
    await greet(["environments"]);
    const { ask, landList } = await readLists();
    expect(ask.mock.calls.map(([, method]) => method)).toContain("environment.list");
    expect(landList).toHaveBeenCalledWith("environments", [], expect.any(Object), expect.any(String));
  });

  it("stops asking environment.list after a greeting removes support", async () => {
    await greet(["environments"]);
    await greet([]);
    const { ask } = await readLists();
    expect(ask.mock.calls.some(([, method]) => method === "environment.list")).toBe(false);
  });

  it("cancels a queued environment.list when a newer greeting removes support", async () => {
    await greet(["environments"]);
    let release;
    const admission = new Promise((resolve) => { release = resolve; });
    const sent = [];
    const entered = vi.fn();
    const landList = vi.fn();
    const ask = async (context, method) => {
      entered();
      await admission;
      if (!context.active()) return null;
      sent.push(method);
      return { environments: [] };
    };
    const reading = readSyncEnvironments({ deviceId: "dev-1", active: () => true }, { ask, landList });
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
    await greet([]);
    release();
    await reading;
    expect(sent).toEqual([]);
    expect(landList).not.toHaveBeenCalled();
  });
});
