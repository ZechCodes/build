// A revision owns its local drafts and the submission made from them.
// taskReviewDelivery.js takes a saved submission to the bridge.
import { uiAddress } from "./localUiState.js";
import { readUiRecord, subscribeUiRecords, updateUiRecord } from "./localUiStore.js";
import { deliverReview, outboxDeclined, outboxRecoverable, resumesUnasked, reviewRows, reviewStanding, successful } from "./taskReviewDelivery.js";
import { editUnsentReview, removeSent } from "./taskReviewSend.js";

const empty = () => ({ drafts: [], summary: "", submission: null });
const nonempty = (draft) => Boolean(draft.body?.trim());
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const batchAddress = ({ deviceId, projectId, taskId, snapshot }) =>
  uiAddress({ deviceId, entityId: projectId, kind: "draft", view: "task-review-batch", sub: JSON.stringify([taskId, snapshot.id]) });

export async function readTaskReviewDraft(scope) {
  const held = await readUiRecord(batchAddress(scope), { strict: true });
  return held?.value ? { ...empty(), ...held.value } : empty();
}

/** Send the confirmed draft. The caller owns the verdict confirmation and
 * permission check before admitting the batch. The review stays saved with the
 * revision until the bridge has it, so its page can carry on. `onSubmitting`
 * hears of the moment after which the review goes ahead, whatever becomes of the
 * call that asked for it. */
export async function submitVoiceReviewBatch(scope, expected, { summary, verdict, writeOperations, callRpc, onSubmitting = () => {}, isCurrent = () => true }) {
  if (!writeOperations?.enqueueBatch && !callRpc) return { error: "review_submission_unavailable" };
  const address = batchAddress(scope);
  let submission;
  let refusal = "review_draft_changed";
  const written = await updateUiRecord(address, (held) => {
    const draft = { ...empty(), ...held };
    if (draft.submission) {
      refusal = "review_submission_pending";
      return held;
    }
    if (!same(draft, expected)) return held;
    submission = prepareReviewSubmission(scope, draft, summary, verdict, () => crypto.randomUUID(), []);
    onSubmitting();
    return { ...draft, submission };
  }, isCurrent);
  if (!written || !submission) return { error: refusal };
  return deliverVoiceReview(scope, { address, submission, writeOperations, callRpc });
}

async function deliverVoiceReview({ snapshot }, delivery) {
  try {
    const { queued, ids } = await deliverReview(delivery);
    // Another tab took the review over, so its outcome isn't known here.
    if (!ids.length) return { status: "unknown" };
    return { status: queued ? "verdict_queued" : "verdict_sent", revision: snapshot.number };
  } catch (error) {
    if (!error.reviewSend || error.unknown) return { status: "unknown" };
    return { error: error.partSent ? "review_part_sent" : "review_not_sent" };
  }
}

const paramsFor = (taskId, draft) => ({ task_id: taskId, body: draft.body.trim(),
  ...(draft.anchor ? { anchor: draft.anchor } : {}), ...(draft.replyTo ? { reply_to: draft.replyTo } : {}) });

export function reviewBatchAnchorLink(taskNumber, snapshotNumber, anchor) {
  const mode = anchor.commit ? `commit/${anchor.commit}` : "all";
  const side = anchor.side === "old" ? "old-" : "";
  return `[[#${taskNumber}:r${snapshotNumber}:${mode}:${anchor.directory_id}:${anchor.path}#${side}L${anchor.line}]]`;
}

export function reviewBatchVerdictBody(summary, drafts, taskNumber, snapshotNumber, priorAnchors = []) {
  const anchors = uniqueBatchAnchors([...priorAnchors, ...drafts.flatMap((draft) => draft.anchor ? [draft.anchor] : [])]);
  const links = anchors.map((anchor) => `- ${reviewBatchAnchorLink(taskNumber, snapshotNumber, anchor)}`);
  return [summary.trim(), links.join("\n")].filter(Boolean).join("\n\n");
}

function uniqueBatchAnchors(anchors) {
  const identity = (anchor) => JSON.stringify([anchor.snapshot_id, anchor.directory_id, anchor.path, anchor.side, anchor.line, anchor.commit || ""]);
  return [...new Map(anchors.map((anchor) => [identity(anchor), anchor])).values()];
}

const opinionBody = ({ taskNumber, snapshot }, drafts, summary, verdict, priorAnchors) =>
  reviewBatchVerdictBody(summary, drafts, taskNumber, snapshot.number, priorAnchors)
    || (verdict === "approve" ? "Approved." : "Changes requested.");

/** A rejection reason is editable until confirmed. Show the links that will
 * follow it separately, so editing cannot discard or duplicate them. */
export function voiceReviewPreview(scope, draft, { verdict, summary = draft.summary ?? "" }) {
  const drafts = draft.drafts.filter(nonempty);
  const pending = drafts.map(({ body }) => body.trim());
  const content = verdict === "reject"
    ? { summary, links: reviewBatchVerdictBody("", drafts, scope.taskNumber, scope.snapshot.number) }
    : { summary: opinionBody(scope, drafts, summary, verdict) };
  return { ...content, pending, count: pending.length };
}

function submissionOperations(options, drafts, summary, verdict, uuid, priorAnchors) {
  const { taskId, snapshot } = options;
  const params = drafts.map((draft) => paramsFor(taskId, draft));
  if (verdict) params.push({ task_id: taskId,
    body: opinionBody(options, drafts, summary, verdict, priorAnchors),
    opinion: { snapshot_id: snapshot.id, verdict } });
  else if (summary.trim()) params.push({ task_id: taskId, body: summary.trim() });
  let previous = null;
  return params.map((params, index) => {
    const operationId = uuid();
    const operation = { operationId, method: "tasks.comment", params, after: previous ? [previous] : [],
      owner: { kind: "review-batch", taskId, projectId: options.projectId, snapshotId: snapshot.id },
      draft: drafts[index] || { body: params.body } };
    previous = operationId;
    return operation;
  });
}

function prepareReviewSubmission(options, state, summary, verdict, uuid, priorAnchors) {
  const drafts = state.drafts.filter(nonempty);
  const operations = submissionOperations(options, drafts, summary, verdict, uuid, priorAnchors);
  return operations.length ? { id: uuid(), drafts, priorAnchors, summary, verdict, operations, acknowledged: [] } : null;
}

function legacyBatchValue(legacy, uuid) {
  if (typeof legacy?.body !== "string" || !legacy.body.trim()) return null;
  if (!legacy.anchor && !legacy.replyTo) return { ...empty(), summary: legacy.body };
  return { ...empty(), drafts: [{ id: uuid(), body: legacy.body, anchor: legacy.anchor || null,
    replyTo: legacy.replyTo || null, view: "changes" }] };
}

/** All changes commit transactionally, then paint from the durable UI record.
 * The submission stays visible until the bridge has accepted every comment.
 * Existing operation IDs survive remounts. */
export function createTaskReviewBatch(options) {
  const { deviceId, projectId, taskId, snapshot, writeOperations, callRpc, onChange = () => {}, onSent = () => {} } = options;
  const uuid = options.randomUUID || (() => crypto.randomUUID());
  const address = batchAddress({ deviceId, projectId, taskId, snapshot });
  let value = empty();
  let disposed = false;
  let edits = Promise.resolve();
  let readSerial = 0;
  let submitting = null;
  let resuming = false;

  function read() {
    const submission = value.submission;
    if (!submission) return { ...value, error: "" };
    const { status, ...standing } = reviewStanding(writeOperations, submission);
    return { ...value, ...standing, submission: { ...submission, status } };
  }
  async function hydrate() {
    const serial = ++readSerial;
    const held = await readUiRecord(address);
    if (disposed || serial !== readSerial) return;
    value = { ...empty(), ...held?.value };
    onChange(read());
  }
  async function adoptLegacyDraft() {
    const oldAddress = uiAddress({ deviceId, entityId: projectId, kind: "draft", view: "task-review-feedback", sub: `${taskId}:${snapshot.id}` });
    const [current, legacy] = await Promise.all([readUiRecord(address), readUiRecord(oldAddress)]);
    if (current) return;
    const migrated = legacyBatchValue(legacy?.value, uuid);
    if (migrated) await updateUiRecord(address, (held) => held === undefined ? migrated : held);
  }
  const ready = adoptLegacyDraft().then(hydrate).then(async () => {
    await writeOperations?.ready;
    const submission = value.submission;
    if (disposed || !submission || !resumesUnasked(writeOperations, submission)) return;
    // Ordinary comments wait for the device; the saved drafts must not.
    if (submission.route === "ordinary" || outboxDeclined(writeOperations, submission)) { void resume(); return; }
    try { await deliver(submission); }
    catch { /* The retained error makes this submission retryable. */ }
  });
  function change(update) {
    const task = edits.then(async () => {
      await ready;
      await updateUiRecord(address, (held) => update({ ...empty(), ...held }));
      await hydrate();
    });
    edits = task.catch(() => {});
    return task;
  }
  const unwatch = subscribeUiRecords(address, () => { void hydrate(); });

  async function reconcile() {
    if (disposed || !value.submission || !writeOperations) return;
    const submission = value.submission;
    if (submission.route === "ordinary") return;
    if (outboxDeclined(writeOperations, submission) && submission.waitsForDevice) void resume();
    const acknowledged = reviewRows(writeOperations, submission).filter(successful);
    if (acknowledged.length !== submission.operations.length) { onChange(read()); return; }
    const ids = new Set(acknowledged.map((row) => row.operationId));
    await change((state) => state.submission?.id === submission.id ? removeSent(state, submission, ids) : state);
  }
  /** Carry on with a review the person already asked to send. */
  async function resume() {
    if (resuming) return;
    resuming = true;
    try {
      await ready;
      await submitting?.catch(() => {});
      if (disposed || !value.submission || !resumesUnasked(writeOperations, value.submission)) return;
      await startSubmission(() => deliver(value.submission));
      onSent();
    } catch { /* The retained error makes this submission retryable. */ }
    finally { resuming = false; }
  }
  const stopOperations = writeOperations?.subscribe(() => { void reconcile(); }) || (() => {});

  async function prepare(verdict) {
    await ready;
    await edits;
    if (verdict === "reject" && !value.summary.trim()) throw new Error("A reason is required to reject this review.");
    await change((state) => {
      if (state.submission) return state;
      if (verdict === "reject" && !state.summary.trim()) return state;
      const priorAnchors = verdict ? (options.priorAnchors?.() || []).filter((anchor) => anchor.snapshot_id === snapshot.id) : [];
      const submission = prepareReviewSubmission(options, state, state.summary, verdict, uuid, priorAnchors);
      return submission ? { ...state, submission } : state;
    });
    return value.submission;
  }
  async function deliver(submission) {
    let ids;
    try { ({ ids } = await deliverReview({ address, submission, writeOperations, callRpc, now: options.now })); }
    finally { await hydrate(); }
    return ids;
  }
  async function deliverPrepared(submission) {
    if (!submission) return [];
    const ids = await deliver(submission);
    await reconcile();
    return ids;
  }
  async function retry() {
    await ready;
    await edits;
    return deliverPrepared(value.submission);
  }
  function startSubmission(action) {
    if (submitting) return submitting;
    submitting = action().finally(() => { submitting = null; });
    return submitting;
  }
  async function recover() {
    await edits;
    const submission = value.submission;
    if (!submission) return;
    if (submission.route === "ordinary") {
      await editUnsentReview(address, submission.id);
      await hydrate();
      return;
    }
    const held = reviewRows(writeOperations, submission);
    if (!outboxRecoverable(held)) throw new Error("The result is still being checked. These comments remain pending.");
    const unsent = held.filter((row) => row && !row.acknowledged && !row.transportAttempted && row.state === "queued");
    await writeOperations.cancelUnsentBatch(unsent.map((row) => row.operationId));
    const sentIds = new Set(held.filter(successful).map((row) => row.operationId));
    await change((state) => {
      if (state.submission?.id !== submission.id) return state;
      const restored = removeSent(state, submission, sentIds);
      return { ...restored, summary: state.summary };
    });
  }

  void ready.then(reconcile).catch(() => {});
  return {
    ready, read,
    async add(draft) {
      const id = uuid();
      await change((state) => ({ ...state, drafts: [...state.drafts, { id, body: "", ...draft }] }));
      return id;
    },
    edit: (id, changes) => change((state) => ({ ...state, drafts: state.drafts.map((draft) => draft.id === id ? { ...draft, ...changes, id } : draft) })),
    remove: (id) => change((state) => ({ ...state, drafts: state.drafts.filter((draft) => draft.id !== id) })),
    summary: (summary) => change((state) => ({ ...state, summary })),
    flush: () => edits,
    submit(verdict = "") {
      if (!["", "approve", "request_changes", "reject"].includes(verdict)) return Promise.reject(new Error("Invalid review verdict"));
      return startSubmission(async () => deliverPrepared(await prepare(verdict)));
    },
    retry: () => startSubmission(retry),
    recover,
    dispose() { disposed = true; unwatch(); stopOperations(); },
  };
}
