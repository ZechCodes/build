// A message the reader has just sent, between the press and the wire.
//
// The rail draws it the moment send is pressed, and the conversation carries it
// back a round trip later. What happens in between is here: where the message
// is stood up, what the post's receipt does to it, and what a post the browser
// stopped waiting for leaves behind.
//
// There are two places it can be stood up in, and which one depends on whether
// the conversation exists yet. An agent that exists has a record on disk, and
// the message goes into it under the operation carrying it — one conversation,
// one store, every tab and surface on it painting the same thing. An agent
// being created has no record to write to, so its first message is drawn over
// the window out of the optimistic store until `agent.add` answers.

import {
  acknowledgeProvisionalMessage,
  claimPendingPost,
  prunePendingPostOwner,
  stageProvisionalMessage,
  threadCacheAddress,
  withdrawProvisionalMessage,
} from "./conversationCache.js";
import { MUTATION_THREAD_PAGE } from "./thread.js";
import { isTransientTransportError } from "./transientRead.js";

/** The bridge can confirm acceptance or delivery in the receipt. The
 * canonical cached message continues tracking later delivery evidence. */
const provisionalDeliveryStatus = (posted) => {
  const status = posted.operation_status || posted.status;
  if (status === "uncertain") return "uncertain";
  if (posted.operation_error) return "failed";
  if (status === "delivered") return "sent";
  return "queued";
};

/** The agent that does not exist yet has no record to write to: its first
 *  message is drawn over the window until `agent.add` answers and the
 *  conversation it is in is a real one. */
export const provisionalMessageEntry = (messageKey, message, operationId) => ({
  type: "message",
  data: {
    role: "user",
    sequence: messageKey,
    ...(operationId ? { operation_id: operationId } : {}),
    body: message.body || "",
    attachments: message.attachments || [],
    ...(message.reply_to ? { reply_to: message.reply_to } : {}),
    created_at: new Date().toISOString(),
    delivery_status: "sending",
  },
});

/** A creation's overlay and the cached echo may have different keys while a
 *  receipt is arriving. The operation identifies an early echo; the receipt's
 *  sequence also identifies echoes from bridges that omit operation ids. */
export const creationMessageHasArrived = (entry, provisional) => {
  const operationId = provisional.data.operation_id;
  if (operationId && entry?.data?.operation_id) return entry.data.operation_id === operationId;
  const sequence = provisional.data.sequence;
  return typeof sequence === "number" && entry?.data?.sequence === sequence;
};

/** That drawn-over message, under the sequence the post was written at — or
 *  gone, where no receipt said one. */
export const rekeyPostedMessage = (handle, messageKey, provisional, posted) => {
  if (posted?.localStatus) {
    handle.rekey(messageKey, messageKey, {
      ...provisional, data: { ...provisional.data, delivery_status: posted.localStatus },
    });
    return;
  }
  const sequence = (posted && posted.posted_sequence) ?? null;
  if (sequence === null && posted?.phase === "ack") return;
  if (sequence === null) handle.drop(messageKey);
  else handle.rekey(messageKey, String(sequence), {
    ...provisional,
    data: { ...provisional.data, sequence, delivery_status: provisionalDeliveryStatus(posted) },
  });
};

/** Where a submission's conversation is held on disk, or null while there is
 *  no conversation yet — the first message on a work item is the one that
 *  makes it. */
export const conversationRecordAddress = (cacheScope, address) => {
  const scoped = address?.entityId ? cacheScope?.address?.({ entityId: address.entityId }) : null;
  if (!scoped) return null;
  return threadCacheAddress({ ...scoped, agentId: address.agentId, conversationId: address.conversationId, threadId: address.threadId });
};

export function stageSubmission(address, submission, onSaved = (ready) => ready) {
  const { message, operationId, choiceRevision } = submission;
  const secretNames = (submission.originalDraft?.secrets || []).map(({ name }) => name);
  const saved = stageProvisionalMessage(address, operationId, {
    message, choiceRevision, address: submission.address, attempted: false,
    ...(secretNames.length ? { secret_names: secretNames } : {}),
  }).then((post) => {
    if (!post) throw new Error("Could not save the pending message");
    return onSaved({ ...submission, address: post.address, choiceRevision: post.choiceRevision });
  });
  // Attach a rejection handler while the older post still owns transport.
  void saved.catch(() => {});
  const claim = async () => {
    const ready = await saved;
    const claimed = await claimPendingPost({ ...address, threadId: ready.address.threadId }, operationId);
    if (!claimed) return null;
    return { ...ready, cachedPost: true, message: claimed.message, originalDraft: { ...ready.originalDraft, body: claimed.message.body } };
  };
  return { persisted: saved, claim };
}

/** The post was taken: the message the reader is looking at gets the sequence
 *  it was written at, so the item that arrives carrying it replaces the
 *  stand-in rather than joining it. No receipt at all means nothing was
 *  written, and the stand-in goes. */
export const settleProvisional = async (address, submission, posted) => {
  if (posted?.localStatus) return acknowledgeProvisionalMessage(address, submission.operationId, null, posted.localStatus, posted);
  const sequence = (posted && posted.posted_sequence) ?? null;
  if (sequence === null && posted?.phase === "ack") return;
  if (sequence === null) return withdrawProvisionalMessage(address, submission.operationId);
  await acknowledgeProvisionalMessage(
    address,
    submission.operationId,
    sequence,
    provisionalDeliveryStatus(posted),
  );
  void prunePendingPostOwner(address).catch(() => {});
};

async function recoverPost(controller, submission, error) {
  const canCheck = controller.hasPostLedger(submission);
  if (canCheck) {
    const receipt = await controller.lookupPost(submission);
    if (receipt) return receipt;
  } else if (uncertainDelivery(error)) {
    throw error;
  }
  try {
    return await controller.retry(submission, MUTATION_THREAD_PAGE);
  } catch (failure) {
    if (interruptedPost(failure)) throw failure;
    const receipt = canCheck && await controller.lookupPost(submission);
    if (receipt) return receipt;
    throw Object.assign(new Error(failure.message, { cause: failure }), { unapplied: true });
  }
}

const uncertainDelivery = (error) => error.uncertain === true || (error.timedOut && error.uncertain !== false);
const interruptedPost = (error) => error.error_code === "scope_ended" || isTransientTransportError(error);

async function settleRefusedRetry(submission, settle, failure, initialSend) {
  // The initial choice handler can reopen the original offer on refusal.
  if (initialSend && submission.message.option_reply) throw failure;
  await settle({ localStatus: "failed", retryable: false, legacy: "restore" });
  return false;
}

async function recoverAndSettle(controller, submission, settle, error, initialSend) {
  let posted;
  try {
    posted = await recoverPost(controller, submission, error);
  } catch (failure) {
    if (failure.unapplied) return settleRefusedRetry(submission, settle, failure, initialSend);
    const uncertain = uncertainDelivery(error) || uncertainDelivery(failure);
    const retry = controller.hasPostLedger(submission) || !uncertain
      ? () => controller.sendInOrder(submission, () => recoverAndSettle(controller, submission, settle, error, false)) : null;
    await settle({ localStatus: uncertain ? "uncertain" : "failed", retryable: Boolean(retry),
      resume: initialSend && Boolean(retry) && interruptedPost(failure) });
    controller.retainLocalRetry(submission, failure, retry, uncertain ? "uncertain" : "rejected");
    return false;
  }
  await settle(posted);
  return true;
}

export const retryPreparedPost = (controller, submission, settle, uncertain) =>
  recoverAndSettle(controller, submission, settle, { uncertain }, false);

export async function deliverPreparedPost(controller, submission, settle) {
  let posted;
  try {
    posted = await (submission.cachedPost
      ? controller.retry(submission, MUTATION_THREAD_PAGE)
      : controller.post(submission, MUTATION_THREAD_PAGE));
  } catch (error) {
    if (controller.isDurableSubmission(submission) || !interruptedPost(error)) throw error;
    return recoverAndSettle(controller, submission, settle, error, true);
  }
  await settle(posted);
  return true;
}

/** A post and any same-ID recovery own the thread until the bridge accepts it
 * or the cached row carries a failure the user can act on. */
export function postSubmission(controller, submission, settle, { persisted, claim = () => submission } = {}) {
  // Resume a stranded predecessor even if another send is the first sign
  // that this opening can carry requests again.
  void controller.resumeCachedPosts(submission.operationId, persisted).catch(() => {});
  return controller.sendInOrder(submission, async () => {
    const ready = await claim();
    if (!ready) {
      controller.forgetLocalPost(submission);
      return false;
    }
    return deliverPreparedPost(controller, ready, settle);
  }, { staged: Boolean(persisted) });
}
