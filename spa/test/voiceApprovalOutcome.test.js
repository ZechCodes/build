import { beforeEach, expect, it, vi } from "vitest";
import { normalizeError } from "../src/core/bridgeApi/index.js";
import { ACTION_TOOL_PLANS } from "../src/core/voiceAgent/actionTools.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createVoicePolicy } from "../src/core/voiceAgent/policy.js";
import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";
import { ownRequests, steadyCall } from "./voiceRequest.js";

const bridge = vi.hoisted(() => ({
  taskDetail: vi.fn(), reviewMetadata: vi.fn(), confirmVerdict: vi.fn(), submitVerdict: vi.fn(), writeComment: vi.fn(),
  accountActive: vi.fn(), greeting: vi.fn(), rpc: vi.fn(), watchSettings: vi.fn(), readDraft: vi.fn(),
}));

vi.mock("../src/core/deviceContexts.js", async (original) => ({ ...await original(),
  knownDeviceContext: () => ({ accountActive: bridge.accountActive, rpc: bridge.rpc }), captureDeviceGreeting: bridge.greeting,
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
  readTaskReviewDraft: bridge.readDraft, submitVoiceReviewBatch: bridge.submitVerdict,
}));
vi.mock("../src/core/voiceAgent/settings.js", async (original) => ({ ...await original(), watchVoiceSettings: bridge.watchSettings }));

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
  vi.resetAllMocks();
  bridge.taskDetail.mockResolvedValue({ value: { task: { number: 12, status: "in_progress" }, timeline: [] } });
  bridge.reviewMetadata.mockResolvedValue(reviewAt(1));
  bridge.confirmVerdict.mockResolvedValue({ confirmed: false });
  bridge.accountActive.mockReturnValue(true);
  bridge.greeting.mockReturnValue({ capabilities: { reviews: { comments: true } }, current: () => true });
  bridge.rpc.mockResolvedValue({ comment: { id: "verdict" } });
  bridge.watchSettings.mockReturnValue(() => {});
  bridge.readDraft.mockResolvedValue({ drafts: [], summary: "", submission: null });
});

function fixture({ preview = vi.fn(async () => true), permissions, revision = () => 1 } = {}) {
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
    preview, report, revision,
  });
  const requests = createRequestLimits({ onStop: () => {} });
  return { preview, report, settings, speak: requests.begin,
    run: (call) => requests.run(call, (request) => run({ ...call, request }, steadyCall())) };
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
  const result = run({ ...verdict, unheard: permission === "always" });
  await opened.promise;
  bridge.reviewMetadata.mockResolvedValue(reviewAt(2));
  approved.resolve({ confirmed: true });
  const refusal = { error: "review_changed", hint: expect.stringContaining("no verdict was submitted") };
  await expect(result).resolves.toEqual(refusal);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: row.qualified }), refusal);
  expect(preview).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
});

function always(options) {
  return fixture({ ...options, permissions: { verdict: "always" } });
}

function sayVerdict(fields) {
  return { ...verdict, arguments: { ...verdict.arguments, ...fields } };
}

it("sends a prompted Always verdict straight to its exact revision with only the spoken summary", async () => {
  const { preview, run } = always();
  await expect(run(sayVerdict({ summary: "The layout is ready." }))).resolves.toEqual({ status: "verdict_sent", revision: 1 });
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).toHaveBeenCalledExactlyOnceWith("tasks.comment", {
    task_id: "12", body: "The layout is ready.", opinion: { snapshot_id: "rev-1", verdict: "approve" },
  }, expect.any(Object));
});

it.each([
  ["reworded after a successful send", null, { summary: "Looks good." }, "verdict_sent", "already_done"],
  ["reworded after a lost reply", { uncertain: true }, { summary: "Approved as asked." }, "unknown", "unknown"],
])("sends only one verdict in a spoken request when the repeat is %s", async (_, loss, repeat, firstStatus, repeatStatus) => {
  if (loss) bridge.rpc.mockRejectedValueOnce(Object.assign(new Error("Connection dropped"), loss));
  const { run } = always();
  await expect(run(sayVerdict({ summary: "Good." }))).resolves.toMatchObject({ status: firstStatus });
  await expect(run(sayVerdict(repeat))).resolves.toMatchObject({ status: repeatStatus, repeated: true });
  expect(bridge.rpc).toHaveBeenCalledOnce();
});

it.each([
  ["was sent", null, "verdict_sent", "review_other_verdict_sent"],
  ["has an unknown outcome", { uncertain: true }, "unknown", "review_other_verdict_unknown"],
])("says a different verdict was not sent when the first one %s", async (_, loss, firstStatus, error) => {
  if (loss) bridge.rpc.mockRejectedValueOnce(Object.assign(new Error("Connection dropped"), loss));
  const { run } = always();
  await expect(run(verdict)).resolves.toMatchObject({ status: firstStatus });
  const second = await run(sayVerdict({ verdict: "reject", summary: "Too slow." }));
  expect(second).toEqual({ error, hint: expect.stringMatching(/"Approve".*"Reject" was not sent/u) });
  expect(bridge.rpc).toHaveBeenCalledOnce();
});

it("allows a refused verdict to be corrected within the spoken request", async () => {
  const { run } = always();
  await expect(run(sayVerdict({ verdict: "reject" }))).resolves.toMatchObject({ error: "review_reason_required" });
  await expect(run(sayVerdict({ verdict: "reject", summary: "Keep the existing layout." })))
    .resolves.toMatchObject({ status: "verdict_sent" });
  expect(bridge.rpc).toHaveBeenCalledExactlyOnceWith("tasks.comment", expect.objectContaining({
    opinion: { snapshot_id: "rev-1", verdict: "reject" },
  }), expect.any(Object));
});

it("allows a different verdict after the user speaks again", async () => {
  const { run, speak } = always();
  await expect(run(verdict)).resolves.toMatchObject({ status: "verdict_sent" });
  speak();
  await expect(run(sayVerdict({ verdict: "request_changes" }))).resolves.toMatchObject({ status: "verdict_sent" });
  expect(bridge.rpc.mock.calls.map(([, params]) => params.opinion.verdict)).toEqual(["approve", "request_changes"]);
});

it.each([
  [{ unprompted: true }, "user_must_ask"],
  [{ incomplete: true }, "part_not_heard"],
])("refuses an Always verdict when the request is unsafe (%j)", async (flags, error) => {
  await expect(always().run({ ...verdict, ...flags })).resolves.toMatchObject({ error });
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("refuses Never before it shows anything or reads the review", async () => {
  await expect(fixture({ permissions: { verdict: "never" } }).run(verdict)).resolves.toEqual({ error: "denied" });
  expect(bridge.reviewMetadata).not.toHaveBeenCalled();
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("asks voice for a reason when a direct rejection has no written summary", async () => {
  await expect(always().run(sayVerdict({ verdict: "reject", summary: "   " }))).resolves.toEqual({
    error: "review_reason_required", hint: expect.stringMatching(/ask.*reason/i),
  });
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("sends a direct rejection with its spoken reason", async () => {
  await expect(always().run(sayVerdict({ verdict: "reject", summary: "Keep the existing layout." })))
    .resolves.toEqual({ status: "verdict_sent", revision: 1 });
  expect(bridge.rpc).toHaveBeenCalledExactlyOnceWith("tasks.comment", {
    task_id: "12", body: "Keep the existing layout.", opinion: { snapshot_id: "rev-1", verdict: "reject" },
  }, expect.any(Object));
});

it("refuses an Always verdict if an earlier submission is saved during the last live read", async () => {
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockImplementationOnce(async () => {
    bridge.readDraft.mockResolvedValue({ drafts: [], summary: "", submission: { id: "earlier", verdict: "approve" } });
    return reviewAt(1);
  });
  await expect(always().run(sayVerdict({ verdict: "reject", summary: "Keep the existing layout." }))).resolves.toEqual({
    error: "review_submission_pending", hint: expect.stringMatching(/earlier review submission.*no verdict was sent/u),
  });
  expect(bridge.readDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...row.target, snapshot: { id: "rev-1", number: 1 } }));
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("explains why an earlier submission blocks the verdict dialog", async () => {
  bridge.readDraft.mockResolvedValue({ drafts: [], summary: "", submission: { id: "earlier", verdict: "approve" } });
  await expect(fixture({ permissions: { verdict: "ask" } }).run(verdict)).resolves.toEqual({
    error: "review_submission_pending", hint: expect.stringMatching(/earlier review submission.*no verdict was sent/u),
  });
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("explains why an earlier submission blocks sending even after the user approves the dialog", async () => {
  bridge.confirmVerdict.mockResolvedValue({ confirmed: true });
  bridge.submitVerdict.mockResolvedValue({ error: "review_submission_pending" });
  await expect(fixture({ permissions: { verdict: "ask" } }).run(verdict)).resolves.toEqual({
    error: "review_submission_pending", hint: expect.stringMatching(/earlier review submission.*no verdict was sent/u),
  });
  expect(bridge.submitVerdict).toHaveBeenCalledOnce();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it.each([
  ["a new revision was published", reviewAt(2)],
  ["a different snapshot has the same revision number", { value: {
    ...reviewAt(1).value, pull_request: { status: "open", latest_published_snapshot_id: "replacement" },
    snapshots: [{ id: "replacement", number: 1 }],
  } }],
  ["the review closed", { value: { ...reviewAt(1).value, pull_request: { status: "closed", latest_published_snapshot_id: "rev-1" } } }],
])("refuses to send if the final read finds %s", async (_, latest) => {
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockResolvedValueOnce(latest);
  await expect(always().run(verdict)).resolves.toEqual({ error: "review_changed", hint: expect.stringContaining("no verdict was submitted") });
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("refuses to send if the user loses authority on the device during the last read", async () => {
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockImplementationOnce(async () => {
    bridge.accountActive.mockReturnValue(false);
    return reviewAt(1);
  });
  await expect(always().run(verdict)).resolves.toEqual({ error: "review_reviewer_unavailable", hint: expect.any(String) });
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it.each(["ask", "never"])("refuses to send if Always is changed to %s during the last read", async (permission) => {
  const { run, settings } = always();
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockImplementationOnce(async () => {
    settings.permissions.verdict = permission;
    settings.revision += 1;
    return reviewAt(1);
  });
  await expect(run(verdict)).resolves.toEqual({ error: "review_permission_changed", hint: expect.stringContaining("Always") });
  expect(bridge.confirmVerdict).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

const staleVerdict = { error: "stale", hint: "Something changed while Build was checking, so no verdict was sent." };

it.each(["an unrelated setting changes", "the user opens another page"])("reports a stale verdict if %s during the last read", async (change) => {
  let contextRevision = 1;
  const { run, settings } = always({ revision: () => contextRevision });
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockImplementationOnce(async () => {
    if (change === "the user opens another page") contextRevision += 1;
    else settings.revision += 1;
    return reviewAt(1);
  });
  await expect(run(verdict)).resolves.toEqual(staleVerdict);
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("says a direct verdict was not sent when the device disconnects before send", async () => {
  bridge.reviewMetadata.mockResolvedValueOnce(reviewAt(1)).mockImplementationOnce(async () => {
    bridge.greeting.mockReturnValue(null);
    return reviewAt(1);
  });
  await expect(always().run(verdict)).resolves.toEqual({ error: "review_device_disconnected", hint: expect.stringContaining("no verdict was sent") });
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it("says a direct verdict was not sent if there is no connection at the start", async () => {
  bridge.greeting.mockReturnValue(null);
  await expect(always().run(verdict)).resolves.toEqual({ error: "review_device_disconnected", hint: expect.stringContaining("no verdict was sent") });
  expect(bridge.reviewMetadata).not.toHaveBeenCalled();
  expect(bridge.rpc).not.toHaveBeenCalled();
});

it.each([
  [{ policyPending: true }, { error: "review_permission_changed" }],
  [{ revision: 2 }, staleVerdict],
])("checks settings at transport handoff after the last live read (%j)", async (edit, outcome) => {
  const { run, settings } = always();
  let updateSettings;
  bridge.watchSettings.mockImplementation((_, listen) => { updateSettings = listen; return () => {}; });
  const send = vi.fn();
  bridge.rpc.mockImplementation(async (_, params, { assertCurrent }) => {
    updateSettings({ ...settings, ...edit });
    assertCurrent();
    send(params);
  });
  await expect(run(verdict)).resolves.toMatchObject(outcome);
  expect(send).not.toHaveBeenCalled();
});

it("reports an unknown outcome when a guard refuses after transport takes the verdict", async () => {
  bridge.rpc.mockImplementation(async (_, _params, { assertCurrent }) => {
    assertCurrent();
    bridge.accountActive.mockReturnValue(false);
    assertCurrent();
  });
  await expect(always().run(verdict)).resolves.toMatchObject({ status: "unknown" });
  expect(bridge.rpc).toHaveBeenCalledOnce();
});

it("reports an unknown outcome for a lost verdict reply and never retries it automatically", async () => {
  bridge.rpc.mockRejectedValue(normalizeError(Object.assign(new Error("Connection dropped"), { uncertain: true })));
  await expect(always().run(verdict)).resolves.toMatchObject({ status: "unknown", hint: expect.stringMatching(/check.*before/i) });
  expect(bridge.rpc).toHaveBeenCalledTimes(1);
  expect(bridge.submitVerdict).not.toHaveBeenCalled();
});

it("treats a bridge internal error as unknown because the verdict may already be stored", async () => {
  bridge.rpc.mockRejectedValue(normalizeError(Object.assign(new Error("Storage failed after replying to the task"), {
    error_code: "internal", bridgeRefusal: true, uncertain: false,
  })));
  await expect(always().run(verdict)).resolves.toMatchObject({ status: "unknown" });
  expect(bridge.rpc).toHaveBeenCalledTimes(1);
});

it("keeps the outcome unknown when transport fails after handoff without saying whether it sent", async () => {
  bridge.rpc.mockImplementation(async (_, _params, { assertCurrent }) => {
    assertCurrent();
    throw normalizeError(new Error("Transport closed"));
  });
  await expect(always().run(verdict)).resolves.toMatchObject({ status: "unknown" });
  expect(bridge.rpc).toHaveBeenCalledTimes(1);
});

it("reports a known failure before transport takes the verdict", async () => {
  bridge.rpc.mockRejectedValue(normalizeError(Object.assign(new Error("Not connected"), { uncertain: false })));
  await expect(always().run(verdict)).resolves.toMatchObject({ error: "review_direct_not_sent" });
  expect(bridge.rpc).toHaveBeenCalledTimes(1);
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
