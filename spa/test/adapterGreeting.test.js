// The greeting picks the adapter (wire spec step 2.5): every greeting selects
// one and installs it, so a reconnect or a device switch onto another bridge
// version re-selects, and a bridge nobody here speaks to installs nothing.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { detailedWorkerRosterGreeting, strictWorkerRosterGreeting } from "./projectWorkerSurfaceGreetings.js";

let bridgeAdapter, bridgeCapabilities, changeEventsArmed, greetBridge, resetChangeEvents, subscriptionsActive, watchChanges;

const NONE = {
  connections: { setup: false },
  writes: { epoch: false, ackConfirmMethods: [] },
  term: { projectSources: false },
  changes: { subscriptions: false, filesHints: false, kinds: [], projectSources: false },
  git: { projectSources: false },
  fs: { treePaged: false, projectSources: false, projectSourcePath: false, uploads: false, largeUploads: false, createDirectory: false, createFile: false },
  requests: { priority: false },
  rtc: { clientLanCache: false },
  errors: { codes: false },
  diffs: { perFile: false },
  bodies: { pages: false, mediaRawPages: false },
  reviews: { snapshotRetired: false, reject: false, author: false, verdictDelivery: false, retryDelivery: false, get: false, snapshot: false, diff: false, commits: false, commit: false, since: false, anchorCommit: false, complete: false, act: false, comments: false,
      forTask: false, taskChoices: false, linkedTaskChoices: false,
      pullRequests: false, open: false, push: false, update: false, merge: false, close: false, reopen: false, refresh: false },
  tasks: { commentReads: false, asks: false, timelinePaged: false, attachments: false, watching: false, context: false, doneSinceLeft: false, commentUserNotifies: false, listPaged: false, bodyPrecondition: false, secretAttachments: false, waitingOn: false, assignProjectAgent: false },
  compaction: { harnessThresholds: false, harnessDefault: false },
  secrets: { attachments: false, sealedUpload: false, metadataEvents: false, environmentScope: false, management: false },
  conversations: { settings: false, reset: false },
  github: { repos: false },
  inbox: { messageFacts: false, pin: false },
  icons: { v1: false },
  messages: { context: false },
  threads: { postOperations: false, attachmentChunks: false, leanActivity: false, dismissFailed: false, userMessages: false, replies: false },
  branches: { finishDelete: false },
  push: { registerKey: false, revokeKey: false },
  agents: { createdBy: false, projectWorkers: false, projectWorkerSurfaces: false, rename: false },
  projects: { updateSource: false, syncBase: false, syncBasePath: false },
  environments: { list: false, createProject: false, projectOnly: false, create: false, addedSources: false, archive: false, projectRename: false, environmentRename: false, secrets: false, deleteEnvironment: false, deleteProject: false, deletePreview: false },
  workspaces: { measureSizes: false, setLocked: false, setAutoSuspend: false, suspends: false },
  webhooks: { v1: false },
  alerts: { v1: false, snooze: false },
  rift: { install: false },
};

/** What a bridge that takes subscriptions, priorities and coded refusals
 *  names in its greeting, and nothing past them. */
const SUBSCRIBING_CAPABILITIES = ["changes.subscriptions", "requests.priority", "errors.codes"];

const subscribingGreeting = () => ({
  api_version: "3.24.0",
  capabilities: SUBSCRIBING_CAPABILITIES,
  push_events: true,
  events: ["changes"],
  changes: { subscriptions: true, kinds: ["state", "thread", "git", "files"], batch_ms: { min: 1000, max: 600000 } },
});

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  ({ bridgeAdapter, bridgeCapabilities, changeEventsArmed, greetBridge, resetChangeEvents, subscriptionsActive, watchChanges } =
    await import("../src/core/changeEvents.js"));
});

afterEach(() => {
  resetChangeEvents();
  vi.useRealTimers();
});

describe("the adapter a greeting selects", () => {
  it("disables project-worker features explicitly before greeting", () => {
    expect(bridgeCapabilities().agents.projectWorkers).toBe(false);
    expect(bridgeCapabilities().agents.projectWorkerSurfaces).toBe(false);
    expect(bridgeCapabilities().tasks.assignProjectAgent).toBe(false);
  });

  it("is nothing until a bridge has been greeted", () => {
    expect(bridgeAdapter()).toBe(null);
    expect(bridgeCapabilities()).toEqual(NONE);
  });

  it("is installed through `install`, which is handed the selection", async () => {
    const install = vi.fn((selection) => selection.create(async () => ({})));
    await greetBridge(async () => subscribingGreeting(), { install });
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0][0]).toMatchObject({ major: 3, version: "3.24.0" });
    expect(bridgeAdapter()).toBe(install.mock.results[0].value);
    expect(bridgeCapabilities()).toEqual({
      connections: { setup: false },
      writes: { epoch: false, ackConfirmMethods: [] },
      // The kinds ride through as the greeting states them, so a caller can ask
      // whether this bridge carries the one it is about to subscribe to.
      changes: { subscriptions: true, filesHints: false, kinds: ["state", "thread", "git", "files"], projectSources: false },
      git: { projectSources: false, showPaths: false },
      term: { projectSources: false },
      fs: { treePaged: false, projectSources: false, projectSourcePath: false, uploads: false, largeUploads: false, createDirectory: false, createFile: false },
      models: { dynamicCatalog: false },
      requests: { priority: true },
      rtc: { clientLanCache: false },
      errors: { codes: true },
      diffs: { perFile: false },
      bodies: { pages: false, mediaRawPages: false },
      sync: { device: false, projectTasks: false, task: false },
  reviews: { snapshotRetired: false, reject: false, author: false, verdictDelivery: false, retryDelivery: false, get: false, snapshot: false, diff: false, commits: false, commit: false, since: false, anchorCommit: false, complete: false, act: false, comments: false,
      forTask: false, taskChoices: false, linkedTaskChoices: false,
      pullRequests: false, open: false, push: false, update: false, merge: false, close: false, reopen: false, refresh: false },
      // A greeting that names no task feature carries none of them.
      tasks: { commentReads: false, asks: false, timelinePaged: false, attachments: false, watching: false, context: false, doneSinceLeft: false, commentUserNotifies: false, listPaged: false, listSummaries: false, filterChoices: false, counts: false, lookup: false, file: false, listWatched: false, listAttention: false, listLinkedWorkspace: false, listTracked: false, listReviewMode: false, listOrder: false, listReadiness: false, listExcludeAssignee: false, bodyPrecondition: false, secretAttachments: false, waitingOn: false, waitingOnReviewApproval: false, subtasks: false, listSubtasks: false, assignProjectAgent: false },
      compaction: { harnessThresholds: false, harnessDefault: false },
      secrets: { attachments: false, sealedUpload: false, metadataEvents: false, environmentScope: false, management: false },
      conversations: { settings: false, reset: false },
      github: { repos: false },
      inbox: { messageFacts: false, pin: false },
      icons: { v1: false },
      spaces: { v1: false },
      messages: { context: false },
      threads: { postOperations: false, attachmentChunks: false, leanActivity: false, dismissFailed: false, userMessages: false, replies: false },
      branches: { finishDelete: false },
      push: { registerKey: false, revokeKey: false },
      agents: { createdBy: false, projectWorkers: false, projectWorkerSurfaces: false, rename: false },
      projects: { updateSource: false, syncBase: false, syncBasePath: false },
      environments: { list: false, createProject: false, projectOnly: false, create: false, addedSources: false, archive: false, projectRename: false, environmentRename: false, secrets: false, deleteEnvironment: false, deleteProject: false, deletePreview: false },
      workspaces: { measureSizes: false, setLocked: false, setAutoSuspend: false, suspends: false },
      webhooks: { v1: false },
      alerts: { v1: false, snooze: false },
      rift: { install: false },
    });
  });

  it("installs nothing for an unversioned greeting", async () => {
    await greetBridge(async () => ({ push_events: true }));
    expect(bridgeAdapter()).toBe(null);
    expect(bridgeCapabilities()).toEqual(NONE);
    expect(changeEventsArmed()).toBe(false);
  });

  it("enables the dynamic catalog only when the current greeting advertises it", async () => {
    const greeting = { ...subscribingGreeting(), api_version: "3.85.0" };
    await greetBridge(async () => ({
      ...greeting, capabilities: [...greeting.capabilities, "models.dynamicCatalog"],
    }));
    expect(bridgeCapabilities().models).toEqual({ dynamicCatalog: true });
    await greetBridge(async () => greeting);
    expect(bridgeCapabilities().models).toEqual({ dynamicCatalog: false });
  });

  it("changes project worker detail support with each greeting", async () => {
    for (const [greeting, detail] of [
      [strictWorkerRosterGreeting, false], [detailedWorkerRosterGreeting, true], [strictWorkerRosterGreeting, false],
    ]) {
      await greetBridge(async () => greeting);
      expect(bridgeCapabilities().agents).toMatchObject({ projectWorkers: true, projectWorkerSurfaces: detail });
    }
  });

  it("installs nothing when the bridge refuses the greeting", async () => {
    await greetBridge(async () => { throw new Error("unknown method: session.hello"); });
    expect(bridgeAdapter()).toBe(null);
    expect(bridgeCapabilities()).toEqual(NONE);
  });

  it("installs nothing for a bridge above every adapter, and neither arms nor refetches", async () => {
    const refresh = vi.fn();
    watchChanges({ refresh });
    const install = vi.fn(() => null);
    const armed = await greetBridge(async () => ({ api_version: "4.0.0", push_events: true }), { install });
    expect(install).toHaveBeenCalledWith({ unsupported: "app", version: "4.0.0" });
    expect(armed).toBe(false);
    expect(changeEventsArmed()).toBe(false);
    expect(bridgeAdapter()).toBe(null);
    expect(bridgeCapabilities()).toEqual(NONE);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("re-selects on every greeting: a reconnect onto another bridge version replaces the adapter", async () => {
    await greetBridge(async () => subscribingGreeting());
    expect(bridgeCapabilities().changes.subscriptions).toBe(true);
    await greetBridge(async () => ({ api_version: "4.0.0" }));
    expect(bridgeAdapter()).toBe(null);
    await greetBridge(async () => ({ push_events: true }));
    expect(bridgeAdapter()).toBe(null);
    expect(bridgeCapabilities().changes.subscriptions).toBe(false);
    expect(changeEventsArmed()).toBe(false);
  });

  it("does not install for a greeting whose session stopped owning the application", async () => {
    const install = vi.fn();
    await greetBridge(async () => subscribingGreeting(), { install, isCurrent: () => false });
    expect(install).not.toHaveBeenCalled();
    expect(bridgeAdapter()).toBe(null);
  });

  it("rechecks greeting authority after negotiation, before installing its verdict", async () => {
    let current = true;
    const install = vi.fn();
    const isCurrent = () => {
      const answer = current;
      // A newer greeting starts after negotiation returns, before its caller
      // resumes to install the negotiated adapter.
      queueMicrotask(() => { current = false; });
      return answer;
    };
    await greetBridge(async () => ({ api_version: "3.24.0" }), { install, isCurrent });
    expect(install).not.toHaveBeenCalled();
    expect(bridgeAdapter()).toBe(null);
  });

  it("serves subscriptions off the adapter's capabilities, not the raw greeting", async () => {
    const call = vi.fn(async () => subscribingGreeting());
    await greetBridge(call);
    expect(call.mock.calls.map(([, params]) => params.changes)).toEqual(["subscriptions"]);
    expect(subscriptionsActive()).toBe(true);
    await greetBridge(async () => ({ ...subscribingGreeting(), capabilities: [] }));
    expect(subscriptionsActive()).toBe(false);
  });
});
