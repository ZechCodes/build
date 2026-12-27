import { beforeEach, expect, it, vi } from "vitest";
import { ACTION_TOOL_PLANS } from "../src/core/voiceAgent/actionTools.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoicePolicy } from "../src/core/voiceAgent/policy.js";
import { ownRequests, steadyCall } from "./voiceRequest.js";

const bridge = vi.hoisted(() => ({
  taskDetail: vi.fn(), reviewMetadata: vi.fn(), confirmVerdict: vi.fn(), submitVerdict: vi.fn(), writeComment: vi.fn(),
}));

vi.mock("../src/core/voiceAgent/dataReads.js", async (original) => ({
  ...await original(), taskDetail: bridge.taskDetail, reviewMetadata: bridge.reviewMetadata,
}));
vi.mock("../src/core/taskActionDispatch.js", async (original) => ({ ...await original(), dispatchTaskAction: bridge.writeComment }));
vi.mock("../src/core/taskReviewVerdictConfirm.js", async (original) => ({
  ...await original(), confirmReviewVerdict: bridge.confirmVerdict,
}));
vi.mock("../src/core/taskReviewBatch.js", async (original) => ({
  ...await original(),
  readTaskReviewDraft: () => ({ drafts: [], summary: "", submission: null }), submitVoiceReviewBatch: bridge.submitVerdict,
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({ ...await original(), watchVoiceSettings: () => () => {} }));

const row = {
  target: { deviceId: "fixture", projectId: "build", taskId: "12" },
  qualified: "#12 Fix layout · Build · Fixture", requestId: "ask-1", author: "agent", answeredBy: "comment",
  text: "Proceed with the layout?", pendingSet: [["ask-1", "Proceed with the layout?"]],
};
const reviewAt = (number) => ({ value: {
  mode: "pull_request", pull_request: { status: "open", latest_published_snapshot_id: `rev-${number}` },
  snapshots: [{ id: `rev-${number}`, number }],
} });
const reply = { name: "answer_request", arguments: { request: "ask", text: "Proceed" } };
const verdict = { name: "submit_verdict", arguments: { task: "review", revision: 1, verdict: "approve" } };

beforeEach(() => {
  vi.clearAllMocks();
  bridge.taskDetail.mockResolvedValue({ value: { task: { number: 12, status: "in_progress" }, timeline: [] } });
  bridge.reviewMetadata.mockResolvedValue(reviewAt(1));
});

function fixture({ preview = vi.fn(async () => true), permissions } = {}) {
  const account = {};
  const settings = { enabled: true, revision: 1, permissions };
  const directory = { heardRequest: () => ({ row }), resolve: () => ({ row }), confirm: async (lifetime, prepare) => {
    const show = await prepare();
    return typeof show === "function" ? show(lifetime.signal) : show;
  } };
  const report = vi.fn();
  const run = createBuildVoiceDispatch({
    policy: (isCurrent) => createVoicePolicy({ isCurrent, read: () => settings }),
    prepare: (name, args, _, lifetime) => ACTION_TOOL_PLANS[name](args, directory, lifetime, account),
    preview, report, revision: () => 1,
  });
  const life = steadyCall();
  return { preview, report, settings, run: (call) => ownRequests(run)(call, life) };
}

it("returns and reports the changed request when it disappears before approval", async () => {
  const approved = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const { report, run } = fixture({ preview: () => { opened.resolve(); return approved.promise; } });
  const result = run(reply);
  await opened.promise;
  expect(bridge.taskDetail).not.toHaveBeenCalled();
  approved.resolve(true);
  const refusal = { error: "request_changed", hint: expect.stringContaining("no reply was sent") };
  await expect(result).resolves.toEqual(refusal);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: row.qualified }), refusal);
  expect(bridge.writeComment).not.toHaveBeenCalled();
});

it.each(["ask", "always"])("returns and reports a stale verdict after Build approval with %s permission", async (permission) => {
  const approved = Promise.withResolvers();
  const opened = Promise.withResolvers();
  bridge.confirmVerdict.mockImplementation(() => { opened.resolve(); return approved.promise; });
  const { preview, report, run } = fixture({ permissions: { verdict: permission } });
  const result = run(verdict);
  await opened.promise;
  bridge.reviewMetadata.mockResolvedValue(reviewAt(2));
  approved.resolve({ confirmed: true });
  const refusal = { error: "review_changed", hint: expect.stringContaining("no verdict was submitted") };
  await expect(result).resolves.toEqual(refusal);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: row.qualified }), refusal);
  expect(preview).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
});

it("returns a decline for a dismissed action with no notice or write", async () => {
  const { report, run } = fixture({ preview: async () => false });
  await expect(run(reply)).resolves.toEqual({ error: "declined" });
  expect(report).not.toHaveBeenCalled();
  expect(bridge.taskDetail).not.toHaveBeenCalled();
  expect(bridge.writeComment).not.toHaveBeenCalled();
});

it("returns a decline for a dismissed native verdict with no notice or write", async () => {
  bridge.confirmVerdict.mockResolvedValue({ confirmed: false });
  const { report, run } = fixture();
  await expect(run(verdict)).resolves.toEqual({ error: "declined" });
  expect(report).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
  expect(bridge.confirmVerdict).toHaveBeenCalledWith(expect.objectContaining({ summary: "Approved." }));
});

/** A lookup of what `found` holds, which the user has to allow. */
function lookup(found) {
  const opened = Promise.withResolvers();
  const approved = Promise.withResolvers();
  const run = createBuildVoiceDispatch({
    policy: (isCurrent) => createVoicePolicy({ isCurrent, read: () => ({ enabled: true, revision: 1, permissions: { lookup: "ask" } }) }),
    prepare: async () => { const { answer, ...about } = found; return { title: "Read Build context", ...about, execute: async () => answer }; },
    preview: () => { opened.resolve(); return approved.promise; }, report: vi.fn(), revision: () => 1,
  });
  const answer = ownRequests(run)({ name: "get_context", arguments: {} }, steadyCall());
  return { answer, opened: opened.promise, approve: () => approved.resolve(true) };
}

it("looks things up as they are once the user allows it", async () => {
  const found = { target: "All shared devices", answer: { status: "looked_up", asked: 2 } };
  const { answer, opened, approve } = lookup(found);
  await opened;
  found.answer = { status: "looked_up", asked: 1 };
  approve();
  await expect(answer).resolves.toEqual({ status: "looked_up", asked: 1 });
});

it.each([["", { target: "Harbor" }], [" of the same name", { identity: "thread-8" }]])(
  "doesn't look up something else%s than what the user allowed", async (_, changed) => {
    const found = { target: "Relay", identity: "thread-7", answer: { status: "looked_up" } };
    const { answer, opened, approve } = lookup(found);
    await opened;
    Object.assign(found, changed);
    approve();
    await expect(answer).resolves.toEqual({ error: "stale" });
  });

it("distinguishes a settings change during the preview from an explicit decline", async () => {
  const opened = Promise.withResolvers();
  const dismissed = Promise.withResolvers();
  const { report, run, settings } = fixture({ preview: () => { opened.resolve(); return dismissed.promise; } });
  const result = run(reply);
  await opened.promise;
  settings.revision += 1;
  dismissed.resolve(false);
  await expect(result).resolves.toEqual({ error: "stale" });
  expect(report).not.toHaveBeenCalled();
  expect(bridge.writeComment).not.toHaveBeenCalled();
});
