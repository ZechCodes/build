// Send a saved review as ordinary task comments, one at a time.
//
// `tasks.comment` has no operation ID, so a second send makes a second
// comment. The saved submission therefore records each step before it happens:
// `send.known` names comments already on the task that match this review,
// `send.attempt` marks the one comment that may be on the wire, and
// `acknowledged` lists the ones the bridge accepted. An attempt without an
// answer is looked up on the task. It is never simply sent again.
import { readUiRecord, updateUiRecord } from "./localUiStore.js";
import { ANSWER_TIMEOUT_MS } from "./sessionRpc.js";
import { messageOf } from "./text.js";

const UNKNOWN = "The reply was lost, so it isn't known whether your review was sent.";
const UNREACHABLE = "This device could not be reached.";
const NOT_SAVED = "This browser could not save the review's progress.";
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const canonical = (value) => value ? Object.entries(value).filter(([, held]) => held != null).sort(([a], [b]) => a.localeCompare(b)) : [];
const sameFields = (left, right) => same(canonical(left), canonical(right));
const refusedByBridge = (error) => Boolean(error?.bridgeRefusal || error?.cause?.bridgeRefusal);
const neverSent = (error) => error?.uncertain === false && (!error.timedOut || error.deadline === "admission");
/** An internal refusal can follow a stored comment, so it is looked up too. */
const notApplied = (error) => refusedByBridge(error) ? codeOf(error) !== "internal" : neverSent(error);
const codeOf = (error) => error?.error_code || error?.code || null;

/** Transport errors are worded for the console; say what they mean here. */
const reasonFor = (error) => refusedByBridge(error) || error?.uncertain === undefined ? messageOf(error) : UNREACHABLE;

const sendFailure = (message, { code = null, unknown = false, operationId = null } = {}) =>
  Object.assign(new Error(message), { code, unknown, operation_id: operationId, reviewSend: true });

/** The state left once `acknowledgedIds` are on the task: an edit made since
 * the submission was prepared stays a draft. */
export function removeSent(state, submission, acknowledgedIds) {
  const sent = submission.drafts.filter((draft, index) => acknowledgedIds.has(submission.operations[index]?.operationId));
  return { ...state, drafts: state.drafts.filter((draft) => !sent.some((held) => held.id === draft.id && same(held, draft))),
    summary: state.summary === submission.summary ? "" : state.summary, submission: null };
}

const matchesOperation = (comment, { params }) => comment.type === "comment" && comment.author?.kind === "user"
  && comment.body?.trim() === params.body.trim() && (comment.reply_to || null) === (params.reply_to || null)
  && sameFields(comment.anchor, params.anchor) && sameFields(comment.opinion, params.opinion);

async function taskComments({ callRpc }, submission) {
  const answer = await callRpc("tasks.get", { task_id: submission.operations[0].params.task_id });
  if (!Array.isArray(answer?.timeline)) throw new Error("The task's comments could not be read.");
  return answer.timeline;
}

/** Change this submission while it is still the saved one. Resolves to what
 * was saved, or null once the review was sent, edited or cleared elsewhere. */
async function updateSubmission({ address, submissionId }, change) {
  let saved = null;
  const written = await updateUiRecord(address, (held) => {
    saved = null;
    if (held?.submission?.id !== submissionId) return held;
    saved = change(held.submission);
    return { ...held, submission: saved };
  });
  if (!written) throw sendFailure(NOT_SAVED);
  return saved;
}
const updateSend = (context, change) => updateSubmission(context, (submission) =>
  ({ ...submission, send: { ...submission.send, ...change(submission.send || {}) } }));

/** Comments posted before this review can read the same, such as an earlier
 * "Approved." Remember them so none is mistaken for a lost reply. */
async function rememberEarlierComments(context, submission) {
  let timeline;
  try { timeline = await taskComments(context, submission); }
  catch (error) { throw sendFailure(reasonFor(error), { code: refusedByBridge(error) ? codeOf(error) : null }); }
  const known = timeline.filter((entry) => submission.operations.some((operation) => matchesOperation(entry, operation)))
    .map((entry) => entry.id);
  return updateSend(context, () => ({ known }));
}

/** Record a comment the bridge has. If that cannot be saved, the attempt mark
 * stays and the next try finds the comment on the task. */
async function acknowledge(context, operation, commentId) {
  context.accepted = true;
  try {
    return await updateSubmission(context, (submission) => ({ ...submission,
      acknowledged: [...new Set([...submission.acknowledged, operation.operationId])],
      send: { ...submission.send, known: [...submission.send.known, ...(commentId ? [commentId] : [])], attempt: null } }));
  } catch { throw sendFailure(NOT_SAVED, { unknown: true, operationId: operation.operationId }); }
}

/** Take the right to send one comment. A mark left by an earlier attempt is
 * returned as it is, so its outcome is checked first. */
async function claim(context, operation) {
  let earlier = null;
  const submission = await updateSend(context, (send) => {
    earlier = send.attempt?.operationId === operation.operationId ? send.attempt : null;
    return earlier ? {} : { attempt: { operationId: operation.operationId, startedAt: context.now() } };
  });
  return { submission, earlier };
}

async function findSent(context, submission, operation) {
  const timeline = await taskComments(context, submission);
  return timeline.find((entry) => matchesOperation(entry, operation) && !submission.send.known.includes(entry.id)) || null;
}

async function refuse(context, operation, error) {
  await updateSend(context, () => ({ attempt: null }));
  const code = refusedByBridge(error) ? codeOf(error) : null;
  throw sendFailure(reasonFor(error), { code, operationId: operation.operationId });
}

async function afterFailure(context, submission, operation, error) {
  if (notApplied(error)) return refuse(context, operation, error);
  const found = await lookUp(context, submission, operation);
  if (found) return acknowledge(context, operation, found.id);
  if (refusedByBridge(error)) return refuse(context, operation, error);
  throw sendFailure(UNKNOWN, { unknown: true, operationId: operation.operationId });
}

async function lookUp(context, submission, operation) {
  try { return await findSent(context, submission, operation); }
  catch { throw sendFailure(UNKNOWN, { unknown: true, operationId: operation.operationId }); }
}

async function post(context, submission, operation) {
  let result;
  try { result = await context.callRpc("tasks.comment", operation.params); }
  catch (error) { return afterFailure(context, submission, operation, error); }
  return acknowledge(context, operation, result?.comment?.id);
}

/** Settle an attempt whose answer never came. It is sent again only once the
 * task shows no such comment after the longest the app waits for an answer. */
async function settleEarlier(context, submission, operation, earlier) {
  const found = await lookUp(context, submission, operation);
  if (found) return acknowledge(context, operation, found.id);
  if (context.now() - earlier.startedAt < ANSWER_TIMEOUT_MS) {
    throw sendFailure(UNKNOWN, { unknown: true, operationId: operation.operationId });
  }
  const renewed = await updateSend(context, () => ({ attempt: { ...earlier, startedAt: context.now() } }));
  return renewed && post(context, renewed, operation);
}

async function sendOperation(context, operation) {
  const { submission, earlier } = await claim(context, operation);
  if (!submission) return null;
  return earlier ? settleEarlier(context, submission, operation, earlier) : post(context, submission, operation);
}

async function sendRemaining(context) {
  let submission = await updateSend(context, () => ({ error: null }));
  if (submission && !submission.send.known) submission = await rememberEarlierComments(context, submission);
  for (const operation of submission?.operations || []) {
    if (submission.acknowledged.includes(operation.operationId)) continue;
    submission = await sendOperation(context, operation);
    if (!submission) return [];
  }
  return submission ? finish(context, submission) : [];
}

async function finish({ address, submissionId }, submission) {
  await updateUiRecord(address, (held) => held?.submission?.id === submissionId
    ? removeSent(held, submission, new Set(submission.acknowledged)) : held);
  return submission.acknowledged;
}

async function saveFailure(context, error) {
  const { message, code, unknown, operation_id: operationId } = error;
  await updateSend(context, () => ({ error: { message, code, unknown, operationId } })).catch(() => {});
}

async function sendInOrder(context) {
  try {
    return await sendRemaining(context);
  } catch (error) {
    const failure = error.reviewSend ? error : sendFailure(messageOf(error));
    failure.partSent = Boolean(context.accepted);
    await saveFailure(context, failure);
    throw failure;
  }
}

/** Send every comment of a saved submission the bridge has not accepted yet.
 * Resolves to the accepted ones, or to none when the review left the saved
 * record first: another tab finished it or took it back to edit.
 * One tab sends at a time. The saved record carries on after a reload. */
export function sendSavedReview({ address, submissionId, callRpc, now = Date.now }) {
  const work = () => sendInOrder({ address, submissionId, callRpc, now });
  return globalThis.navigator?.locks
    ? navigator.locks.request(`task-review-send:${JSON.stringify(address)}`, work) : work();
}

/** Return the comments that were not sent to the pending drafts. */
export async function editUnsentReview(address, submissionId) {
  let unknown = false;
  await updateUiRecord(address, (held) => {
    const submission = held?.submission;
    if (submission?.id !== submissionId) return held;
    unknown = Boolean(submission.send?.attempt);
    return unknown ? held : { ...removeSent(held, submission, new Set(submission.acknowledged)), summary: held.summary };
  });
  if (unknown) throw new Error("The result is still being checked. These comments remain pending.");
}

export async function savedSubmission(address) {
  return (await readUiRecord(address))?.value?.submission || null;
}
