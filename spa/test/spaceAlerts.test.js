// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { registerSpaceProjects, watchSpaceSelection } from "../src/core/spaceView.js";
import { openSpace, rememberSpaceSupport } from "../src/core/spaces.js";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { writeAlerts, readAlertRecord } from "../src/core/alertCache.js";
import { alertOutcomeHtml } from "../src/core/alertOutcome.js";
import { answerRows } from "../src/core/alertReplies.js";
import { heldAlert, onAlertsChanged, openAlertsOn, snoozedAlertsOn } from "../src/core/alertStore.js";
import { wireDownloadChip } from "../src/core/attachmentDownload.js";
import { appIconCount } from "../src/core/appIconBadge.js";
import { alertsOnDevices } from "../src/core/attentionBubble.js";
import { alertsFor } from "../src/core/voiceAgent/alertRequests.js";
import { createVoiceFilingRecovery } from "../src/core/voiceAgent/filing.js";
import { uiAddress, updateUiState } from "../src/core/localUiState.js";
import { runOptimistic } from "../src/core/optimistic.js";
import { mountTaskCompletionToast } from "../src/core/taskCompletionToast.js";
import { dismissAllNotices, notifyError } from "../src/core/notify.js";

function setProjects(otherSpace) {
  for (const id of ["device", "alerts-on-two-projects"]) {
    registerSpaceProjects(id, [{ id: "public" }, { id: "private", space_id: otherSpace }]);
  }
}
setProjects("studio");
const stop = watchSpaceSelection();
afterAll(stop);

function switchProject(project) {
  openSpace(project === "private" ? "studio" : "default");
}

afterEach(() => {
  switchProject("public");
  dismissAllNotices();
  document.body.replaceChildren();
});

it("projects active, snoozed, resolved, incoming, and embedded alerts consistently for panels, badges, voice and chat", async () => {
  const device = "alerts-on-two-projects";
  await cacheAlertSupport(device);
  const ask = alertOf({ place: { project_id: "public", agent_id: "agent-1" } });
  const privateAsk = alertOf({ place: { project_id: "private", agent_id: "agent-1" }, text: "Private question" });
  const quiet = alertOf({ ...privateAsk, id: "quiet", snooze: { until: null } });
  const answer = { ...privateAsk, id: "answer", state: "answered", resolution: { by: { kind: "user" }, text: "Private answer" } };
  await writeAlerts(device, [ask, privateAsk, quiet, answer]);
  await vi.waitFor(() => expect(heldAlert(device, ask.id)).toEqual(ask));
  expect(openAlertsOn(device)).toEqual([ask]);
  expect(heldAlert(device, answer.id)).toBeNull();
  expect(snoozedAlertsOn(device)).toEqual([]);
  expect(alertOutcomeHtml(device, answer)).toBe("");
  const place = { kind: "agent", agentId: "agent-1" };
  expect(answerRows(device, place, [answer])).toEqual([]);
  expect(alertsOnDevices([device])).toEqual({ asks: 1, updates: 0 });
  expect(appIconCount({ rows: [], deviceIds: [device], totalUnread: 0 })).toBe(1);
  expect((await alertsFor([device])).asks.map(({ alert }) => alert)).toEqual([ask]);

  const changed = vi.fn();
  const stop = onAlertsChanged(changed);
  const incoming = { ...privateAsk, id: "incoming" };
  await writeAlerts(device, [incoming]);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(device));
  expect(openAlertsOn(device)).toEqual([ask]);
  changed.mockClear();
  switchProject("private");
  expect(openAlertsOn(device)).toEqual([privateAsk, quiet, incoming]);
  await Promise.resolve();
  expect(changed).toHaveBeenCalledWith(device);
  expect(snoozedAlertsOn(device)).toEqual([quiet]);
  expect(answerRows(device, place, []).map(({ alert }) => alert)).toEqual([answer]);
  expect(alertOutcomeHtml(device, answer)).toContain("Private answer");
  expect(Object.values((await readAlertRecord(device)).alerts)).toHaveLength(5);
  stop();
});

it("reopens voice filing notices only in their project's space and removes stale hidden error details", async () => {
  const account = { id: "two-project-account", current: () => true };
  const address = uiAddress({ view: "account", entityId: account.id, kind: "voice-filing" });
  const draft = { deviceId: "device", params: { project_id: "private", operation_id: "id", title: "Private filing" } };
  await updateUiState(address, () => ({ id: draft }));
  const recovery = createVoiceFilingRecovery(account);
  await recovery.reconcile();
  expect(document.body.textContent).not.toContain("Private");
  switchProject("private");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Private filing"));
  notifyError("Upload failed", "Private directory");
  switchProject("public");
  expect(document.body.innerHTML).not.toContain("Private");
  await recovery.reconcile();
  expect(document.body.innerHTML).not.toContain("Private");
  recovery.dispose();
});

it("does not post the result of an earlier space's action after a switch", async () => {
  const pending = Promise.withResolvers();
  const attempt = runOptimistic({ scope: "public", records: [], call: () => pending.promise, failureSummary: "Private agent" });
  switchProject("private");
  pending.reject(new Error("Private detail"));
  await expect(attempt).resolves.toBe(false);
  expect(document.body.innerHTML).not.toContain("Private");
});

it("drops an active completion and the next one in its queue on a space change", () => {
  const host = document.createElement("div");
  document.body.append(host);
  host.innerHTML = '<button data-bubble="agent" data-agent="ag-1"></button>';
  host.querySelector("button").getBoundingClientRect = () => ({ left: 400, top: 100, width: 32, height: 32 });
  const mounted = mountTaskCompletionToast(host);
  mounted.show("ag-1", ["Private first"]);
  mounted.show("ag-1", ["Private queued"]);
  expect(document.body.textContent).toContain("Private first");
  switchProject("private");
  expect(document.body.textContent).not.toContain("Private");
  mounted.dispose();
  host.remove();
});

it("drops attachment names and details from a failed download after a switch", async () => {
  const chip = document.createElement("button");
  chip.dataset.attachmentPath = "/p";
  chip.dataset.attachmentName = "Private.txt";
  const read = Promise.withResolvers();
  wireDownloadChip(chip, { active: () => true, read: () => read.promise });
  const saving = chip.onclick();
  switchProject("private");
  read.reject(new Error("Private directory"));
  await saving;
  expect(document.body.innerHTML).not.toContain("Private");
});

it("shows an ask missing its project id only while Default is the sole space", async () => {
  const device = "incomplete-alert";
  const ask = alertOf({ place: { agent_id: "agent-1" }, text: "Unattributed question" });
  await writeAlerts(device, [ask]);
  await cacheAlertSupport(device);
  try {
    rememberSpaceSupport(device, true);
    setProjects("default");
    expect(openAlertsOn(device)).toEqual([ask]);
    expect(alertsOnDevices([device]).asks).toBe(1);
    setProjects("studio");
    expect(openAlertsOn(device)).toEqual([]);
    expect(alertsOnDevices([device]).asks).toBe(0);
    expect(alertOutcomeHtml(device, ask)).toBe("");
    switchProject("private");
    expect(openAlertsOn(device)).toEqual([]);
    expect((await alertsFor([device])).asks).toEqual([]);
    expect((await readAlertRecord(device)).alerts[ask.id]).toEqual(ask);
  } finally {
    rememberSpaceSupport(device, false);
    setProjects("studio");
  }
});
