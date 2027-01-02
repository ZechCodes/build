// A conversation, as the disk holds it.
//
// Everything a panel draws of a conversation is in one record — the window of
// items, how far back it reaches, what each activity run totals — and the sync
// layer is what fills it (core/cacheSync.js). This module is the view's end of
// that: it opens the record into the thread cache the panel paints from, opens
// it again when the record moves, and writes the one thing a view puts in there
// itself — a message its reader has just sent, standing in until the wire
// carries it back.
//
// There is no second store. A view that kept the conversation in one place and
// its reader's own message in another would have to merge them on every paint,
// and would still show the two out of order.

import { mergeCachedAtomically, mergeCachedTogether, readCached } from "./localCache.js";
import { advanceCachedThread, advancesCachedThread, retireLocalPost } from "./conversationReset.js";
import { deviceRecordAddress } from "./scopedDeviceSyncRecords.js";
import {
  THREAD_RECORD_KIND,
  acknowledgeProvisionalItem,
  isProvisionalItem,
  isUndeliveredPost,
  mergeHeldDismissals,
  mergeThreadItems,
  provisionalThreadItem,
  retryableLocalPost,
  withoutProvisionalItem,
} from "./thread.js";
import {
  surfacesCacheAddress,
  surfacesFromRecord,
  surfaceSessionGeneration,
} from "./surfacesCache.js";

export const threadCacheAddress = ({ deviceId, entityId, agentId, conversationId, threadId }) => ({
  deviceId,
  ...(threadId ? { threadId } : {}),
  // The workspace is the entity a transcript is stored under, always: that
  // prefix is what Done, Delete and the 72 h expiry sweep, and a record
  // addressed outside it would outlive the workspace it belongs to for ever.
  entityId,
  kind: THREAD_RECORD_KIND,
  // A conversation is the transcript's canonical storage owner within the
  // workspace. Task and run views may intentionally point at the same one;
  // their agent ids must not fork that history into two browser caches.
  sub: conversationId || agentId || "",
});

/** The shape a window has before anything has been read into it — what the
 *  first message in a brand-new conversation is written into.
 *
 *  `deliveredSequence: 0` is what says this is not a window over the
 *  conversation but a place to stand a message up in: the sync layer reads it
 *  as "nothing has been read here yet" and lets the page that arrives say how
 *  far back the conversation reaches (core/cacheSync.js `threadWindow`). The
 *  panel needs every field of the shape to paint from, which is why the rest
 *  are here at all. */
const EMPTY_WINDOW = Object.freeze({
  items: [],
  olderItemsRemain: false,
  deliveredSequence: 0,
  knownTotalItems: null,
  activityDigests: [],
});

const withItems = (held, items) => ({ ...EMPTY_WINDOW, ...held, items });
const clearedWhileSending = () => new Error("The conversation was cleared. Review this message before sending it again.");

/** One of the three writes below, made while the post that goes with it is in
 *  flight and waited on by nobody: what paints is the announcement the write
 *  makes, and the send itself is already on the wire.
 *
 *  So a disk that will not take one is a warning and nothing more. Letting it
 *  reject would put an unhandled rejection at the top of an ordinary send, and
 *  there is nothing for the sender to do about it either way: the message is
 *  posted, and the item that comes back writes the record properly. */
const sendTimeWrite = (merging) =>
  merging.then(
    () => undefined,
    (error) => {
      console.warn("this conversation's record could not be written:", error);
    },
  );

const pendingPostIndex = (deviceId) => ({ deviceId, entityId: "", kind: "pending-thread-posts" });
const postOwnerKey = ({ entityId, sub }) => JSON.stringify([entityId, sub]);

export async function pendingPostOwners(deviceId) {
  return Object.values((await readCached(pendingPostIndex(deviceId)))?.value || {}).filter(Boolean);
}

/** The index contains only addresses. The transcript is the sole source of
 *  truth for both a pending message and its editable text. */
export function writeProvisionalMessage(address, operationId, message, localPost) {
  const put = (held) => {
    if (!acceptsProvisionalWrite(address, held)) return null;
    const items = mergeThreadItems(held?.items || [], [localPostItem(operationId, message, localPost)]);
    const window = withItems(held, items);
    if (address.threadId) window.thread_id = address.threadId;
    return window;
  };
  if (!localPost) return sendTimeWrite(mergeCachedAtomically(address, put));
  return writeLocalPost(address, operationId, localPost, message).then(Boolean);
}

/** Resolve only a fresh send. Claims, retries and earlier pending posts keep
 * their saved generation even when another tab has since cleared the chat. */
export const stageProvisionalMessage = (address, operationId, localPost, secrets) =>
  writeLocalPost(address, operationId, localPost, { ...localPost.message, secrets }, true);

async function writeLocalPost(address, operationId, localPost, message, resolveGeneration = false) {
  const { deviceId } = address;
  const addresses = [address, pendingPostIndex(deviceId)];
  if (resolveGeneration) addresses.push(deviceRecordAddress(deviceId, "agent", localPost.address.agentId));
  let staged;
  const committed = await mergeCachedTogether(addresses, ([held, index, agentRecord]) => {
    staged = acceptsProvisionalWrite(address, held) ? { held, post: localPost }
      : resolveGeneration ? reconcileLocalPost(address, held, localPost, agentRecord?.row) : null;
    if (!staged) return null;
    return localPostUpdate(address, index, operationId, message, staged);
  });
  if (committed && staged.retired) throw clearedWhileSending();
  return committed ? staged.post : null;
}

function localPostUpdate(address, index, operationId, message, { held, post, retired }) {
  const item = localPostItem(operationId, message, post);
  const entry = retired ? retireLocalPost(item, address.threadId) : item;
  const window = withItems(held, mergeThreadItems(held?.items || [], [entry]));
  if (retired) return [window];
  const threadId = post.address?.threadId || address.threadId;
  if (threadId) window.thread_id = threadId;
  return [window, { ...index, [postOwnerKey(address)]: post.address }];
}

function reconcileLocalPost(address, held, post, agent) {
  // A tab can press Send before a reset and finish its cache transaction
  // afterward. Keep that intent for Edit, without staging it for the new thread.
  if (held?.retired_thread_ids?.includes(address.threadId)) return { held, post, retired: true };
  const requested = { thread_id: address.threadId, thread_generation_revision: post.address.threadGenerationRevision };
  const advanced = advanceCachedThread(held, requested);
  if (advanced) return { held: advanced, post };
  if (!advancesCachedThread(requested, held) || !sameJournalThread(address, held, agent) || !canRetargetMessage(post.message)) return null;
  return { held, post: { ...post, choiceRevision: agent.choice_revision,
    address: { ...post.address, threadId: held.thread_id, threadGenerationRevision: held.thread_generation_revision } } };
}

const sameJournalThread = (address, held, agent) => agent?.owner_id === address.entityId
  && (agent.conversation_id || agent.id) === address.sub && agent.thread_id === held.thread_id;

// Files, vault grants and actions refer to a particular transcript. Only
// freshly submitted text can follow its recipient across a stale roster.
const canRetargetMessage = (message) => !message.attachments?.length && !message.secret_ids?.length
  && !message.option_reply && !message.reply_to && !message.interrupt;

export function prunePendingPostOwner(address) {
  return mergeCachedTogether([address, pendingPostIndex(address.deviceId)], ([held, index]) => {
    const key = postOwnerKey(address);
    if (!Object.hasOwn(index || {}, key) || held?.items?.some((item) => item.data?.local_post)) return [];
    const { [key]: _owner, ...rest } = index;
    return [null, rest];
  });
}

function localPostItem(operationId, message, localPost) {
  const item = provisionalThreadItem({ operationId, message, deliveryStatus: "sending" });
  if (localPost) item.data.local_post = localPost;
  return item;
}

/** The same transaction arbitrates edits, cancellation and transport claim. */
export async function changePendingPost(address, operationId, change, { rejectRetired = false } = {}) {
  let applied = false;
  let changed = null;
  let retired = false;
  const committed = await mergeCachedAtomically(address, (held) => {
    applied = retired = false;
    const index = (held?.items || []).findIndex((item) => isProvisionalItem(item) && item.data.operation_id === operationId);
    if (index < 0) return null;
    const data = held.items[index].data;
    retired = Boolean(data.retired_post_thread_id);
    if (!acceptsProvisionalWrite(address, held) || !data.local_post || data.local_post.attempted) return null;
    changed = change(data);
    applied = true;
    const items = [...held.items];
    items.splice(index, 1, ...(changed ? [{ ...held.items[index], data: changed }] : []));
    return withItems(held, items);
  }, { reportCommit: true });
  if (!committed) throw new Error("Could not save the pending message change");
  if (retired && rejectRetired) throw clearedWhileSending();
  return { changed, applied };
}

export const claimPendingPost = async (address, operationId) => {
  const { applied, changed } = await changePendingPost(address, operationId, (data) => ({
    ...data, local_post: { ...data.local_post, attempted: true },
  }), { rejectRetired: true });
  return applied ? changed.local_post : null;
};

export const editPendingPost = (address, operationId, body) => changePendingPost(address, operationId, (data) => ({
  ...data, body, local_post: { ...data.local_post, message: { ...data.local_post.message, body } },
}));

export async function deletePendingPost(address, operationId) {
  const result = await changePendingPost(address, operationId, () => null);
  if (result.applied) void prunePendingPostOwner(address).catch(() => {});
  return result;
}

/** Turn an undelivered row back into a send that is just starting: the last
 *  message in the conversation, at this moment, under the same operation. The
 *  issue it carried is answered with, or null where the row is no longer one
 *  that can be sent again. */
export async function restartUndeliveredPost(address, operationId) {
  let issue = null;
  const committed = await mergeCachedAtomically(address, (held) => {
    issue = null;
    if (!acceptsProvisionalWrite(address, held)) return null;
    const row = held?.items?.find((item) => isProvisionalItem(item) && item.data.operation_id === operationId);
    if (!row || row.data.sequence != null || !retryableLocalPost(row.data)) return null;
    issue = row.data.delivery_status;
    const { retryable: _retryable, resume: _resume, ...local_post } = row.data.local_post;
    const data = { ...row.data, local_post, delivery_status: "sending", created_at: new Date().toISOString() };
    return withItems(held, [...withoutProvisionalItem(held.items, operationId), { ...row, data }]);
  }, { reportCommit: true });
  if (!committed) throw new Error("Could not restart the message");
  return issue;
}

export async function removeFailedPost(address, operationId) {
  let removed = false;
  const committed = await mergeCachedAtomically(address, (held) => {
    removed = false;
    if (!acceptsProvisionalWrite(address, held)) return null;
    removed = Boolean(held?.items?.some(({ data }) => data.operation_id === operationId
      && data.provisional && data.sequence == null && isUndeliveredPost(data)));
    return removed ? withItems(held, withoutProvisionalItem(held.items, operationId)) : null;
  }, { reportCommit: true });
  if (!committed) throw new Error("Could not remove the failed message");
  if (removed) void prunePendingPostOwner(address).catch(() => {});
  return removed;
}

export function cacheDismissedPost(address, item) {
  return mergeCachedAtomically(address, (held) => {
    if (!held || !acceptsProvisionalWrite(address, held)) return null;
    const items = mergeHeldDismissals(held, [item]);
    return items === held.items ? null : withItems(held, items);
  }, { reportCommit: true });
}

/** The post was taken: stamp the sequence it was written at onto the message
 *  waiting for it, so it sits where the conversation will put it. */
export const acknowledgeProvisionalMessage = (address, operationId, sequence, deliveryStatus, recovery) =>
  sendTimeWrite(mergeCachedAtomically(address, (held) => {
    if (!acceptsProvisionalWrite(address, held)) return null;
    if (sequence == null && !hasUnacknowledgedPost(held, operationId)) return null;
    const items = acknowledgeProvisionalItem(held?.items || [], operationId, sequence, deliveryStatus);
    return held && items !== held.items ? withItems(held, items.map((item) => settledLocalPost(item, operationId, sequence, recovery))) : null;
  }));

const hasUnacknowledgedPost = (held, operationId) => held?.items?.some((item) =>
  isProvisionalItem(item) && item.data.operation_id === operationId && item.data.sequence == null);

function settledLocalPost(item, operationId, sequence, recovery = {}) {
  if (!isProvisionalItem(item) || item.data.operation_id !== operationId) return item;
  const { local_post, legacy_post: _legacyPost, ...data } = item.data;
  if (sequence == null && local_post) data.local_post = { ...local_post, retryable: recovery.retryable, resume: recovery.resume };
  if (sequence == null && recovery.legacy) data.legacy_post = recovery.legacy;
  return { ...item, data };
}

/** The post was refused: take the message back out. */
export const withdrawProvisionalMessage = (address, operationId) =>
  sendTimeWrite(mergeCachedAtomically(address, (held) => {
    if (!acceptsProvisionalWrite(address, held)) return null;
    const items = withoutProvisionalItem(held?.items || [], operationId, { keepRetired: true });
    return held && items !== held.items ? withItems(held, items) : null;
  }));

export function createConversationCache({ addressOf, threadCache, onThreadSeeded, onSurfacesSeeded }) {
  let opened = false;
  let surfacesSeeded = false;
  let generationMismatch = false;
  let windowRead = 0;

  /** Whether the panel is still on the conversation a read was made for. A
   *  window opened under the reader after they pressed another bubble would
   *  draw one agent's words under another's name. */
  const sameConversation = (captured, current) =>
    !!current && current.entityId === captured.entityId && current.agentId === captured.agentId
    && current.threadId === captured.threadId;

  const sameSurfaceIdentity = (captured, current) =>
    sameConversation(captured, current)
    && current.deviceId === captured.deviceId
    && surfaceSessionGeneration(current.surfaceSessionGeneration)
      === surfaceSessionGeneration(captured.surfaceSessionGeneration);

  const seedSurfaces = (record, identity) => {
    const seen = surfacesFromRecord(record, surfaceSessionGeneration(identity.surfaceSessionGeneration));
    if (!seen || surfacesSeeded) return;
    surfacesSeeded = true;
    onSurfacesSeeded(seen);
  };

  /** The record IS the conversation: what it holds replaces what the panel was
   *  drawn from, however far the reader had widened it. Their own widening is
   *  written back to the record (core/agentRailContext.js), so the record is
   *  always the wider of the two. */
  const openWindow = (record, identity) => {
    // No record is not an empty conversation. The cache's lifetime pass can
    // remove an entity and announce that removal before the ordered sync has
    // written its fresh window back. Clearing the live thread in that gap
    // turns an ordinary sync into a visible painted -> empty -> painted wipe.
    // A stored record whose value is empty remains authoritative; only the
    // absence of a record leaves the last opened window standing.
    generationMismatch = Boolean(identity.threadId && record?.value?.thread_id && identity.threadId !== record.value.thread_id);
    if (!record || wrongWindowGeneration(record.value, identity)) return false;
    opened = true;
    threadCache.seedWindow(record.value || null);
    onThreadSeeded(identity.agentId);
    return true;
  };

  return {
    generationMismatch: () => generationMismatch,

    /** Where this conversation is held, for whoever wants to hear it move. */
    address() {
      const identity = addressOf();
      return identity ? threadCacheAddress(identity) : null;
    },

    /** Open what the disk holds: the conversation's window, and the surfaces
     *  the last live session observed. Once per conversation. */
    async seed() {
      const identity = addressOf();
      if (!identity || opened) return false;
      opened = true;
      const capturedRead = ++windowRead;
      const [thread, surfaces] = await Promise.all([
        readCached(threadCacheAddress(identity)),
        readCached(surfacesCacheAddress(identity)),
      ]);
      const stillOpen = addressOf();
      if (capturedRead !== windowRead || !sameConversation(identity, stillOpen)) return false;
      if (sameSurfaceIdentity(identity, stillOpen)) seedSurfaces(surfaces, identity);
      return openWindow(thread, identity);
    },

    /** The window again, after something wrote to the record. */
    async reread() {
      const identity = addressOf();
      if (!identity) return;
      const capturedRead = ++windowRead;
      const thread = await readCached(threadCacheAddress(identity));
      if (capturedRead !== windowRead || !sameConversation(identity, addressOf())) return;
      openWindow(thread, identity);
    },

    reset() {
      windowRead += 1;
      threadCache.reset();
      opened = false;
      surfacesSeeded = false;
      generationMismatch = false;
    },
  };
}

const acceptsProvisionalWrite = (address, held) => !address.threadId || !held?.thread_id || address.threadId === held.thread_id;

const wrongWindowGeneration = (window, identity) => identity.threadId && window?.thread_id !== identity.threadId
  && !(window?.thread_id && window.retired_thread_ids?.includes(identity.threadId));
