// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountReviewDecision } from "../src/core/taskReviewDecision.js";
import { mountTaskReviewFeedback } from "../src/core/taskReviewFeedback.js";
import { wipeUiRecords } from "../src/core/localUiStore.js";

const support = { comments: true, pullRequests: true, merge: true, reject: true };
const snapshot = { id: "r2", number: 2, directories: [{ base: { name: "<main>" } }] };
const state = (status = "open", extra = {}) => ({
  task: { assignee: { kind: "user" } }, snapshot, support,
  review: { mode: "pull_request", snapshots: [snapshot], pull_request: { status, latest_published_snapshot_id: "r2" } },
  ...extra,
});
let decision, feedback, decisionHost, trigger, feedbackHost;
beforeEach(async () => {
  await wipeUiRecords();
  document.body.innerHTML = '<div id="decision"></div><button id="review" hidden>Review changes</button><div id="feedback"></div>';
  decisionHost = document.querySelector("#decision");
  trigger = document.querySelector("#review");
  feedbackHost = document.querySelector("#feedback");
  decision = mountReviewDecision({ decisionHost, trigger, feedbackHost });
});
afterEach(() => { feedback?.dispose(); decision.dispose(); });

it.each([
  ["open", "Review required"], ["approved", "Approved"], ["changes_requested", "Changes requested"],
  ["merged", "Merged"], ["closed", "Closed"], ["rejected", "Rejected"],
])("labels the saved %s state and hides opinions on terminal reviews", (status, label) => {
  const terminal = ["merged", "closed", "rejected"].includes(status);
  decision.update(state(status, { terminal }));
  expect(decisionHost.textContent).toContain(label);
  expect(decisionHost.querySelector("main")).toBeNull();
  expect(decision.verdictHost.hidden).toBe(terminal);
  expect(trigger.hidden).toBe(terminal);
});

it.each([["running", "Merge in progress"], ["failed", "Merge failed"], ["interrupted", "Merge interrupted"]])(
  "shows a %s attempt for the current revision while retaining the merge form", (attempt, label) => {
    const intent = { request: { snapshot_id: snapshot.id }, state: attempt };
    const input = decision.gitHost.appendChild(document.createElement("input"));
    decision.update(state("approved", { record: { merge_intents: [intent] } }));
    expect(decisionHost.textContent).toContain(label);
    decision.update(state("approved", { record: { merge_intents: [{ ...intent, request: { snapshot_id: "old" } }] } }));
    expect(decisionHost.textContent).toContain("Approved");
    expect(input.isConnected).toBe(true);
  });

it("keeps the user's deciding rights distinct from an agent assigned to review", () => {
  const task = { assignee: { kind: "agent", agent_id: "a1" }, identities: { a1: { name: "Agent <One>" } } };
  decision.update(state("open", { task }));
  expect(decisionHost.textContent).toContain("@Agent <One>");
  expect(decisionHost.textContent).toContain("You can also");
  expect(decisionHost.querySelector("one")).toBeNull();
  expect(decision.verdictHost.hidden).toBe(false);
});

it("explains historical verdict restrictions and retains the earlier draft", () => {
  decision.update(state("approved", { snapshot: { id: "r1", number: 1 } }));
  expect(decisionHost.textContent).toContain("Revision 1");
  expect(decisionHost.textContent).toContain("latest revision");
  expect(trigger.hidden).toBe(false);
});

it("offers no review submission for legacy or unsupported reviews", () => {
  decision.update(state("open", { review: { mode: "snapshot" } }));
  expect(trigger.hidden).toBe(true);
  expect(decision.verdictHost.hidden).toBe(true);
  decision.update(state("open", { support: {} }));
  expect(decisionHost.textContent).toContain("Read-only");
  expect(trigger.hidden).toBe(true);
});

async function withDrafts() {
  feedback = mountTaskReviewFeedback(feedbackHost, { deviceId: "dev", projectId: "p", taskId: "t", snapshot,
    reviewMode: "pull_request", support, verdictHost: decision.verdictHost, ...decision.feedbackOptions });
  decision.update(state());
  await feedback.ready;
}
it("moves one set of controls between the conversation and dialog and keeps a pending summary on dismissal", async () => {
  await withDrafts();
  const approve = decisionHost.querySelector('[data-review-verdict="approve"]');
  trigger.click();
  const modal = document.querySelector(".task-review-dialog");
  expect(modal.contains(approve)).toBe(true);
  const summary = modal.querySelector("[data-review-summary]");
  summary.value = "Ready when the cache is warm.";
  summary.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(decisionHost.querySelector("[data-review-open-drafts]").hidden).toBe(false));
  modal.querySelector("[data-review-dialog-close]").click();
  await vi.waitFor(() => expect(decisionHost.contains(approve)).toBe(true));
  decisionHost.querySelector("[data-review-open-drafts]").click();
  expect(document.querySelector(".task-review-dialog [data-review-summary]")).toBe(summary);
  expect(document.querySelectorAll('[data-review-verdict="approve"]')).toHaveLength(1);
});

it("opens the dialog for a conversation reply with no diff row and closes if the revision changes", async () => {
  await withDrafts();
  await feedback.comment(null, "comment-id");
  expect(document.querySelector(".task-review-dialog [data-review-inline-composer]")).not.toBeNull();
  decision.update(state("open", { snapshot: { id: "r1", number: 1 } }));
  expect(document.querySelector(".task-review-dialog")).toBeNull();
});
