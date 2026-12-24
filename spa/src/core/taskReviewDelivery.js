// Choose how a saved review reaches its bridge, and say where it stands.
//
// A bridge that lists `tasks.comment` in `ack_confirm_methods` takes the review
// through the durable outbox. Every other bridge gets ordinary comments. A
// review stays with the outbox once the outbox may have sent any of it.
import { updateUiRecord } from "./localUiStore.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";
import { savedSubmission, sendSavedReview } from "./taskReviewSend.js";

const METHOD = "tasks.comment";
const NEVER_SENT = new Set(["write_unsupported", "batch_cancelled"]);
const NOT_YET_SENT = "Your review hasn't been sent.";
// Saved by app versions that offered the review only to the outbox.
const OLD_REFUSAL = "This bridge does not support durable acceptance for this action";
const REFUSED = "A pending comment could not be sent. Edit the pending comments and try again.";
const failureDetails = (row) => row.error || row.confirmation?.error;
export const successful = (row) => row?.acknowledged && !row.unresolved && row.state === "succeeded";
const failed = (row) => row?.state === "failed" || row?.unresolved || row?.state === "result_expired";
const touched = (row) => row.transportAttempted || row.acknowledged || row.unresolved;
const declined = (row) => row.state === "failed" && !touched(row) && NEVER_SENT.has(row.error?.code);

export function reviewRows(writeOperations, submission) {
  const rows = writeOperations?.readOperations() || [];
  return submission.operations.map((operation) => rows.find((row) => row.operationId === operation.operationId));
}
const heldRows = (writeOperations, submission) => reviewRows(writeOperations, submission).filter(Boolean);

function usesOutbox(writeOperations, submission) {
  if (!writeOperations?.enqueueBatch || submission.route === "ordinary") return false;
  const rows = heldRows(writeOperations, submission);
  if (rows.some(touched)) return true;
  return !rows.some(declined) && writeOperations.canEnqueue(METHOD);
}

export const outboxDeclined = (writeOperations, submission) => submission.route !== "ordinary"
  && !heldRows(writeOperations, submission).some(touched) && heldRows(writeOperations, submission).some(declined);

/** Whether a review found in the saved record goes on by itself. One that an
 * earlier app could not send waits for the person to press Retry. */
export function resumesUnasked(writeOperations, submission) {
  if (submission.route === "ordinary") return !submission.send?.error;
  if (!writeOperations?.enqueueBatch) return false;
  if (outboxDeclined(writeOperations, submission)) return submission.waitsForDevice === true;
  return !submission.enqueueError || writeOperations.supports(METHOD);
}

const updateSubmission = (address, submission, fields) => updateUiRecord(address, (held) => held?.submission?.id === submission.id
  ? { ...held, submission: { ...held.submission, ...fields } } : held);

async function enqueue({ address, submission, writeOperations }) {
  // Until the device connects nobody knows which way its bridge takes comments.
  if (!writeOperations.supports(METHOD)) await updateSubmission(address, submission, { waitsForDevice: true });
  try {
    await writeOperations.enqueueBatch(submission.operations);
    await updateSubmission(address, submission, { enqueueError: null });
  } catch (error) {
    await updateSubmission(address, submission, { enqueueError: String(error?.message || error) });
    throw error;
  }
  return { queued: true, ids: submission.operations.map((operation) => operation.operationId) };
}

/** Rows leave the outbox before the ordinary route is saved, so only one of
 * the two can ever send this review. */
async function useOrdinaryRoute({ address, submission, writeOperations }) {
  if (submission.route === "ordinary") return;
  const rows = writeOperations?.enqueueBatch ? heldRows(writeOperations, submission) : [];
  if (rows.length) await writeOperations.cancelUnsentBatch(rows.map((row) => row.operationId));
  await updateSubmission(address, submission, { route: "ordinary", enqueueError: null, waitsForDevice: false });
}

/** Resolves once every comment is queued in the outbox or accepted by the
 * bridge. The saved record holds any failure. */
export async function deliverReview({ address, submission: { id }, writeOperations, callRpc, now }) {
  await writeOperations?.ready;
  const submission = await savedSubmission(address);
  // Another tab sent this review, or returned it to the drafts.
  if (submission?.id !== id) return { queued: false, ids: [] };
  if (usesOutbox(writeOperations, submission)) return enqueue({ address, submission, writeOperations });
  await useOrdinaryRoute({ address, submission, writeOperations });
  return { queued: false, ids: await sendSavedReview({ address, submissionId: id, callRpc, now }) };
}

const settled = (row) => successful(row) || (row.state === "failed" && row.effect === "unapplied") || provenExpiredFailure(row);

export function outboxRecoverable(rows) {
  const bad = rows.find(failed);
  if (!bad || bad.unresolved || bad.effect !== "unapplied") return false;
  return !rows.some((row) => row?.unresolved || (row?.transportAttempted && !settled(row)));
}

function ordinaryStanding({ send }) {
  const error = send?.error;
  if (!error) return { status: "sending", error: "" };
  return { status: "failed", error: error.message, unknown: error.unknown, canRetry: true, canEdit: !error.unknown,
    ...(error.code ? { failure: { operationId: error.operationId, code: error.code } } : {}) };
}

const savedError = ({ enqueueError }) => enqueueError === OLD_REFUSAL ? NOT_YET_SENT : enqueueError;

function outboxStanding(writeOperations, submission) {
  if (outboxDeclined(writeOperations, submission)) {
    return submission.waitsForDevice ? { status: "sending", error: "" }
      : { status: "failed", error: NOT_YET_SENT, canRetry: true, canEdit: true };
  }
  const bad = heldRows(writeOperations, submission).find(failed);
  if (bad) {
    const details = failureDetails(bad);
    return { status: "failed", error: details?.message || REFUSED, canEdit: true, failure: { operationId: bad.operationId, code: details?.code } };
  }
  return submission.enqueueError ? { status: "failed", error: savedError(submission), canRetry: true } : { status: "queued", error: "" };
}

export const reviewStanding = (writeOperations, submission) => submission.route === "ordinary"
  ? ordinaryStanding(submission) : outboxStanding(writeOperations, submission);
