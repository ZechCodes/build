// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { uiAddress, updateUiState } from "../src/core/localUiState.js";
import { readUiRecord } from "../src/core/localUiStore.js";
import { dismissAllNotices } from "../src/core/notify.js";
import * as filing from "../src/core/voiceAgent/filing.js";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("../src/core/voiceAgent/dataReads.js", () => ({
  voiceDeviceCurrent: () => true,
  voiceRpc: (target, lifetime, commit) => (verb, params) => Promise.resolve(commit(() =>
    lifetime.current() ? rpc(target.deviceId, verb, params) : null)),
}));

const target = { deviceId: "fixture-device", projectId: "fixture-project" };
const row = { target, qualified: "Fixture project · Fixture machine" };
const directory = { currentRow: async () => row, describe: () => ({ id: "project-1", name: "Fixture project", device: "Fixture machine" }) };
const lifetime = { current: () => true, sent: () => {} };
const commit = async (effect) => effect();
const receipt = { receipt_incarnation: "original-store", task: null };
const filed = { ...receipt, task: { id: "created", number: 24 } };
const address = (account) => uiAddress({ view: "account", entityId: account.id, kind: "voice-filing" });
const account = (id) => ({ id, current: () => true });
const saved = async (scope) => (await readUiRecord(address(scope)))?.value;
const draft = (id, extra = {}) => ({ deviceId: target.deviceId, at: 0,
  params: { project_id: target.projectId, operation_id: id, title: `Draft ${id}`, ...extra } });

function noticeButton(label) {
  return [...document.querySelectorAll("#notices button")].find((button) => button.textContent === label);
}

afterEach(() => {
  rpc.mockReset();
  dismissAllNotices();
  document.body.innerHTML = "";
});

it("files a fresh task after sixteen unsent or uncertain voice filings", async () => {
  const scope = account("fresh-filing");
  const old = Array.from({ length: 16 }, (_, i) => [i, draft(String(i), i % 2 ? { receipt_incarnation: "original-store" } : {})]);
  await updateUiState(address(scope), () => Object.fromEntries(old));
  rpc.mockResolvedValueOnce(receipt).mockResolvedValueOnce(filed);
  const plan = filing.taskFilingPlan({ title: "New task" }, row, directory, lifetime, scope);

  const place = { filed_in: { project: "Fixture project", device: "Fixture machine" } };
  await expect(plan.execute(commit)).resolves.toEqual({ status: "filed", number: 24, ...place,
    note: "Filed with a title only. It has no description." });
  expect(rpc).toHaveBeenLastCalledWith(target.deviceId, "tasks.file", expect.objectContaining({
    project_id: target.projectId, receipt_incarnation: "original-store", title: "New task",
  }));
  expect(Object.keys(await saved(scope))).toHaveLength(16);

  rpc.mockResolvedValueOnce(receipt).mockResolvedValueOnce(filed);
  const described = filing.taskFilingPlan({ title: "New task", body: "What it needs" }, row, directory, lifetime, scope);
  await expect(described.execute(commit)).resolves.toEqual({ status: "filed", number: 24, ...place });
});

it.each([
  ["draft_saved", "nothing could be filed there", [{}]],
  ["unknown", "the bridge never answered", [receipt, null, null]],
])("does not call it filed when the task is %s because %s", async (status, _, replies) => {
  replies.forEach((reply) => rpc.mockResolvedValueOnce(reply));
  const plan = filing.taskFilingPlan({ title: "New task" }, row, directory, lifetime, account(`not-filed-${status}`));
  await expect(plan.execute(commit)).resolves.toEqual({ status, project: "Fixture project", device: "Fixture machine" });
});

it("offers one notice across reconnects and only files an unsent draft after Retry", async () => {
  const scope = account("unsent-draft");
  await updateUiState(address(scope), () => ({ unsent: draft("unsent") }));
  const recovery = filing.createVoiceFilingRecovery(scope);
  await recovery.reconcile(target.deviceId);
  await recovery.reconcile(target.deviceId);
  await recovery.reconcile(target.deviceId);
  expect(document.querySelectorAll("#notices .notice.error")).toHaveLength(1);
  expect(document.querySelector("#notices .notice-summary").textContent).not.toContain("×");
  expect(rpc).not.toHaveBeenCalled();

  rpc.mockResolvedValueOnce(receipt).mockResolvedValueOnce(filed);
  noticeButton("Retry").click();
  await vi.waitFor(() => expect(noticeButton("Retry")).toBeUndefined());
  expect(rpc.mock.calls).toEqual([
    [target.deviceId, "tasks.file", { project_id: target.projectId, operation_id: "unsent", receipt_only: true }],
    [target.deviceId, "tasks.file", { ...draft("unsent").params, receipt_incarnation: "original-store" }],
  ]);
  expect(await saved(scope)).toEqual({});
  recovery.dispose();
});

it("cannot refile an uncertain operation against a replaced store and lets the user discard it", async () => {
  const scope = account("uncertain-draft");
  await updateUiState(address(scope), () => ({ uncertain: draft("uncertain", { receipt_incarnation: "original-store" }) }));
  rpc.mockResolvedValue({ receipt_incarnation: "replacement-store", task: null });
  const recovery = filing.createVoiceFilingRecovery(scope);
  await recovery.reconcile(target.deviceId);
  noticeButton("Retry").click();
  await vi.waitFor(() => expect(noticeButton("Retry").disabled).toBe(false));
  expect(rpc.mock.calls).toHaveLength(2);
  expect(rpc.mock.calls.every(([, , params]) => params.receipt_only && params.receipt_incarnation === "original-store")).toBe(true);
  expect(await saved(scope)).toHaveProperty("uncertain");

  noticeButton("Discard").click();
  await vi.waitFor(() => expect(noticeButton("Discard")).toBeUndefined());
  expect(await saved(scope)).toEqual({});
  expect(rpc.mock.calls).toHaveLength(2);
  recovery.dispose();
});

it("clears an uncertain filing when Retry finds its existing receipt without sending a second write", async () => {
  const scope = account("accepted-draft");
  await updateUiState(address(scope), () => ({ accepted: draft("accepted", { receipt_incarnation: "original-store" }) }));
  rpc.mockRejectedValueOnce(Error("temporarily unavailable")).mockResolvedValueOnce(filed);
  const recovery = filing.createVoiceFilingRecovery(scope);
  await recovery.reconcile(target.deviceId);

  noticeButton("Retry").click();
  await vi.waitFor(() => expect(noticeButton("Retry")).toBeUndefined());
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc).toHaveBeenLastCalledWith(target.deviceId, "tasks.file", {
    project_id: target.projectId, operation_id: "accepted", receipt_only: true, receipt_incarnation: "original-store",
  });
  expect(await saved(scope)).toEqual({});
  expect(document.querySelector(".notice.success").textContent).toContain("Voice filed task #24");
  recovery.dispose();
});
