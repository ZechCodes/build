// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { mountTaskReviewFeedback, openTaskReviewer } from "../src/core/taskReviewFeedback.js";
import { timelineRows } from "../src/core/trackerTimeline.js";
import { lostReply, reviewBridge, reviewWrites } from "./taskReviewBridgeFixture.js";
import { timelineHtml } from "../src/core/trackerTaskRender.js";


globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const anchor = { snapshot_id: "snap-1", directory_id: "dir:1", path: "a<&.js", side: "new", line: 12 };
const until = async (ready) => {
  for (let attempt = 0; attempt < 40 && !ready(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(ready()).toBe(true);
};
const mount = (host, callRpc = vi.fn(async () => ({})), over = {}) => mountTaskReviewFeedback(host, {
  deviceId: "device", projectId: "project", taskId: "task", snapshot: { id: "snap-1", number: 2 },
  callRpc, reviewMode: "pull_request", ...over,
});

beforeEach(() => { document.body.innerHTML = ""; });

describe("task review feedback", () => {
  it.each([
    [{ kind: "user" }, { kind: "agent", agent_id: "assigned" }, true, true],
    [{ kind: "agent", agent_id: "assigned" }, { kind: "agent", agent_id: "assigned" }, true, true],
    [{ kind: "agent", agent_id: "other" }, { kind: "agent", agent_id: "assigned" }, true, false],
    [{ kind: "user" }, null, false, null],
  ])("gates Reject by capability and deciding reviewer %j", async (reviewer, assignee, reject, enabled) => {
    const host = document.createElement("div"); document.body.append(host);
    const feedback = mount(host, vi.fn(), { taskId: `reject-${reviewer.kind}-${reviewer.agent_id}-${reject}`, support: { reject }, reviewer, task: { assignee } });
    await feedback.ready;
    const button = host.querySelector('[data-review-verdict="reject"]');
    if (enabled === null) expect(button).toBeNull();
    else expect(button.disabled).toBe(!enabled);
    feedback.dispose();
  });

  it("requires a reason in the Reject confirmation and tells the author to stop", async () => {
    const host = document.createElement("div"); document.body.append(host);
    const bridge = reviewBridge(); const { callRpc } = bridge;
    const feedback = mount(host, callRpc, { taskId: "reject-reason", support: { reject: true, author: true }, authorLabel: "@Builder" });
    await feedback.ready;
    host.querySelector('[data-review-verdict="reject"]').click();
    await until(() => Boolean(document.querySelector('#confirm-scrim')));
    const modal = document.querySelector('#confirm-scrim');
    expect(modal.textContent).toContain("Nothing is merged. @Builder is told to stop. You can reopen later.");
    const reason = modal.querySelector('[data-review-reject-reason]');
    expect(reason.required).toBe(true);
    expect(modal.querySelector('[data-confirm-ok]').disabled).toBe(true);
    reason.value = '  '; reason.dispatchEvent(new Event('input'));
    expect(modal.querySelector('[data-confirm-ok]').disabled).toBe(true);
    reason.value = 'This direction no longer fits the product.'; reason.dispatchEvent(new Event('input'));
    modal.querySelector('[data-confirm-ok]').click();
    await until(() => bridge.sent().length === 1);
    expect(bridge.sent()[0]).toMatchObject({ body: 'This direction no longer fits the product.', opinion: { snapshot_id: 'snap-1', verdict: 'reject' } });
    feedback.dispose();
  });

  it("renders old anchor metadata and a reply action after a review is replaced", () => {
    const rows = timelineRows([{ type: "comment", id: "tc-2", body: "old", author: { kind: "user" },
      anchor, opinion: { snapshot_id: "snap-1", verdict: "approve" }, reply_to: "tc-1" }]);
    const html = timelineHtml(rows, { reviewSnapshots: [{ id: "snap-1", number: 2 }] });
    expect(html).toContain("Revision 2");
    expect(html).not.toContain("Revision snap-1");
    expect(html).toContain("Approved");
    expect(html).toContain("data-review-anchor=");
    expect(html).toContain("data-review-reply=\"tc-2\"");
    expect(html).toContain("a&lt;&amp;.js");
    const withoutMetadata = timelineHtml(rows, { reviewSnapshots: [{ id: "new-snapshot", number: 3 }] });
    expect(withoutMetadata).toContain("Earlier revision");
    expect(withoutMetadata).not.toContain("Revision snap-1");
  });

  it("opens the ordinary assignee picker with the snapshot in its note", async () => {
    const picker = openTaskReviewer({
      task: { id: "task", number: 7, title: "Check API", assignee: null },
      snapshot: { id: "snap-1", number: 2 },
      feed: { items: [], workspaces: [] }, projectKey: "device|project",
      callRpc: vi.fn(),
    });
    expect(document.querySelector("#task-assign-note").value).toContain("revision 2 of task #7");
    await picker.close();
  });

  it("collects inline comments in a tray, edits, jumps and removes them", async () => {
    const host = document.createElement("div");
    const verdictHost = document.createElement("div");
    const inline = document.createElement("div");
    document.body.append(host, verdictHost, inline);
    const onJump = vi.fn();
    const feedback = mount(host, vi.fn(), { taskId: "tray", verdictHost, onJump, placeComposer: (form) => { inline.append(form); return true; } });
    await feedback.ready;
    await feedback.comment(anchor);
    const form = inline.querySelector('[data-review-inline-composer]');
    expect(form).not.toBeNull();
    const field = form.querySelector("textarea");
    field.value = "Review this line";
    field.dispatchEvent(new Event("input"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => host.querySelectorAll('[data-review-draft]').length === 1);
    expect(host.textContent).toContain("Review this line");
    host.querySelector('[data-review-draft-jump]').click();
    expect(onJump).toHaveBeenCalledWith(anchor, "changes");
    host.querySelector('[data-review-draft-edit]').click();
    await until(() => inline.querySelector('textarea')?.value === "Review this line");
    const edit = inline.querySelector('textarea');
    edit.value = "Edited"; edit.dispatchEvent(new Event("input"));
    await until(() => host.textContent.includes("Edited"));
    host.querySelector('[data-review-draft-remove]').click();
    await until(() => host.querySelectorAll('[data-review-draft]').length === 0);
    feedback.dispose();
  });

  it("restores pending comments after remount and keeps historical verdicts disabled", async () => {
    const host = document.createElement('div');
    const bar = document.createElement('div');
    const inline = document.createElement('div');
    document.body.append(host, bar, inline);
    const options = { taskId: "reload", verdictHost: bar, latestSnapshotId: () => "newer", placeComposer: (form) => { inline.append(form); return true; } };
    const first = mount(host, vi.fn(), options);
    await first.ready;
    await first.comment(anchor);
    const field = inline.querySelector('textarea');
    field.value = 'Retained'; field.dispatchEvent(new Event('input'));
    await until(() => host.textContent.includes('Retained'));
    first.dispose();
    const next = mount(host, vi.fn(), options);
    await next.ready;
    expect(host.textContent).toContain('Retained');
    expect(host.textContent).toContain('earlier revision');
    expect([...bar.querySelectorAll('[data-review-verdict]')].every((button) => button.disabled)).toBe(true);
    expect(bar.querySelectorAll('[data-review-verdict]').length).toBe(2);
    expect(host.querySelector('select')).toBeNull();
    next.dispose();
  });

  it("holds a refused batch in the tray and restores drafts for correction", async () => {
    const host = document.createElement('div'); const bar = document.createElement('div'); const inline = document.createElement('div');
    document.body.append(host, bar, inline);
    const rows = new Map(); let change;
    const service = { supports: () => true, canEnqueue: () => true, subscribe: (fn) => { change = fn; return () => {}; }, readOperations: () => [...rows.values()],
      enqueueBatch: vi.fn(async (inputs) => { inputs.forEach((row) => rows.set(row.operationId, { ...row, state: 'queued', acknowledged: false })); return inputs.map((row) => row.operationId); }),
      cancelUnsentBatch: vi.fn(async () => {}) };
    const feedback = mount(host, vi.fn(), { taskId: 'refused', writeOperations: service, verdictHost: bar, placeComposer: (form) => { inline.append(form); return true; } });
    await feedback.ready; await feedback.comment(anchor);
    const field = inline.querySelector('textarea'); field.value = 'Fix this'; field.dispatchEvent(new Event('input'));
    await until(() => host.querySelectorAll('[data-review-draft]').length === 1);
    inline.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    host.querySelector('[data-review-comment-batch]').click();
    await until(() => rows.size === 1);
    const row = [...rows.values()][0];
    rows.set(row.operationId, { ...row, acknowledged: true, state: 'failed', effect: 'unapplied', error: { message: 'That line is unavailable' } }); change();
    await until(() => host.textContent.includes('That line is unavailable'));
    expect(host.querySelector('[data-review-draft-edit]').disabled).toBe(true);
    host.querySelector('[data-review-recover]').click();
    await until(() => !host.querySelector('[data-review-draft-edit]').disabled);
    host.querySelector('[data-review-draft-remove]').click();
    await until(() => host.querySelectorAll('[data-review-draft]').length === 0);
    feedback.dispose();
  });

  it("refreshes once when a queued review gets a terminal refusal and keeps its draft", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let rows = [];
    let publishOperations;
    let terminal = false;
    const service = {
      supports: () => true, canEnqueue: () => true, subscribe: (fn) => { publishOperations = fn; return () => {}; },
      readOperations: () => rows,
      enqueueBatch: async (operations) => {
        rows = operations.map((row) => ({ ...row, state: "queued" }));
        return rows.map(({ operationId }) => operationId);
      },
      cancelUnsentBatch: async () => {},
    };
    const onSent = vi.fn();
    const onTerminal = vi.fn(() => { terminal = true; });
    const feedback = mount(host, vi.fn(), { taskId: "terminal-queued", writeOperations: service,
      onSent, onTerminal, allowComments: () => !terminal });
    await feedback.ready;
    const summary = host.querySelector("[data-review-summary]");
    summary.value = "Keep my review";
    summary.dispatchEvent(new Event("input"));
    const submit = host.querySelector("[data-review-comment-batch]");
    await until(() => !submit.disabled);
    submit.click();
    await until(() => onSent.mock.calls.length === 1);
    rows = rows.map((row) => ({ ...row, acknowledged: true, state: "failed", effect: "unapplied",
      confirmation: { error: { code: "task_terminal", message: "This review is Closed." } } }));
    publishOperations();
    await until(() => host.textContent.includes("This review is Closed."));
    publishOperations();
    expect(onTerminal).toHaveBeenCalledTimes(1);
    host.querySelector("[data-review-recover]").click();
    await until(() => host.querySelector("[data-review-recover]").hidden);
    expect(summary.value).toBe("Keep my review");
    expect(submit.disabled).toBe(true);
    feedback.dispose();
  });

  it("offers retry when durable enqueue fails without discarding the saved review", async () => {
    const host = document.createElement('div'); const bar = document.createElement('div'); const inline = document.createElement('div');
    document.body.append(host, bar, inline);
    const enqueueBatch = vi.fn().mockRejectedValueOnce(new Error('Local storage is full')).mockResolvedValue([]);
    const service = { supports: () => true, canEnqueue: () => true, subscribe: () => () => {}, readOperations: () => [], enqueueBatch };
    const feedback = mount(host, vi.fn(), { taskId: 'enqueue-error', writeOperations: service, verdictHost: bar, placeComposer: (form) => { inline.append(form); return true; } });
    await feedback.ready; await feedback.comment(anchor);
    const field = inline.querySelector('textarea'); field.value = 'Keep this draft'; field.dispatchEvent(new Event('input'));
    await until(() => host.querySelectorAll('[data-review-draft]').length === 1);
    inline.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    host.querySelector('[data-review-comment-batch]').click();
    await until(() => host.textContent.includes('Local storage is full'));
    expect(host.querySelector('[data-review-retry]').hidden).toBe(false);
    expect(host.querySelector('[data-review-recover]').hidden).toBe(true);
    host.querySelector('[data-review-retry]').click();
    await until(() => enqueueBatch.mock.calls.length === 2);
    expect(enqueueBatch.mock.calls[1][0]).toEqual(enqueueBatch.mock.calls[0][0]);
    expect(host.textContent).toContain('Keep this draft');
    feedback.dispose();
  });

  describe("with a bridge that does not list task comments", () => {
    async function open(taskId, faults) {
      const host = document.createElement("div"); document.body.append(host);
      const bridge = reviewBridge({ faults }); const writes = reviewWrites();
      const onSent = vi.fn();
      const feedback = mount(host, bridge.callRpc, { taskId, writeOperations: writes.service, onSent });
      await feedback.ready;
      const press = async (verdict) => {
        host.querySelector(`[data-review-verdict="${verdict}"]`).click();
        await until(() => Boolean(document.querySelector("[data-confirm-ok]")));
        document.querySelector("[data-confirm-ok]").click();
      };
      return { host, bridge, writes, onSent, feedback, press, status: () => host.querySelector("[data-review-submit-status]").textContent,
        retry: host.querySelector("[data-review-retry]"), edit: host.querySelector("[data-review-recover]") };
    }

    it("submits the verdict and clears the status", async () => {
      const { bridge, writes, onSent, feedback, press, status, retry } = await open("real-verdict");
      await writes.connect();
      await press("request_changes");
      await until(() => onSent.mock.calls.length === 1);
      expect(bridge.comments()).toEqual([expect.objectContaining({ body: "Changes requested.", opinion: { snapshot_id: "snap-1", verdict: "request_changes" } })]);
      expect(status()).toBe("");
      expect(retry.hidden).toBe(true);
      feedback.dispose();
    });

    it("says a review saved while the device is away will send, then sends it", async () => {
      const { bridge, writes, feedback, press, status, retry } = await open("real-offline");
      await press("approve");
      await until(() => status().includes("It will send when this device is available"));
      expect(retry.hidden).toBe(true);
      await writes.connect();
      await until(() => status() === "");
      expect(bridge.comments()).toHaveLength(1);
      feedback.dispose();
    });

    it("says the result is unknown after a lost reply, and Retry checks first", async () => {
      const { bridge, writes, onSent, feedback, press, status, retry, edit } = await open("real-lost", [{ error: lostReply() }]);
      await writes.connect();
      await press("approve");
      await until(() => status().includes("it isn't known whether your review was sent"));
      expect(status()).toContain("won't send it twice");
      expect(edit.hidden).toBe(true);
      await until(() => !retry.disabled);
      bridge.store(bridge.sent()[0]);
      retry.click();
      await until(() => onSent.mock.calls.length === 1);
      expect(bridge.sent()).toHaveLength(1);
      feedback.dispose();
    });
  });

  it("posts a summary-only Comment without a verdict", async () => {
    const host = document.createElement('div'); document.body.append(host);
    const bridge = reviewBridge(); const { callRpc } = bridge; const feedback = mount(host, callRpc, { taskId: 'summary-only' });
    await feedback.ready;
    const field = host.querySelector('[data-review-summary]');
    field.value = 'A general review note'; field.dispatchEvent(new Event('input'));
    await until(() => !host.querySelector('[data-review-comment-batch]').disabled);
    host.querySelector('[data-review-comment-batch]').click();
    await until(() => bridge.sent().length === 1);
    expect(bridge.sent()[0]).toEqual({ task_id: 'summary-only', body: 'A general review note' });
    feedback.dispose();
  });

  it.each(['approve', 'request_changes'])("confirms %s with what happens next and submits pending comments", async (verdict) => {
    const host = document.createElement('div');
    const bar = document.createElement('div');
    document.body.append(host, bar);
    const bridge = reviewBridge(); const { callRpc } = bridge;
    const feedback = mount(host, callRpc, { taskId: verdict, verdictHost: bar, support: { reject: true } });
    await feedback.ready;
    bar.querySelector(`[data-review-verdict="${verdict}"]`).click();
    await until(() => Boolean(document.querySelector('#confirm-scrim')));
    expect(document.querySelector('#confirm-scrim').textContent).toContain(verdict === 'approve' ? "The author is told it's approved and takes it forward (merge, deploy, …)" : 'The author is told and continues');
    document.querySelector('[data-confirm-ok]').click();
    await until(() => bridge.sent().length === 1);
    expect(bridge.sent()[0]).toMatchObject({ opinion: { snapshot_id: 'snap-1', verdict } });
    feedback.dispose();
  });
});
