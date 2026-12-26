import { mergeCachedAtomically, readCached, readCanonicalCached, subscribeCache } from "./localCache.js";
import { forgetConversationRevisionBodies } from "./revisionBodies.js";
import { closeConversationAttachmentLightboxes } from "./threadAttachmentLightbox.js";
import { createThreadCache, createThreadState, isDismissedPost, isRecoverableRecording, isUndeliveredPost } from "./thread.js";
import { createOptimisticStore, uncertainWriteError } from "./optimistic.js";
import { createChatChoiceController } from "./chatChoiceController.js";
import { CHAT_REPLY_UPDATE_REQUIRED, chatReplyQuote } from "./chatReply.js";
import { normalizeViewingContext } from "./viewingContext.js";
import { joinBodies } from "./draftJoin.js";
import { applyDraftEdit, appendDraftBody, combineDraftEdits, conversationDraftStore, draftBodyParts, editConversationDraft, editDraftBody, rejectedDraftJoin } from "./draftEdits.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { deleteUiDraftsIfUnwritten, readUiRecord, writeUiRecord } from "./localUiStore.js";
import { selectAdapter } from "./bridgeApi/index.js";
import { secretFeaturesAvailable, secretMetadataOf } from "./secretMetadataCache.js";
import { isSecretPlaceholder, placeholderOfStaged, secretPlaceholder } from "./secretPlaceholder.js";
import { readSecretSupport, rememberSecretSupport } from "./secretSupport.js";
import { cacheDismissedPost, claimPendingPost, pendingPostOwners, prunePendingPostOwner, removeFailedPost, restartUndeliveredPost } from "./conversationCache.js";
import { conversationRecordAddress, deliverPreparedPost, retryPreparedPost, settleProvisional } from "./threadSend.js";

const EMPTY_DRAFT = Object.freeze({ body: "", attachments: [], secrets: [], viewing_context: null, reply: null });
const draftAfterSend = (draft, standalone) => standalone ? { ...draft, attachments: [], reply: null } : EMPTY_DRAFT;
export const CHAT_LOCAL_STATE_PREFIX = "build.chat.v1:";
const OPERATION_STATES = new Set(["queued", "claimed", "delivered", "uncertain"]);
const REQUIRED_OPERATION_RECEIPT_FIELDS = [
  "operation_id",
  "entity_id",
  "agent_id",
  "conversation_id",
  "posted_sequence",
  "operation_status",
];

/** Interpret one greeting through the adapter, then retain the status verb
 * used by a supported post operation: the one the greeting's metadata names,
 * or `thread.operation` when the named capability comes without it. */
function chatCapabilitiesOf(greeting) {
  const selection = selectAdapter(greeting);
  const { messages, threads, secrets } = selection.unsupported ? {} : selection.create(() => {}).capabilities;
  const chat = Object(threads);
  const offered = greeting.thread_post_operations;
  const statusMethod = typeof offered?.status_method === "string" && offered.status_method
    ? offered.status_method : "thread.operation";
  return {
    messageContext: Object(messages).context === true,
    dismissFailed: chat.dismissFailed === true,
    threadReplies: chat.replies === true,
    secretAttachments: secretFeaturesAvailable(secrets),
    threadPostOperations: chat.postOperations
      ? Object.freeze({ version: 1, statusMethod }) : null,
  };
}

/** The message with nothing said about where it was written — what goes to a
 *  bridge that does not take context, and what a stamp alone leaves behind when
 *  it turns out to name nothing. */
const withoutViewingContext = (message) => {
  if (!message.viewing_context) return message;
  const rest = { ...message };
  delete rest.viewing_context;
  return rest;
};

function messageWithContext(message, current) {
  const context = normalizeViewingContext([...(message.viewing_context?.items || []), ...(current?.items || [])]);
  return context ? { ...message, viewing_context: context } : withoutViewingContext(message);
}

const cloneAttachments = (attachments = []) => attachments.map((attachment) => ({ ...attachment }));
const cloneSecrets = (secrets = []) => secrets.map(secretMetadataOf);
const safeSecrets = (secrets = []) => secrets.flatMap((secret) => {
  try { return [secretMetadataOf(secret)]; } catch { return []; }
});
const savedSecretsOf = (saved) => safeSecrets(Array.isArray(saved?.secrets) ? saved.secrets : []);
const submissionSecretIds = (submission) => {
  const descriptors = safeSecrets(submission.originalDraft?.secrets || []);
  return descriptors.length ? descriptors.map((secret) => secret.secret_id) : [...(submission.message.secret_ids || [])];
};
const secretsChangedBetween = (left, right) => JSON.stringify(left) !== JSON.stringify(right);
const draftContext = (draft) => draft?.viewing_context ?? null;
const draftReply = (draft) => chatReplyQuote(draft?.reply);
const durableDraftReply = (draft) => draftReply(draft) ?? chatReplyQuote(draft?.message?.reply_to);
const sameReply = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const hasDraftContent = (draft) => Boolean(draft && [
  draft.body, draft.attachments?.length, draft.secrets?.length, draftContext(draft)?.items?.length, draftReply(draft),
].some(Boolean));
const holdsUserContent = (draft) => Boolean(draft.body || draft.attachments.length || draft.secrets?.length || draft.reply);
const attachmentPath = (entry) => (entry.descriptor || entry).path;
const secretId = (secret) => secret.secret_id;
const allFrom = (held, sent, identify) => {
  const ids = new Set((sent || []).map(identify));
  return (held || []).every((item) => ids.has(identify(item)));
};
/** Nothing in `draft` was added beside the failed message it was restored from. */
const holdsOnly = (draft, failed) => draft.body === failed.body
  && allFrom(draft.attachments, failed.attachments, attachmentPath)
  && allFrom(draft.secrets, failed.secrets, secretId)
  && sameReply(draftReply(draft), durableDraftReply(failed));
const contextField = (draft) => draftContext(draft) ? { viewing_context: structuredClone(draft.viewing_context) } : {};
const failedPostWrites = new Map();

function withFailedPostWrite(address, write, operationId = null) {
  // Edit and Cancel share the draft guard across mounts and tabs. Keep the
  // failure row until the draft has committed so either action can be retried.
  const key = `build-failed-post:${JSON.stringify([address.deviceId, address.entityId, address.sub, operationId])}`;
  const run = () => globalThis.navigator?.locks ? navigator.locks.request(key, write) : write();
  const result = (failedPostWrites.get(key) || Promise.resolve()).then(run);
  const settled = result.catch(() => {});
  failedPostWrites.set(key, settled);
  void settled.then(() => { if (failedPostWrites.get(key) === settled) failedPostWrites.delete(key); });
  return result;
}

function createChatSupport(scope, kind, onCachedSupport) {
  const address = scope?.address?.({ entityId: "", kind });
  let supported = false;
  let configured = false;
  if (address) {
    void readCached(address).then((record) => {
      if (configured || record?.value !== true) return;
      supported = true;
      onCachedSupport();
    }).catch(() => {});
  }
  return {
    read: () => supported,
    remember(next) {
      configured = true;
      supported = next;
      if (address) void mergeCachedAtomically(address, (held) => held === next ? null : next).catch(() => {});
    },
  };
}
const ownsField = (input, field) => Boolean(input) && Object.hasOwn(input, field);
const secretsForDraftWrite = (repository, replacing, secrets) => replacing && repository.secretAttachments() === false
  ? [] : cloneSecrets(secrets);
function hydrateSecretSupport(deviceId, current, apply) {
  if (!deviceId) return;
  void readSecretSupport(deviceId).then((support) => {
    if (current()) apply(support.attachments);
  }).catch(() => {});
}
const unresolvedSecretSupport = (active, support) => active && support === null;
const announceCapabilityChanges = (controllers) =>
  controllers.forEach((controller) => controller.announceCapabilityChange());
const deviceIdOf = (scope) => scope?.deviceId;
const unsupportedSecretPost = () => Object.assign(new Error("This bridge cannot attach staged secrets"), {
  name: "ApiError", code: "unknown_method",
});
const dispatchPostNow = ({ hasSecrets, supported, hasReply, replySupported, send }) => {
  if (hasSecrets && !supported) throw unsupportedSecretPost();
  if (hasReply && !replySupported) throw Object.assign(new Error(CHAT_REPLY_UPDATE_REQUIRED), {
    name: "ApiError", code: "unsupported_feature",
  });
  return send();
};
const postDispatcher = (provided) => provided || dispatchPostNow;
// An upload in flight carries a Promise and often a megabyte thumbnail. Those
// are live resources, not a durable draft; only its descriptor can survive a
// reload. A pending upload returns as a retryable chip without cloning bytes.
const storedAttachments = (attachments = [], includeIds = true) => attachments.map((attachment) => ({
  name: attachment.name,
  size: attachment.size,
  mime: attachment.mime,
  status: attachment.status === "uploading" ? "failed" : attachment.status,
  descriptor: attachment.descriptor || null,
  error: attachment.status === "uploading" ? "Attach this file again" : attachment.error || "",
  ...(attachment.kind ? { kind: attachment.kind } : {}),
  ...(includeIds && attachment.draftAttachmentId ? { draftAttachmentId: attachment.draftAttachmentId } : {}),
}));
const draftAttachmentIds = new WeakMap();
function identifyDraftAttachments(attachments) {
  return attachments.map(attachment => {
    if (!attachment.file || attachment.draftAttachmentId) return { ...attachment };
    if (!draftAttachmentIds.has(attachment)) draftAttachmentIds.set(attachment, randomOperationId());
    return { ...attachment, draftAttachmentId: draftAttachmentIds.get(attachment) };
  });
}
function retainLiveAttachments(saved, current) {
  const live = new Map(current.filter(file => file.draftAttachmentId).map(file => [file.draftAttachmentId, file]));
  return saved.map(file => {
    const local = live.get(file.draftAttachmentId);
    return local && JSON.stringify(storedAttachments([local])[0]) === JSON.stringify(file) ? local : { ...file };
  });
}
const draftAttachmentsForMessage = (attachments) => attachments.map((attachment) => attachment.status
    ? storedAttachments([attachment], false)[0]
    : { name: attachment.name ?? attachment.filename, size: attachment.size, mime: attachment.mime,
      status: "ready", descriptor: attachment, error: "" });
const attachAgain = (attachment) => isSecretPlaceholder(attachment) ? attachment : ({
  ...attachment, status: "failed", descriptor: null, error: "The conversation changed. Attach this file again.",
});
const attachmentsOfFailedRow = ({ attachments, retired_post_thread_id, retired_secret_names }) => {
  const files = draftAttachmentsForMessage(attachments || []);
  if (!retired_post_thread_id) return files;
  return [...files.map(attachAgain), ...(retired_secret_names || []).map((name) => secretPlaceholder(name))];
};

const generationDraftParts = (parts, key) => parts.map(part => part.id === "legacy" ? { ...part, id: key } : part);

function previousDraftIdentity(identity, window) {
  if (window?.thread_id !== identity.threadId) return null;
  const threadId = window.retired_thread_ids?.at(-1);
  return threadId ? { ...identity, threadId } : null;
}
const matchesFailedDraft = (draft, restored) => Boolean(draft && !draft.secrets?.length
  && draft.body === restored.body
  && JSON.stringify(storedAttachments(draft.attachments, false)) === JSON.stringify(storedAttachments(restored.attachments, false))
  && JSON.stringify(draftContext(draft)) === JSON.stringify(draftContext(restored))
  && sameReply(draftReply(draft), draftReply(restored)));
const storedMessageDraft = (submission, message = submission.message) => ({
  body: message.body,
  attachments: draftAttachmentsForMessage(message.attachments),
  secrets: cloneSecrets(submission.originalDraft?.secrets),
  ...(message.reply_to ? { reply: message.reply_to } : {}),
  message,
  choiceRevision: submission.choiceRevision,
});
const deepFreeze = (value) => {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
};

const scopeKeyOf = (scope) => {
  if (scope && typeof scope.key === "string") return scope.key;
  if (scope && typeof scope.id === "string") return scope.id;
  const accountId = (scope && scope.accountId) || "";
  const deviceId = (scope && scope.deviceId) || "";
  return `${accountId}:${deviceId}`;
};

const randomOperationId = () => {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  const random = Math.random().toString(36).slice(2);
  return `chat-${Date.now().toString(36)}-${random}`;
};

const controllerKey = ({ entityId = "", agentId = "", draftId = "" }) =>
  draftId ? `draft:${draftId}` : `agent:${entityId}:${agentId}`;

// A promoted controller keeps its draft id as lineage, but reloads address it
// by the durable entity/agent pair. Storage therefore prefers that pair once
// it exists, unlike the live controller map while promotion is in progress.
const storedControllerKey = ({ entityId = "", agentId = "", draftId = "", threadId = "" }) =>
  agentId ? `agent:${entityId}:${agentId}${threadId ? `:${threadId}` : ""}` : `draft:${draftId}`;

const storageOrNull = (provided) => {
  if (provided !== undefined) return provided;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
};

const recordOrEmpty = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

const readLocalState = (storage, scopeKey) => {
  try {
    const value = JSON.parse(storage?.getItem(`${CHAT_LOCAL_STATE_PREFIX}${scopeKey}`) || "{}");
    return recordOrEmpty(value);
  } catch {
    return {};
  }
};

const writeLocalState = (storage, scopeKey, value) => {
  try {
    storage?.setItem(`${CHAT_LOCAL_STATE_PREFIX}${scopeKey}`, JSON.stringify(value));
  } catch {
    /* Storage can be unavailable; the repository remains usable for this tab. */
  }
};

const publicIdentity = (identity) => Object.freeze({
  entityId: identity.entityId || "",
  agentId: identity.agentId || "",
  conversationId: identity.conversationId || "",
  draftId: identity.draftId || "",
  ...(identity.threadId ? { threadId: identity.threadId } : {}),
  ...(identity.threadGenerationRevision !== undefined ? { threadGenerationRevision: identity.threadGenerationRevision } : {}),
});

const olderGeneration = (revision, current) => BigInt(revision || 0) < BigInt(current || 0);

const draftSnapshot = (draft) => ({
  body: draft.body,
  attachments: cloneAttachments(draft.attachments),
  secrets: cloneSecrets(draft.secrets),
  ...contextField(draft),
  reply: draftReply(draft),
  revision: draft.revision,
});

const messageSnapshot = ({ body = "", attachments = [], secrets: _secrets, secret_ids, viewing_context,
  reply: _draftReply, reply_to, ...rest } = {}) => {
  const quote = chatReplyQuote(reply_to);
  return Object.freeze({
    ...rest,
    body,
    attachments: Object.freeze(cloneAttachments(attachments)),
    ...(Array.isArray(secret_ids) ? { secret_ids: Object.freeze([...secret_ids]) } : {}),
    ...(viewing_context ? { viewing_context: deepFreeze(structuredClone(viewing_context)) } : {}),
    ...(quote ? { reply_to: Object.freeze(quote) } : {}),
  });
};

const deliveryMayHaveStarted = (error) =>
  error?.uncertain === true || (error?.timedOut === true && error?.uncertain !== false);

/**
 * Whether the bridge just said it has never heard of this operation.
 *
 * That is the one refusal that settles an uncertain post the other way: the
 * ledger is durable and committed with the transcript mutation it acknowledges
 * (bridge/src/operation.rs), so an id it cannot find is an id that never
 * arrived, and re-sending it cannot duplicate anything. The code is what a 1.x
 * bridge names (`not_found`); the sentence is the 1.0 fallback, where a refusal
 * carries no code and the string is all there is.
 */
const neverReachedTheBridge = (error) =>
  error?.code === "not_found"
  || error?.error_code === "not_found"
  || /unknown operation_id/i.test(error?.message || "");

/** What one uncertain post's resolution amounts to, for the caller and the
 *  diagnostics — never a throw: one post that cannot be resolved must not stop
 *  the ones behind it in the queue. */
const resolution = (operationId, outcome, extra = {}) => ({ operationId, outcome, ...extra });

function assertAddress(identity) {
  if (!identity.entityId) throw new Error("Chat controller requires an entity id");
  if (!identity.agentId) throw new Error("Chat controller requires an agent id");
  if (!identity.conversationId) throw new Error("Chat controller requires a conversation id");
}

function validatePostReceipt(receipt, submission) {
  if (receipt?.phase === "ack" && receipt.operation_id === submission.operationId) return receipt;
  if (!receipt) throw new Error("thread.post returned no receipt");
  if (submission.threadPostOperations) {
    const missing = REQUIRED_OPERATION_RECEIPT_FIELDS.find((field) => receipt[field] === null || receipt[field] === undefined || receipt[field] === "");
    if (missing) throw new Error(`thread.post operation receipt is missing ${missing}`);
  }
  const mismatches = [
    ["operation_id", submission.operationId, "operation"],
    ["entity_id", submission.address.entityId, "entity"],
    ["agent_id", submission.address.agentId, "agent"],
    ["conversation_id", submission.address.conversationId, "conversation"],
  ];
  const mismatch = mismatches.find(([field, wanted]) => receipt[field] && receipt[field] !== wanted);
  if (mismatch) throw new Error(`thread.post returned a receipt for a different ${mismatch[2]}`);
  if (submission.threadPostOperations && !OPERATION_STATES.has(receipt.operation_status)) {
    throw new Error("thread.post returned an unknown operation status");
  }
  return receipt;
}

function validateStatusReceipt(receipt, submission) {
  if (!receipt) throw new Error("thread.operation returned no receipt");
  const required = ["operation_id", "status", "entity_id", "agent_id", "conversation_id", "choice_revision", "posted_sequence"];
  const missing = required.find((field) => receipt[field] === null || receipt[field] === undefined || receipt[field] === "");
  if (missing) throw new Error(`thread.operation receipt is missing ${missing}`);
  const comparable = {
    operation_id: submission.operationId,
    entity_id: submission.address.entityId,
    agent_id: submission.address.agentId,
    conversation_id: submission.address.conversationId,
  };
  const mismatch = Object.entries(comparable).find(([field, wanted]) => receipt[field] !== wanted);
  if (mismatch) throw new Error(`thread.operation returned a receipt for a different ${mismatch[0]}`);
  if (!OPERATION_STATES.has(receipt.status)) throw new Error("thread.operation returned an unknown operation status");
  return receipt;
}

const durableFailure = (operation) => !operation.dismissed && (operation.unresolved || ["failed", "outcome_unknown", "result_expired", "partial", "unknown", "rejected"].includes(operation.state));

const durableError = (operation) => operation.error?.message || operation.confirmation?.error?.message || "Your message wasn't saved.";
const durableEffect = (operation) => operation.effect || operation.confirmation?.effect;

const durableRecovery = (operation) => ({
  operationId: operation.operationId,
  operation,
  durable: true,
  status: durableEffect(operation) === "unapplied" ? "rejected" : "uncertain",
  error: durableError(operation),
  kind: "message",
  body: operation.draft?.body || "",
  attachmentCount: operation.draft?.attachments?.length || 0,
  canRetry: true,
  canDismiss: true,
});

const canRetryLocalPost = ({ retry, kind, status, submission }) => Boolean(retry)
  || kind === "creation" || status === "rejected" || (status === "uncertain" && Boolean(submission.threadPostOperations));
const resumableLocalPost = (row) => row.local_post && (row.delivery_status === "sending" || row.local_post.resume);
const needsLegacyPostCheck = (row) => !row.local_post && (row.delivery_status === "queued" || row.legacy_post === "check");

class ChatController {
  #repository;
  #identity;
  #bound;
  #draft;
  #failures;
  #listeners;
  #choices;
  #operations;
  /** Every operation this controller has already re-sent unprompted, so the
   *  automatic recovery is once per post and not once per reconnect. */
  #resent;
  #threadState;
  #cacheDraft;
  /** Whether the saved draft has been seen, and whether what is written
   *  before then is to join it rather than replace it. */
  #draftRead = false;
  #joining = false;
  #joinListeners = new Set();
  #joinPaint = null;
  #draftOwner;
  #bodyParts = [];
  #bodyOffset = 0;
  #draftEditSequence = 0;
  #restoredDurableFailures = new Set();
  #draftReady = false;
  #hadDurableOperations = false;
  #postTail = Promise.resolve();
  #localPostIds = new Set();
  // A retry keeps its claim even when delivery replaces the operation record.
  #retryingRecoveries = new Set();
  #draftSuccessor = null;
  #carrying = null;
  #draftRetired = false;
  #carriedFiles = new Map();

  constructor(repository, identity) {
    this.#repository = repository;
    this.#draftOwner = randomOperationId();
    this.#identity = { ...identity };
    this.#bound = !identity.draftId;
    const saved = repository.readControllerState(identity);
    const savedDraft = repository.cacheDrafts ? null : saved.draft;
    this.#draft = {
      body: typeof savedDraft?.body === "string" ? savedDraft.body : "",
      attachments: cloneAttachments(Array.isArray(savedDraft?.attachments) ? savedDraft.attachments : []),
      secrets: savedSecretsOf(savedDraft),
      viewing_context: draftContext(savedDraft),
      reply: draftReply(savedDraft),
      revision: 0,
      attachmentRevision: 0,
    };
    this.#failures = [];
    this.#listeners = new Set();
    this.#threadState = repository.history(identity.conversationId, identity)?.threadState || createThreadState();
    this.#choices = createChatChoiceController({
      repository,
      identityOf: () => publicIdentity(this.#identity),
      announce: () => this.announce(),
      initial: saved.choice,
      onChange: (choice) => repository.writeControllerState(this.#identity, { choice }),
    });
    this.#operations = new Map();
    this.#resent = new Set();
    this.#startDraftCache();
    this.syncDurableOperations();
  }

  #startDraftCache() {
    if (!this.#repository.cacheDrafts) { this.#draftReady = true; return; }
    this.#draftReady = false;
    this.#draftRead = false;
    this.#cacheDraft = watchUiState(this.#repository.draftAddress(this.#identity), (saved) => {
      if (!saved || typeof saved.body !== "string") return;
      this.#draftRead = true;
      if (this.#joinSaved()) return;
      this.#bodyParts = draftBodyParts(saved);
      const attachments = this.#readDraftAttachments(saved);
      const savedSecrets = savedSecretsOf(saved);
      const attachmentsChanged = attachments !== this.#draft.attachments
        && JSON.stringify(attachments) !== JSON.stringify(this.#draft.attachments);
      const secretsChanged = secretsChangedBetween(savedSecrets, this.#draft.secrets);
      const viewingContext = draftContext(saved);
      const contextChanged = JSON.stringify(viewingContext) !== JSON.stringify(draftContext(this.#draft));
      const before = this.#draft;
      const reply = draftReply(saved);
      const replyChanged = !sameReply(reply, this.#draft.reply);
      if ([saved.body !== this.#draft.body, attachmentsChanged, secretsChanged, contextChanged, replyChanged].some(Boolean)) {
        this.#draft = {
          body: saved.body,
          attachments,
          secrets: savedSecrets,
          viewing_context: viewingContext,
          reply,
          revision: this.#draft.revision + 1,
          attachmentRevision: this.#draft.attachmentRevision + (attachmentsChanged ? 1 : 0),
        };
      }
      this.#paintJoinedDraft(saved, before);
      this.announce();
    }, { debounceMs: 180, store: conversationDraftStore, combine: combineDraftEdits });
    const writer = this.#cacheDraft;
    void writer.ready.catch(() => {}).then(() => {
      if (this.#cacheDraft !== writer) return;
      // Nothing was saved, or it could not be read: there is nothing to wait for.
      this.#draftRead = true;
      this.#endJoin();
    });
    void writer.ready.then(() => {
      if (!this.#repository.active || this.#cacheDraft !== writer) return;
      this.#draftReady = true;
      this.syncDurableOperations();
    }).catch(() => {});
  }

  #readDraftAttachments(saved) {
    const stored = Array.isArray(saved.attachments) ? saved.attachments : [];
    // A pending upload's persisted descriptor has no Promise or preview.
    // Keep the live entry while the same controller owns it.
    const current = this.#draft.attachments;
    const ownsLive = saved.owner === this.#draftOwner && JSON.stringify(storedAttachments(current)) === JSON.stringify(stored);
    const attachments = ownsLive ? current : retainLiveAttachments(stored,
      [...current, ...Array.from(this.#carriedFiles.values(), ({ file }) => file)]);
    this.#releaseCarriedFiles(saved.appliedDraftEdits?.[this.#draftOwner] || 0);
    return attachments;
  }

  get identity() {
    return publicIdentity(this.#identity);
  }

  get historyIdentity() {
    return this.#repository.historyIdentity(this.#identity.conversationId);
  }

  get history() {
    return this.#repository.history(this.#identity.conversationId, this.#identity);
  }

  get threadState() {
    return this.#threadState;
  }

  readDraft() {
    return draftSnapshot(this.#draft);
  }

  writeDraft({ body = this.#draft.body, attachments = this.#draft.attachments, secrets = this.#draft.secrets,
    viewing_context = this.#draft.viewing_context, reply = this.#draft.reply } = {}, selection) {
    this.#repository.assertActive();
    const before = this.#storedDraft();
    const beforeParts = this.#bodyParts;
    const replacesAttachments = ownsField(arguments[0], "attachments");
    const replacesSecrets = ownsField(arguments[0], "secrets");
    this.#draft = {
      body,
      attachments: this.#repository.cacheDrafts ? identifyDraftAttachments(attachments) : cloneAttachments(attachments),
      secrets: secretsForDraftWrite(this.#repository, replacesSecrets, secrets),
      viewing_context,
      reply: chatReplyQuote(reply),
      revision: this.#draft.revision + 1,
      attachmentRevision: this.#draft.attachmentRevision + (replacesAttachments ? 1 : 0),
    };
    this.#bodyParts = editDraftBody(beforeParts, body, text => this.#newBodyPart(text), selection);
    this.#repository.writeControllerState(this.#identity, { draft: this.#draft });
    this.#saveDraftEdit(before, beforeParts);
    if (!this.#repository.cacheDrafts) this.announce();
    return this.readDraft();
  }

  /** Put `words` after this conversation's draft. While its saved draft is
   *  still being read, they and everything written meanwhile stand in memory
   *  alone, and join the saved one when it arrives. */
  joinDraft(words) {
    if (this.#repository.cacheDrafts && !this.#draftRead) this.#joining = true;
    if (words) this.writeDraft({ body: joinBodies(this.#draft.body, words) });
    return this.readDraft();
  }

  /** Whether what is written is still waiting for the saved draft. */
  joiningDraft() {
    return this.#joining;
  }

  /** Hear once, before anyone else does, that the saved draft was put in front
   *  of what was written: the text until then, the text now, and whether both
   *  held files. Never called when there was nothing to join. */
  onceDraftJoined(listener) {
    if (this.#joining) this.#joinListeners.add(listener);
  }

  #joinSaved() {
    if (!this.#joining) return false;
    const waiting = hasDraftContent(this.#draft);
    this.#endJoin();
    return waiting;
  }

  /** Join at the store before showing inherited content from the old read. */
  #endJoin() {
    if (!this.#joining) return;
    this.#joining = false;
    if (hasDraftContent(this.#draft)) {
      const sequence = this.#queueDraftWrite({ join: this.#draftToJoin() });
      this.#joinPaint = { sequence, listeners: [...this.#joinListeners] };
    }
    this.#joinListeners.clear();
  }

  #paintJoinedDraft(saved, before) {
    const pending = this.#joinPaint;
    if (!pending || (saved.appliedDraftEdits?.[this.#draftOwner] || 0) < pending.sequence) return;
    this.#joinPaint = null;
    const bothHeldFiles = Boolean(before.attachments.length && this.#draft.attachments.length > before.attachments.length);
    for (const listener of pending.listeners) listener({ before: before.body, body: this.#draft.body, bothHeldFiles });
  }

  #newBodyPart(text) {
    const start = this.#bodyOffset;
    this.#bodyOffset += text.length;
    return { id: this.#draftOwner, start, text };
  }

  #draftToJoin() {
    const { attachments, secrets, viewing_context, reply } = this.#storedDraft();
    return { id: randomOperationId(), draft: { attachments, secrets, viewing_context, reply }, parts: this.#bodyParts };
  }

  #saveDraftEdit(before, beforeParts, immediate = false) {
    if (!this.#cacheDraft || this.#joining) return;
    const after = this.#storedDraft();
    if (beforeParts === this.#bodyParts && JSON.stringify(before) === JSON.stringify(after)) return;
    const edit = editConversationDraft(before, after, beforeParts, this.#bodyParts);
    this.#queueDraftWrite({ edit }, immediate);
  }

  #queueDraftWrite(change, immediate = false) {
    const sequence = ++this.#draftEditSequence;
    const value = { edits: [{ ...change, owner: this.#draftOwner, sequence }] };
    if (immediate) void this.#cacheDraft?.write(value, { includePending: true });
    else this.#cacheDraft?.schedule(value);
    return sequence;
  }

  #storedDraft() {
    return {
      body: this.#draft.body,
      attachments: storedAttachments(this.#draft.attachments),
      secrets: cloneSecrets(this.#draft.secrets),
      ...contextField(this.#draft),
      reply: draftReply(this.#draft),
      owner: this.#draftOwner,
    };
  }

  carryDraftTo(successor) {
    this.#draftSuccessor = successor;
    const carried = successor.#receiveGenerationDraft(this.#identity, this.#draft,
      this.#bodyParts.length ? this.#bodyParts : draftBodyParts(this.#draft));
    if (!this.#cacheDraft) return;
    if (!this.#draftRead || this.#carrying) {
      void Promise.resolve(this.#carrying).then(() => successor.carrySavedDraft(this.#identity)).catch(() => {});
      return;
    }
    const address = this.#repository.draftAddress(this.#identity);
    void this.#deleteCarriedDraft(address, readUiRecord(address), carried).catch(() => {});
  }

  async #deleteCarriedDraft(address, record, carried) {
    const [source, moved] = await Promise.all([record, carried]);
    if (source && moved) await deleteUiDraftsIfUnwritten([{ address, record: source }], () => this.#repository.active);
  }

  async carrySavedDraft(previous) {
    const address = this.#repository.draftAddress(previous);
    const record = await readUiRecord(address);
    if (!record || !this.#repository.active) return;
    const saved = record.value;
    const moved = await this.#receiveGenerationDraft(previous, saved, draftBodyParts(saved), true);
    await this.#deleteCarriedDraft(address, record, moved);
  }

  #receiveGenerationDraft(previous, source, parts, stored = false) {
    if (this.#draftSuccessor) {
      return this.#draftSuccessor.#receiveGenerationDraft(previous, source, parts, stored);
    }
    if (this.#draftRetired) return;
    const key = storedControllerKey(previous);
    const files = (source.attachments || []).map((attachment, index) => attachAgain({
      ...attachment, draftAttachmentId: attachment.draftAttachmentId || JSON.stringify([key, index]),
    }));
    const attachments = [...files, ...savedSecretsOf(source).map(placeholderOfStaged)];
    if (!parts.length && !attachments.length) return true;
    const join = { id: key, generation: true, clearMarker: this.#repository.clearMarkerAddress(previous), parts: generationDraftParts(parts, key),
      draft: { attachments: storedAttachments(attachments), secrets: [], viewing_context: draftContext(source) } };
    if (this.#cacheDraft) return this.#holdForCarry(this.#commitCarriedDraft(join, attachments));
    if (!stored) this.#paintCarriedDraft(join, attachments);
    return false;
  }

  /** The next repair can land while an earlier draft is still being saved here.
   *  It waits for that draft, and so does the store it is written to. */
  #holdForCarry(committing) {
    const carrying = Promise.allSettled([this.#carrying, committing]).then(() => {
      if (this.#carrying === carrying) this.#carrying = null;
    });
    this.#carrying = carrying;
    return committing;
  }

  async #commitCarriedDraft(join, attachments) {
    const sequence = this.#queueDraftWrite({ join }, true);
    for (const file of attachments.filter(file => file.file)) this.#carriedFiles.set(file.draftAttachmentId, { file, sequence });
    await this.#cacheDraft.flush();
    const record = await this.#readStoredDraft(this.#repository.draftAddress(this.#identity));
    return (record?.appliedDraftEdits?.[this.#draftOwner] || 0) >= sequence;
  }

  #releaseCarriedFiles(applied) {
    for (const [id, { sequence }] of this.#carriedFiles) if (sequence <= applied) this.#carriedFiles.delete(id);
  }

  #paintCarriedDraft(join, attachments) {
    const previousFiles = new Set(this.#draft.attachments.map(file => file.draftAttachmentId));
    const files = [...this.#draft.attachments, ...attachments.filter(file => !previousFiles.has(file.draftAttachmentId))];
    const parts = appendDraftBody(this.#bodyParts, join.parts, join.id);
    this.#updateMovedDraft(parts, { attachments: files, viewing_context: join.draft.viewing_context ?? this.#draft.viewing_context });
    this.announce();
  }

  #updateMovedDraft(parts, { attachments, viewing_context, secrets = this.#draft.secrets, reply = this.#draft.reply }) {
    this.#bodyParts = parts;
    const attachmentRevision = this.#draft.attachmentRevision + Number(JSON.stringify(storedAttachments(this.#draft.attachments)) !== JSON.stringify(storedAttachments(attachments)));
    this.#draft = { ...this.#draft, body: parts.map(part => part.text).join(""), attachments, viewing_context, secrets, reply,
      revision: this.#draft.revision + 1, attachmentRevision };
    this.#repository.writeControllerState(this.#identity, { draft: this.#draft });
  }

  readAttachments() {
    return cloneAttachments(this.#draft.attachments);
  }

  writeAttachments(attachments) {
    return this.writeDraft({ attachments });
  }

  secretDraft() {
    return Object.freeze({
      read: () => this.readDraft().secrets,
      write: (secrets) => this.writeDraft({ secrets }).secrets,
    });
  }

  bindDraft() {
    let expectedAttachmentRevision = this.#draft.attachmentRevision;
    return Object.freeze({
      readDraft: () => this.readDraft().body,
      writeDraft: (body) => this.writeDraft({ body }),
      writeDraftInput: (body, selection) => this.writeDraft({ body }, selection),
      // A tray shows what it reads, so it may write over that. Files that
      // arrive after its last read, such as another tab's, are not its to replace.
      readAttachments: () => {
        expectedAttachmentRevision = this.#draft.attachmentRevision;
        return this.readAttachments();
      },
      writeAttachments: (attachments) => {
        if (this.#draft.attachmentRevision !== expectedAttachmentRevision) return false;
        this.writeAttachments(attachments);
        expectedAttachmentRevision = this.#draft.attachmentRevision;
        return true;
      },
    });
  }

  /** The composer's view of what a send would carry. A surface that can show
   * a conversation over another page gives `share`, and nothing is offered
   * while that says the page is not the conversation's. */
  bindDraftContext(current, { share = null } = {}) {
    const offered = () => this.#draft.viewing_context ?? current.snapshot();
    const snapshot = share ? () => (share().shared ? offered() : undefined) : offered;
    const removeMany = (indices) => {
      const restored = this.#draft.viewing_context;
      if (!restored) return current.removeMany(indices);
      const items = restored.items.filter((_, index) => !indices.includes(index));
      this.writeDraft({ viewing_context: { ...restored, items } });
    };
    return {
      ...(share ? { share } : {}),
      snapshot,
      remove: (index) => removeMany([index]),
      removeMany,
      subscribe: (paint) => {
        const update = () => paint(snapshot());
        const unwatchContext = current.subscribe(update);
        const unwatchDraft = this.subscribe(update);
        return () => { unwatchContext(); unwatchDraft(); };
      },
    };
  }

  #contextualizeDraftMessage(message, shareContext) {
    if (!shareContext) return withoutViewingContext(message);
    const restored = this.#draft.viewing_context;
    if (!restored || message.option_reply) return this.#repository.contextualize(message);
    return this.#repository.contextualize({ ...message, viewing_context: restored }, null);
  }

  /** What leaves with a message, frozen, beside the secrets staged on it. A
   * standalone message takes none: they belong to the words left behind. */
  #captureMessage(message, { shareContext, standalone, preserveDraft }) {
    const staged = standalone || preserveDraft ? [] : safeSecrets(message.secrets || this.#draft.secrets);
    const secrets = this.#repository.secretAttachments() === true ? { secret_ids: staged.map((secret) => secret.secret_id) } : {};
    const reply = this.#bound && !message.option_reply ? draftReply(this.#draft) : null;
    const outgoing = { ...message, ...secrets, ...(reply ? { reply_to: reply } : {}) };
    return { staged, captured: messageSnapshot(this.#contextualizeDraftMessage(outgoing, shareContext)) };
  }

  /** The message took the draft with it, except that a standalone one leaves
   * the words, their secrets and their context where they are. */
  #clearSentDraft(standalone) {
    const before = this.#storedDraft();
    const beforeParts = this.#bodyParts;
    this.#draft = {
      ...draftAfterSend(this.#draft, standalone),
      revision: this.#draft.revision + 1,
      attachmentRevision: this.#draft.attachmentRevision + 1,
    };
    if (!standalone) this.#bodyParts = [];
    this.#repository.writeControllerState(this.#identity, { draft: this.#draft });
    this.#saveDraftEdit(before, beforeParts, true);
  }

  /** `shareContext: false` sends the message with no viewing context at all:
   * not the page's, not a restored draft's, not one the caller stamped.
   * `standalone` sends a message that is not the draft's words, such as a
   * recording: it takes the files and reply selection while the words stay. */
  captureSubmission(message = this.#draft, { shareContext = true, standalone = false, agentRunning = false, stageDraft = false, preserveDraft = false } = {}) {
    const durable = this.#repository.usesWriteOperations("thread.post");
    const keepsDraft = this.#preservesDraft(message, preserveDraft);
    const waitsForStaging = stageDraft && !durable && !keepsDraft;
    this.#assertCanCapturePost(waitsForStaging);
    const operationId = this.#repository.createOperationId();
    const { staged, captured } = this.#captureMessage(message, { shareContext, standalone, preserveDraft: keepsDraft });
    const originalDraft = { ...draftSnapshot(this.#draft), body: captured.body, attachments: captured.attachments, secrets: staged };
    const call = this.#repository.currentCall();
    const draftClear = this.#prepareDraftClear({ waitsForStaging, preserveDraft: keepsDraft, standalone });
    const submission = Object.freeze({
      operationId,
      address: publicIdentity(this.#identity),
      choiceRevision: this.#choices.read().revision,
      message: captured,
      originalDraft: Object.freeze(originalDraft),
      clearedDraftRevision: this.#draft.revision,
      standalone,
      agentRunning,
      scopeEpoch: this.#repository.epoch,
      threadPostOperations: this.#repository.threadPostOperations(),
      call,
      durable,
      waitsForStaging,
      preserveDraft: keepsDraft,
      draftClear,
    });
    this.#operations.set(operationId, { submission, status: "sending", error: "" });
    this.announce();
    return submission;
  }

  #preservesDraft(message, preserveDraft) {
    return preserveDraft || Boolean(message.option_reply && this.#draft.reply);
  }

  #assertCanCapturePost(waitsForStaging) {
    this.#repository.assertActive();
    if (!waitsForStaging && !this.#repository.isCurrentConversation(this.#identity)) throw new Error("Conversation was cleared");
    assertAddress(this.#identity);
  }

  #prepareDraftClear({ waitsForStaging, preserveDraft, standalone }) {
    if (preserveDraft) return null;
    if (!waitsForStaging) {
      this.#clearSentDraft(standalone);
      return null;
    }
    const before = this.#storedDraft();
    return editConversationDraft(before, draftAfterSend(before, standalone),
      this.#bodyParts, standalone ? this.#bodyParts : []);
  }

  finishStagingDraft(submission) {
    if (!submission.waitsForStaging) return submission;
    if (this.#draftSuccessor || this.#draft.revision !== submission.clearedDraftRevision) {
      this.#applyStagedDraftClear(submission.draftClear);
      return { ...submission, standalone: true };
    }
    this.#clearSentDraft(submission.standalone);
    return { ...submission, clearedDraftRevision: this.#draft.revision };
  }

  #applyStagedDraftClear(edit) {
    if (this.#draftSuccessor) {
      const removed = generationDraftParts(edit.body.removed, storedControllerKey(this.#identity));
      this.#draftSuccessor.#applyStagedDraftClear({ ...edit, body: { ...edit.body, removed } });
      return;
    }
    if (this.#draftRetired) return;
    const bodyRanges = this.#bodyParts.map(({ id, start, text }) => ({ id, start, length: text.length }));
    const retained = applyDraftEdit({ ...this.#storedDraft(), bodyRanges }, edit);
    const attachments = retainLiveAttachments(retained.attachments, this.#draft.attachments);
    this.#updateMovedDraft(draftBodyParts(retained), { ...retained, attachments });
    this.#queueDraftWrite({ edit }, true);
    this.announce();
  }

  /** Capture a send whose agent does not exist yet. Its call, operation id,
   * creation choice, and provisional owner are fixed now; only the durable
   * triple made by agent.add may complete it later. */
  captureProvisionalSubmission(message = this.#draft, creationChoice = {}, { shareContext = true, standalone = false } = {}) {
    this.#repository.assertActive();
    if (this.#bound) throw new Error("Only an unresolved chat controller can capture a creation send");
    const operationId = this.#repository.createOperationId();
    const { staged, captured } = this.#captureMessage(message, { shareContext, standalone });
    const originalDraft = {
      ...draftSnapshot(this.#draft),
      body: captured.body,
      attachments: draftAttachmentsForMessage(captured.attachments),
      secrets: staged,
    };
    const call = this.#repository.currentCall();
    this.#clearSentDraft(standalone);
    const submission = Object.freeze({
      operationId,
      creationId: `creation:${operationId}`,
      provisionalDraftId: this.#identity.draftId,
      creationChoice: Object.freeze({ ...creationChoice }),
      message: captured,
      originalDraft: Object.freeze(originalDraft),
      clearedDraftRevision: this.#draft.revision,
      standalone,
      scopeEpoch: this.#repository.epoch,
      threadPostOperations: this.#repository.threadPostOperations(),
      call,
      durable: this.#repository.usesWriteOperations("thread.post"),
    });
    this.#operations.set(operationId, { submission, status: "creating", error: "" });
    this.announce();
    return submission;
  }

  addressSubmission(submission, call = submission.call) {
    this.#repository.assertSubmissionActive(submission);
    assertAddress(this.#identity);
    if (submission.provisionalDraftId !== this.#identity.draftId && this.#identity.draftId) {
      throw new Error("Creation submission belongs to a different provisional draft");
    }
    return Object.freeze({
      ...submission,
      address: publicIdentity(this.#identity),
      choiceRevision: this.#choices.read().revision,
      call,
    });
  }

  async post(submission, extra = {}) {
    this.#repository.assertSubmissionActive(submission);
    return this.postWithCall(submission.call, submission, extra);
  }

  sendInOrder(submission, send, { staged = false } = {}) {
    const tracked = this.#operations.get(submission.operationId);
    if (tracked) tracked.local = true;
    this.#localPostIds.add(submission.operationId);
    return this.#serializePosts(() => {
      // A newly staged post validates the exact claimed generation at retry().
      // Its incoming composer identity may have lagged the local cache.
      if (!staged) this.#repository.assertSubmissionActive(submission);
      return send();
    }).finally(() => this.#localPostIds.delete(submission.operationId));
  }

  #serializePosts(send) {
    const posted = this.#postTail.then(() => {
      this.#repository.assertActive();
      return send();
    });
    this.#postTail = posted.catch(() => {});
    return posted;
  }

  resumeCachedPosts(beforeOperationId, persisted) {
    const address = this.#repository.postCacheAddress(this.identity);
    if (!address || !this.#repository.hasGreeting()) return Promise.resolve();
    return this.#serializePosts(async () => {
      if (persisted && !await persisted) return;
      const rows = await this.#readLocalPosts(address);
      for (const row of rows) {
        if (row.operation_id === beforeOperationId) break;
        if (this.#localPostIds.has(row.operation_id)) continue;
        if (resumableLocalPost(row)) await this.#recoverCachedPost(address, row.operation_id, resumableLocalPost);
        if (needsLegacyPostCheck(row)) await this.#checkOldPost(address, row);
      }
      void prunePendingPostOwner(address).catch(() => {});
    });
  }

  retryCachedPost(operationId) {
    const address = this.#repository.postCacheAddress(this.identity);
    // One press is one send. A second waits for nothing: the row it was made
    // on is already on its way.
    if (!address || this.#localPostIds.has(operationId)) return Promise.resolve();
    this.#localPostIds.add(operationId);
    return this.#restartCachedPost(address, operationId).finally(() => this.#localPostIds.delete(operationId));
  }

  /** The row becomes a fresh send at once, under the lock Edit and Dismiss
   *  hold so neither can take a message already on its way. Its place in the
   *  queue is taken on the press, before that write lands: a message sent in
   *  the meantime goes after it. */
  #restartCachedPost(address, operationId) {
    const restarted = withFailedPostWrite(address, () => restartUndeliveredPost(address, operationId), operationId);
    // The queue may refuse the send before it awaits the write.
    void restarted.catch(() => {});
    return this.#serializePosts(async () => {
      const issue = await restarted;
      const eligible = issue ? (row) => row.delivery_status === "sending" : () => false;
      return this.#recoverCachedPost(address, operationId, eligible, issue !== "failed");
    });
  }

  #recoverCachedPost(address, operationId, eligible, uncertain) {
    if (!address) return;
    // A reconnect may have captured this operation before Edit or Cancel ran.
    // Re-read it under the same lock as dismissal before retrying transport.
    return withFailedPostWrite(address, async () => {
      const row = (await this.#readLocalPosts(address)).find((item) => item.operation_id === operationId);
      if (!row) return;
      if (row.legacy_post === "check") return this.#checkOldPost(address, row);
      if (eligible(row)) await this.#sendCachedPost(address, row, uncertain);
    }, operationId);
  }

  async #readLocalPosts(address) {
    return (await this.#readCachedPosts(address)).filter((row) => row?.provisional && row.operation_id && row.sequence == null);
  }

  async #readCachedPosts(address) {
    if (!address) return [];
    const window = (await readCanonicalCached(address))?.value;
    if (window?.thread_id && window.thread_id !== address.threadId) return [];
    return (window?.items || []).filter((item) => item.type === "message").map(({ data }) => data);
  }

  #cachedSubmission(row, localPost = {}) {
    return {
      operationId: row.operation_id, address: localPost.address || this.identity,
      choiceRevision: localPost.choiceRevision, message: messageSnapshot(localPost.message),
      cachedPost: Boolean(row.local_post),
      scopeEpoch: this.#repository.epoch, call: this.#repository.currentCall(),
      threadPostOperations: this.#repository.threadPostOperations(),
    };
  }

  async #sendCachedPost(address, row, uncertain = row.delivery_status !== "failed") {
    let localPost = row.local_post;
    this.#repository.assertSubmissionActive(this.#cachedSubmission(row, localPost));
    const attempted = localPost.attempted;
    if (!attempted) localPost = await claimPendingPost(address, row.operation_id);
    if (!localPost) return;
    const submission = this.#cachedSubmission(row, localPost);
    const settle = (posted) => settleProvisional(address, submission, posted);
    try {
      if (attempted) await retryPreparedPost(this, submission, settle, uncertain);
      else await deliverPreparedPost(this, submission, settle);
    } catch {
      await settle({ localStatus: "failed", retryable: false, legacy: "restore" });
    }
  }

  async #checkOldPost(address, row) {
    const submission = this.#cachedSubmission(row);
    if (!submission.threadPostOperations) return settleProvisional(address, submission, { localStatus: "uncertain" });
    let receipt;
    try {
      receipt = await this.lookupPost(submission);
    } catch {
      return settleProvisional(address, submission, { localStatus: "uncertain", legacy: "check" });
    }
    return settleProvisional(address, submission, receipt || { localStatus: "failed", legacy: "restore" });
  }

  canReply() {
    return this.#bound && this.#repository.threadReplies();
  }

  canDismissFailed() {
    return Boolean(this.#identity.threadId) && this.#repository.dismissFailed();
  }

  async resolveFailedPost(request) {
    const address = this.#repository.postCacheAddress(this.identity);
    if (!address) return false;
    const resolve = () => this.#resolveFailedPost(address, request);
    return withFailedPostWrite(address, () => request.sequence == null
      ? withFailedPostWrite(address, resolve, request.operationId) : resolve());
  }

  async #resolveFailedPost(address, { operationId, sequence, edit }) {
    if (!this.#repository.active || !this.#repository.isCurrentConversation(this.identity)) return false;
    const row = await this.#findPost(address, { operationId, sequence });
    if (edit && isRecoverableRecording(row)) return this.#copyRecordingToDraft(row);
    if (!this.#canResolve(row, sequence)) return false;
    if (edit) await this.#restoreFailedDraft(row);
    const removed = sequence == null ? await removeFailedPost(address, operationId) : await this.#dismissStoredPost(address, sequence);
    if (removed) this.forgetLocalPost({ operationId: row.operation_id });
    return removed;
  }

  async #findPost(address, { operationId, sequence }) {
    return sequence == null
      ? (await this.#readLocalPosts(address)).find((post) => post.operation_id === operationId)
      : (await this.#readCachedPosts(address)).find((post) => post.sequence === sequence);
  }

  #canResolve(row, sequence) {
    return isUndeliveredPost(row) && (sequence == null || this.canDismissFailed());
  }

  /// The message stays: the agent may have had it, so only the reader's own
  /// Send says it again.
  async #copyRecordingToDraft(row) {
    await this.#restoreFailedDraft(row);
    return true;
  }

  async #dismissStoredPost(address, sequence) {
    const { entityId, agentId, conversationId, threadId } = this.identity;
    const receipt = await this.#repository.currentCall()("thread.dismiss_failed", {
      entity_id: entityId, agent_id: agentId, conversation_id: conversationId, thread_id: threadId, sequence,
    });
    if (receipt?.thread_id !== threadId || !isDismissedPost(receipt.item || {}) || receipt.item.data.sequence !== sequence) {
      throw new Error("The bridge returned a different message dismissal");
    }
    if (!this.#repository.active || !this.#repository.isCurrentConversation(this.identity)) return false;
    if (!await cacheDismissedPost(address, receipt.item)) throw new Error("Could not update the cached conversation");
    return true;
  }

  async #restoreFailedDraft(row) {
    await this.#cacheDraft?.ready;
    await this.#cacheDraft?.flush();
    const address = this.#repository.draftAddress(this.identity);
    const held = await this.#readStoredDraft(address);
    const restored = {
      body: row.body || "",
      attachments: attachmentsOfFailedRow(row),
      viewing_context: row.viewing_context || null,
      reply: row.retired_post_thread_id ? null : chatReplyQuote(row.reply_to),
    };
    if (this.#alreadyRestoredFailedDraft(row, restored, held)) return;
    if (hasDraftContent(this.#draft) || hasDraftContent(held)) {
      throw new Error("Send or clear the current draft before editing this message");
    }
    this.writeDraft(restored);
    // Finish saving the replacement before removing the only copy in the outbox.
    await this.#commitFailedDraft(address);
  }

  #alreadyRestoredFailedDraft(row, restored, held) {
    return row.sequence != null && hasDraftContent(restored) && matchesFailedDraft(this.#draft, restored)
      && (!this.#cacheDraft || matchesFailedDraft(held, restored));
  }

  async #readStoredDraft(address) {
    return this.#cacheDraft ? (await readUiRecord(address))?.value : null;
  }

  async #commitFailedDraft(address) {
    if (!this.#cacheDraft) return;
    await this.#cacheDraft.flush();
    if ((await this.#readStoredDraft(address))?.owner !== this.#draftOwner) {
      throw new Error("Could not save the failed message to the draft");
    }
  }

  preserveLostPostEdit(operationId, body) {
    const row = this.history.threadCache.readWindow()?.items.find(({ data }) => data?.operation_id === operationId)?.data;
    const reply = row?.retired_post_thread_id ? null : chatReplyQuote(row?.reply_to);
    this.#threadState.rememberLostPostEdit(operationId, { body, reply });
    this.copyLostPostEditToDraft(operationId);
  }

  copyLostPostEditToDraft(operationId) {
    const edit = this.#threadState.lostPostEdit(operationId);
    if (!edit?.body || !this.#draftReady || hasDraftContent(this.#draft)) return false;
    this.writeDraft(edit);
    this.#threadState.rememberLostPostEdit(operationId, { body: "" });
    return true;
  }

  retainLocalRetry(submission, error, retry, status = "uncertain") {
    this.#repository.assertSubmissionActive(submission);
    this.#operations.set(submission.operationId, {
      submission, status, error: error?.message || "Could not confirm delivery", retry,
      local: true, inlineRecovery: submission.cachedPost,
    });
    this.announce();
  }

  forgetLocalPost(submission) {
    this.#operations.delete(submission.operationId);
    this.announce();
  }

  async lookupPost(submission) {
    try {
      return await this.operationStatus(submission);
    } catch (error) {
      if (neverReachedTheBridge(error)) return null;
      throw error;
    }
  }

  #postLedger(submission) {
    return this.#repository.hasGreeting() ? this.#repository.threadPostOperations() : submission.threadPostOperations;
  }

  hasPostLedger(submission) {
    return Boolean(this.#postLedger(submission));
  }

  async retry(submission, extra = {}) {
    this.#repository.assertSubmissionActive(submission);
    return this.postWithCall(this.#repository.currentCall(), submission, extra);
  }

  async postWithCall(call, submission, extra) {
    const { entityId, agentId, conversationId, threadId } = submission.address;
    const tracked = this.#operations.get(submission.operationId);
    if (tracked) tracked.extra = { ...extra };
    let receipt;
    try {
      const stagedIds = submissionSecretIds(submission);
      const send = (selectedCall = call) => {
        const message = { ...submission.message };
        if (stagedIds.length) message.secret_ids = stagedIds;
        else delete message.secret_ids;
        const params = {
          ...message,
          ...extra,
          entity_id: entityId,
          agent_id: agentId,
          conversation_id: conversationId,
          ...(threadId ? { thread_id: threadId } : {}),
          choice_revision: submission.choiceRevision,
          operation_id: submission.operationId,
          ...(message.reply_to ? { reply_to: message.reply_to.message_id } : {}),
        };
        return selectedCall("thread.post", params, {
          operationId: submission.operationId,
          owner: { kind: "chat", ...submission.address },
          draft: storedMessageDraft(submission, message),
        });
      };
      receipt = await this.#repository.dispatchPost({
        hasSecrets: stagedIds.length > 0,
        supported: this.#repository.secretDispatchSupported() === true,
        hasReply: Boolean(submission.message.reply_to),
        replySupported: this.#repository.replyDispatchSupported(),
        send,
      });
    } catch (error) {
      this.recordOperationFailure(submission, error);
      throw error;
    }
    this.#repository.assertSubmissionActive(submission);
    try {
      const validated = validatePostReceipt(receipt, submission);
      this.#repository.clearSentSelection(submission.message.viewing_context);
      if (receipt.operation_error) {
        this.#operations.set(submission.operationId, {
          submission,
          status: "execution_error",
          deliveryUncertain: receipt.operation_status === "uncertain",
          error: receipt.operation_error,
        });
      } else if (receipt.operation_status === "uncertain") {
        this.#operations.set(submission.operationId, { submission, status: "uncertain", error: "" });
      } else {
        this.#operations.delete(submission.operationId);
      }
      this.announce();
      return validated;
    } catch (error) {
      error.uncertain = true;
      this.recordOperationFailure(submission, error);
      throw error;
    }
  }

  recordOperationFailure(submission, error) {
    const previous = this.#operations.get(submission.operationId);
    this.#operations.set(submission.operationId, {
      ...previous,
      submission,
      status: deliveryMayHaveStarted(error) ? "uncertain" : "rejected",
      error: error?.message || String(error),
    });
    this.announce();
  }

  markOperationKind(submission, kind) {
    const operation = this.#operations.get(submission.operationId);
    if (!operation) throw new Error("Unknown chat operation");
    this.#operations.set(submission.operationId, { ...operation, kind });
  }

  clearOperationKind(submission) {
    const operation = this.#operations.get(submission.operationId);
    if (!operation) return;
    this.#operations.set(submission.operationId, { ...operation, kind: "message" });
  }

  writeOperation(submission) {
    return this.#repository.writeOperationsFor(submission.address || this.#identity)
      .find((operation) => operation.operationId === submission.operationId);
  }

  isDurableSubmission(submission) {
    return Boolean(this.writeOperation(submission));
  }

  async operationStatus(submission) {
    this.#repository.assertSubmissionActive(submission);
    if (this.isDurableSubmission(submission)) return this.#repository.checkWriteOperation(submission.operationId);
    const ledger = this.#postLedger(submission);
    if (!ledger) throw new Error("Operation status is unavailable on this bridge");
    const status = await this.#repository.currentCall()(ledger.statusMethod, {
      entity_id: submission.address.entityId,
      agent_id: submission.address.agentId,
      operation_id: submission.operationId,
    });
    this.#repository.assertSubmissionActive(submission);
    validateStatusReceipt(status, submission);
    const operationStatus = status.status;
    if (status.operation_error) {
      this.#operations.set(submission.operationId, {
        submission,
        status: "execution_error",
        deliveryUncertain: operationStatus === "uncertain",
        error: status.operation_error,
      });
    } else if (operationStatus === "uncertain") {
      this.#operations.set(submission.operationId, { submission, status: operationStatus, error: "" });
    } else {
      this.#operations.delete(submission.operationId);
    }
    this.announce();
    return status;
  }

  async reconcileUncertain() {
    const uncertain = this.#uncertainPosts();
    return Promise.allSettled(uncertain.map((operation) => this.operationStatus(operation.submission)));
  }

  /** The posts this conversation is unsure about, oldest first — insertion
   *  order is submission order, which is the order they have to be settled in. */
  #uncertainPosts() {
    return [...this.#operations.values()].filter((operation) =>
      operation.status === "uncertain" && !operation.local && !this.isDurableSubmission(operation.submission) && operation.submission.threadPostOperations,
    );
  }

  /**
   * Settle every uncertain post in this conversation, without a press (#30).
   *
   * One at a time and in submission order: the answers are not independent —
   * re-sending the second message of a pair before the first would land them
   * out of order in the transcript, and a conversation is a sequence.
   *
   * Each answer is a resolution rather than a throw. A post that cannot be
   * settled now stays uncertain and is tried again on the next reconnect, and
   * it does not take the posts behind it down with it.
   */
  async resolveUncertain() {
    const resolved = [];
    for (const operation of this.#uncertainPosts()) {
      resolved.push(await this.#resolveOne(operation));
    }
    return resolved;
  }

  async #resolveOne(operation) {
    const { operationId } = operation.submission;
    try {
      const status = await this.operationStatus(operation.submission);
      // The bridge has it. "uncertain" there is the bridge's own doubt about
      // whether the provider took the turn, which a re-send would answer by
      // writing the message twice — so it stays as it is and keeps its button.
      return status.status === "uncertain"
        ? resolution(operationId, "uncertain-at-bridge")
        : resolution(operationId, "landed", { status: status.status });
    } catch (error) {
      if (!neverReachedTheBridge(error)) return resolution(operationId, "unresolved", { error: error?.message || "" });
      return this.#resendOnce(operation);
    }
  }

  /** The post never arrived, so send it again — once. A re-send that dies on
   *  the wire leaves the post uncertain, and a second automatic attempt every
   *  time the device reconnects is a message the reader never asked to send
   *  four times. After one, it is theirs to retry. */
  async #resendOnce(operation) {
    const { operationId } = operation.submission;
    if (this.#resent.has(operationId)) return resolution(operationId, "given-up");
    this.#resent.add(operationId);
    try {
      await this.retry(operation.submission, operation.extra || {});
      return resolution(operationId, "resent");
    } catch (error) {
      return resolution(operationId, "resend-failed", { error: error?.message || "" });
    }
  }

  recoveries() {
    const durable = this.#durableRecoveries();
    const durableIds = new Set(this.#repository.writeOperationsFor(this.#identity).map((operation) => operation.operationId));
    const local = [...this.#operations.values()]
      .filter((operation) => !durableIds.has(operation.submission.operationId))
      .filter((operation) => !operation.inlineRecovery)
      .filter((operation) => ["uncertain", "rejected", "execution_error"].includes(operation.status))
      .map((operation) => ({
        operationId: operation.submission.operationId,
        status: operation.status,
        error: operation.error,
        deliveryUncertain: operation.deliveryUncertain === true,
        recordingWhileRunning: Boolean(operation.submission.standalone && operation.submission.agentRunning),
        kind: operation.kind || "message",
        body: operation.submission.message?.body || "",
        attachmentCount: operation.submission.message?.attachments?.length || 0,
        retryPost: Boolean(operation.retry),
        canRetry: canRetryLocalPost(operation),
      }));
    return [...durable, ...local].map((recovery) => ({
      ...recovery,
      retrying: this.#retryingRecoveries.has(recovery.operationId),
    }));
  }

  async retryOperation(operationId, { retryCreation, beforeRetry } = {}) {
    if (this.#retryingRecoveries.has(operationId)) return;
    this.#retryingRecoveries.add(operationId);
    try {
      this.announce();
      if (beforeRetry) await beforeRetry();
      const durable = this.#durableRecoveries().find((row) => row.operationId === operationId);
      if (durable) return await this.#retryDurable(durable);
      return await this.#retryLegacyOperation(operationId, retryCreation);
    } finally {
      this.#retryingRecoveries.delete(operationId);
      this.announce();
    }
  }

  async #retryLegacyOperation(operationId, retryCreation) {
    const operation = this.#operations.get(operationId);
    if (!operation) throw new Error("Unknown chat operation");
    if (operation.retry) return operation.retry();
    if (operation.kind === "creation") {
      if (!retryCreation) throw new Error("Agent creation retry is unavailable in this view");
      return retryCreation(operation.submission);
    }
    if (operation.status === "uncertain" && operation.submission.threadPostOperations) {
      return this.operationStatus(operation.submission);
    }
    if (operation.status === "uncertain" && !operation.submission.threadPostOperations) {
      throw new Error("This bridge cannot safely retry an uncertain message");
    }
    const receipt = await this.retry(operation.submission, operation.extra || {});
    this.#failures = this.#failures.filter((failure) => failure.operationId !== operationId);
    this.announce();
    return receipt;
  }

  #durableRecoveries() {
    return this.#repository.writeOperationsFor(this.#identity).filter(durableFailure).map(durableRecovery);
  }

  syncDurableOperations() {
    if (!this.#draftReady) return;
    const hasOperations = this.#repository.writeOperationsFor(this.#identity).length > 0;
    if (!hasOperations && !this.#hadDurableOperations) return;
    this.#hadDurableOperations = hasOperations;
    for (const recovery of this.#durableRecoveries()) this.#restoreDurableFailure(recovery);
    this.announce();
  }

  #restoreDurableFailure(recovery) {
    if (recovery.status !== "rejected" || this.#restoredDurableFailures.has(recovery.operationId)) return;
    this.#restoredDurableFailures.add(recovery.operationId);
    if (!holdsUserContent(this.#draft)) {
      const draft = {
        body: recovery.body,
        attachments: recovery.operation.draft?.attachments || [],
        secrets: recovery.operation.draft?.secrets || [],
        reply: durableDraftReply(recovery.operation.draft),
      };
      if (!this.#cacheDraft) this.writeDraft(draft);
      else {
        const join = rejectedDraftJoin(recovery.operationId, { ...draft, attachments: draftAttachmentsForMessage(draft.attachments) });
        this.#queueDraftWrite({ join }, true);
      }
    }
  }

  async #retryDurable(recovery) {
    if (recovery.status === "uncertain") return this.#repository.checkWriteOperation(recovery.operationId);
    const operation = recovery.operation;
    const draft = operation.draft || {};
    const submission = Object.freeze({
      operationId: this.#repository.createOperationId(),
      address: publicIdentity(this.#identity),
      choiceRevision: this.#choices.read().revision,
      message: messageSnapshot(draft.message || {
        body: draft.body, attachments: (draft.attachments || []).map((entry) => entry.descriptor || entry), reply_to: durableDraftReply(draft),
      }),
      scopeEpoch: this.#repository.epoch,
      threadPostOperations: this.#repository.threadPostOperations(),
      call: this.#repository.currentCall(),
      durable: true,
    });
    const draftRevision = this.#draft.revision;
    const result = await this.post(submission);
    if (this.#draft.revision === draftRevision && holdsOnly(this.#draft, draft)) {
      this.writeDraft(EMPTY_DRAFT);
    }
    await this.dismissOperation(recovery.operationId);
    return result;
  }

  dismissOperation(operationId) {
    return this.#repository.dismissWriteOperation(operationId);
  }

  restoreRejected(submission, error) {
    if (!this.#repository.active || !this.#repository.isCurrentConversation(submission.address)) return "retired";
    this.#repository.assertSubmissionActive(submission);
    if (submission.standalone || submission.preserveDraft || this.#draft.revision !== submission.clearedDraftRevision) {
      this.#retainRejectedDraft(submission, error);
      return "retained";
    }
    this.#operations.delete(submission.operationId);
    const original = submission.originalDraft;
    const join = rejectedDraftJoin(submission.operationId, {
      body: original.body, attachments: draftAttachmentsForMessage(original.attachments), secrets: cloneSecrets(original.secrets),
      viewing_context: draftContext(original),
      reply: draftReply(original),
    });
    this.#draft = {
      ...join.draft,
      body: original.body,
      attachments: this.#cacheDraft ? join.draft.attachments : cloneAttachments(original.attachments),
      revision: this.#draft.revision + 1,
      attachmentRevision: this.#draft.attachmentRevision + 1,
    };
    this.#bodyParts = join.parts;
    this.#repository.writeControllerState(this.#identity, { draft: this.#draft });
    this.#queueDraftWrite({ join }, true);
    this.announce();
    return "restored";
  }

  #retainRejectedDraft(submission, error) {
    const reason = error?.message || String(error);
    this.#failures.push(Object.freeze({
      operationId: submission.operationId,
      address: submission.address,
      choiceRevision: submission.choiceRevision,
      message: submission.message,
      error: reason,
    }));
    const operation = this.#operations.get(submission.operationId);
    if (operation?.status === "creating" || operation?.kind === "creation") {
      this.#operations.set(submission.operationId, { ...operation, status: "rejected", kind: "creation", error: reason });
    }
    this.announce();
  }

  retryableFailures() {
    return [...this.#failures];
  }

  choice() {
    return this.#choices.read();
  }

  absorbAgent(agent = {}) {
    return this.#choices.absorb(agent);
  }

  requestChoice(next) {
    return this.#choices.request(next);
  }

  setProvisionalChoice(next) {
    if (!this.#identity.draftId) throw new Error("Only a provisional chat controller owns a creation choice");
    return this.#choices.setProvisional(next);
  }

  acknowledgeChoice(intent, answer) {
    return this.#choices.acknowledge(intent, answer);
  }

  chooseModel(next) {
    return this.#choices.choose(next);
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  announce() {
    for (const listener of [...this.#listeners]) listener(this);
  }

  announceCapabilityChange() {
    const writer = this.#cacheDraft;
    if (!writer) { this.announce(); return; }
    // Capability hydration may finish while a typed draft is still in the
    // debounce queue. Preserve the draft-cache contract: no controller
    // announcement may expose that edit before its write can be read back.
    void (async () => {
      while (this.#repository.active && this.#cacheDraft === writer) {
        const revision = this.#draft.revision;
        await writer.flush();
        if (!this.#repository.active || this.#cacheDraft !== writer) return;
        // An edit can enter the debounce queue while the prior flush waits on
        // IndexedDB. Drain again until the revision being announced is the
        // same revision whose writer has settled and read back.
        if (this.#draft.revision !== revision) continue;
        this.announce();
        return;
      }
    })().catch(() => {});
  }

  dispose({ discardDraft = false } = {}) {
    this.#releaseDraftCache({ discardDraft });
    this.#carriedFiles.clear();
    if (discardDraft) {
      this.#draftRetired = true;
      this.#draft = {
        ...EMPTY_DRAFT,
        attachments: [],
        secrets: [],
        revision: this.#draft.revision + 1,
        attachmentRevision: this.#draft.attachmentRevision + 1,
      };
      this.#operations.clear();
      this.#failures = [];
    }
    this.#listeners.clear();
    this.#joinListeners.clear();
  }

  /** Words still waiting for the saved draft leave with it, once it is read. */
  #releaseDraftCache({ discardDraft }) {
    const writer = this.#cacheDraft;
    if (this.#draftSuccessor && this.#carrying) {
      void this.#carrying.then(() => writer.dispose({ flushPending: false }));
      return;
    }
    if (this.#joining && !discardDraft) {
      void writer.ready.catch(() => {}).then(() => {
        this.#endJoin();
        writer.dispose();
      });
      return;
    }
    this.#joining = false;
    writer?.dispose({ flushPending: !discardDraft });
  }

  belongsTo(repository) {
    return this.#repository === repository;
  }

  isBound() {
    return this.#bound;
  }

  bindIdentity(identity) {
    const previous = this.#identity;
    this.#cacheDraft?.dispose();
    this.#identity = { ...identity, draftId: this.#identity.draftId };
    this.#bound = true;
    this.#repository.moveControllerState(previous, this.#identity);
    this.#startDraftCache();
    if (!this.#joining && hasDraftContent(this.#draft)) this.#queueDraftWrite({ join: this.#draftToJoin() }, true);
  }

  adoptThreadState(threadState) {
    this.#threadState = threadState;
  }
}

export function createChatRepository({
  scope,
  call,
  createOperationId = randomOperationId,
  viewingContext = null,
  storage: providedStorage,
  writeOperations = null,
  dispatchPost,
} = {}) {
  if (typeof call !== "function") throw new Error("Chat repository requires an RPC call function");
  let active = true;
  let currentCall = call;
  const scopeKey = scopeKeyOf(scope);
  const storage = storageOrNull(providedStorage);
  const localState = readLocalState(storage, scopeKey);
  localState.controllers = recordOrEmpty(localState.controllers);
  localState.railViews = recordOrEmpty(localState.railViews);
  // Re-read before every mutation. Another tab may have written a different
  // conversation since this repository was created; a targeted update must
  // preserve that newer, unrelated state without making live UI cross-tab.
  const mutateStoredState = (mutate) => {
    const fresh = readLocalState(storage, scopeKey);
    fresh.controllers = recordOrEmpty(fresh.controllers);
    fresh.railViews = recordOrEmpty(fresh.railViews);
    mutate(fresh);
    writeLocalState(storage, scopeKey, fresh);
    localState.controllers = fresh.controllers;
    localState.railViews = fresh.railViews;
  };
  const controllers = new Map();
  const histories = new Map();
  const generations = new Map();
  const retiredGenerations = new Map();
  const generationRevisions = new Map();
  const localClears = new Set();
  const railViews = new Map();
  let provisionalSequence = 0;
  let epoch = 1;
  const retirementListeners = new Set();
  let threadPostOperations = null;
  let greeted = false;
  let messageContext = false;
  const notifySupport = () => { if (active) announceCapabilityChanges(controllers); };
  const dismissalSupport = createChatSupport(scope, "failed-post-support", notifySupport);
  const replySupport = createChatSupport(scope, "thread-reply-support", notifySupport);
  let liveThreadReplies = false;
  let secretAttachments = null;
  let liveSecretAttachments = null;
  const optimisticStore = createOptimisticStore();
  const stopWriteOperations = writeOperations?.subscribe(() => {
    if (active) for (const controller of controllers.values()) controller.syncDurableOperations();
  }) || (() => {});
  const stopThreadGenerations = scope?.deviceId ? subscribeCache({ deviceId: scope.deviceId }, (address) => {
    if (address.kind !== "thread" || !address.sub) return;
    void readCached(address).then((record) => {
      if (active && record?.value?.thread_id) repository.observeThreadGeneration(address.sub, record.value.thread_id, record.value.thread_generation_revision);
    });
  }) : () => {};
  hydrateSecretSupport(deviceIdOf(scope), () => unresolvedSecretSupport(active, secretAttachments), (attachments) => {
    secretAttachments = attachments;
    announceCapabilityChanges(controllers);
  });

  const identityAtCurrentGeneration = (identity) => {
    const current = generations.get(identity.conversationId);
    if (!current) return identity;
    const retired = retiredGenerations.get(identity.conversationId)?.has(identity.threadId);
    const revision = generationRevisions.get(identity.conversationId) || 0;
    const older = olderGeneration(identity.threadGenerationRevision, revision);
    if (identity.threadId && !retired && !older) return identity;
    return { ...identity, threadId: current, threadGenerationRevision: revision };
  };

  const obsoleteRepositoryGeneration = (conversationId, threadId, revision) => !threadId
    || generations.get(conversationId) === threadId || retiredGenerations.get(conversationId)?.has(threadId)
    || olderGeneration(revision, generationRevisions.get(conversationId));

  const rememberRetiredGeneration = (conversationId, current) => {
    if (!current) return;
    const retired = retiredGenerations.get(conversationId) || new Set();
    retired.add(current);
    retiredGenerations.set(conversationId, retired);
  };

  function retireController(key, controller) {
    const ownership = { deviceId: scope?.deviceId, ...controller.identity };
    optimisticStore.retireScopes((candidate) => candidate.startsWith(`${scopeKey}:thread:`)
      && (candidate.endsWith(`:${ownership.threadId}`) || candidate.endsWith(`:${ownership.agentId}`)));
    forgetConversationRevisionBodies(ownership);
    closeConversationAttachmentLightboxes(ownership);
    const oldKey = storedControllerKey(controller.identity);
    mutateStoredState((fresh) => { delete fresh.controllers[oldKey]; });
    controllers.delete(key);
  }

  function carryControllerDraft(controller, threadId, revision) {
    const previous = controller.identity;
    if (!localClears.has(storedControllerKey(previous))) {
      const { draftId: _draftId, ...identity } = previous;
      controller.carryDraftTo(repository.controller({ ...identity, threadId, threadGenerationRevision: revision },
        { recoverDraft: false }));
    }
    controller.dispose({ discardDraft: true });
  }

  async function recoverPreviousDraft(controller) {
    const identity = controller.identity;
    const address = repository.postCacheAddress(identity);
    if (!address || !identity.threadId || !repository.cacheDrafts) return;
    const previous = previousDraftIdentity(identity, (await readCanonicalCached(address))?.value);
    if (!previous || !active || !repository.isCurrentConversation(identity)) return;
    if (!localClears.has(storedControllerKey(previous))) await controller.carrySavedDraft(previous);
  }

  async function discoverCachedPostOwners() {
    if (!scope?.address) return;
    for (const { draftId: _draftId, ...owner } of await pendingPostOwners(scope.deviceId)) {
      if (!active) break;
      try { repository.controller(owner); }
      catch { /* A stale owner does not stop recovery of the other threads. */ }
    }
  }

  const repository = {
    cacheDrafts: providedStorage === undefined,
    postCacheAddress: (identity) => conversationRecordAddress(scope, identity),
    draftAddress(identity) {
      return uiAddress({
        deviceId: scope?.deviceId || "",
        entityId: identity.conversationId || identity.entityId || "",
        view: "chat",
        kind: "draft",
        sub: storedControllerKey(identity),
      });
    },
    /** Where every tab learns that the reader cleared this thread. */
    clearMarkerAddress(identity) {
      return uiAddress({ deviceId: scope?.deviceId || "", entityId: identity.conversationId, view: "chat",
        kind: "cleared-thread", sub: identity.threadId || storedControllerKey(identity) });
    },
    get epoch() {
      return epoch;
    },

    /** False once the scope is retired (`dispose`): nothing is minted or
     *  asked through it again, and a read that lands after is about nothing. */
    get active() {
      return active;
    },

    /** Hear this scope being retired, before its controllers are disposed: a
     *  surface built over it stops listening there, so nothing a controller
     *  or a retirement announces on its way out paints through a dead scope.
     *  Returns unsubscribe. */
    onRetired(listener) {
      retirementListeners.add(listener);
      return () => retirementListeners.delete(listener);
    },

    get scopeKey() {
      return scopeKey;
    },

    createOperationId,

    readControllerState(identity) {
      return recordOrEmpty(localState.controllers[storedControllerKey(identity)]);
    },

    writeControllerState(identity, patch) {
      const savedPatch = repository.cacheDrafts ? Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "draft")) : patch;
      if (!Object.keys(savedPatch).length) return;
      const key = storedControllerKey(identity);
      mutateStoredState((fresh) => {
        fresh.controllers[key] = { ...recordOrEmpty(fresh.controllers[key]), ...savedPatch };
      });
    },

    moveControllerState(previous, next) {
      const from = storedControllerKey(previous);
      const to = storedControllerKey(next);
      mutateStoredState((fresh) => {
        fresh.controllers[to] = {
          ...recordOrEmpty(fresh.controllers[from]),
          ...recordOrEmpty(fresh.controllers[to]),
        };
        if (from !== to) delete fresh.controllers[from];
      });
    },

    optimisticStore() {
      return optimisticStore;
    },

    assertActive() {
      if (!active) throw new Error("Chat repository scope is no longer active");
    },

    isCurrentConversation(address) {
      const generation = address && generations.get(address.conversationId);
      return !generation || address.threadId === generation;
    },

    assertSubmissionActive(submission) {
      repository.assertActive();
      if (submission.scopeEpoch !== epoch) throw new Error("Chat repository scope is no longer active");
      const address = submission.address;
      const generation = address && generations.get(address.conversationId);
      if (generation && address.threadId !== generation) throw new Error("Conversation was cleared; this submission belongs to an older generation");
    },

    currentCall() {
      repository.assertActive();
      return currentCall;
    },

    usesWriteOperations(method) {
      return writeOperations?.supports(method) === true;
    },

    writeOperationsFor(identity) {
      return (writeOperations?.readOperations() || []).filter((operation) => {
        const owner = operation.owner;
        return owner?.kind === "chat" && owner.entityId === identity.entityId
          && owner.agentId === identity.agentId && owner.conversationId === identity.conversationId
          && (!owner.threadId || owner.threadId === identity.threadId);
      });
    },

    checkWriteOperation(operationId) {
      return writeOperations.checkAgain(operationId);
    },

    dismissWriteOperation(operationId) {
      return writeOperations.dismiss(operationId);
    },

    threadPostOperations() {
      return threadPostOperations;
    },

    hasGreeting() { return greeted; },
    dismissFailed: dismissalSupport.read,
    threadReplies: replySupport.read,
    replyDispatchSupported: () => liveThreadReplies,

    secretAttachments() {
      return secretAttachments;
    },

    secretDispatchSupported() {
      return liveSecretAttachments;
    },

    dispatchPost: postDispatcher(dispatchPost),

    /// What this message says about where it was written: the reader's position,
    /// and whatever the surface sending it stamped on the message itself — the
    /// workspace a project rail was standing in. The stamp leads, because it is
    /// the standing place the rest was seen from.
    ///
    /// Nothing goes out to a bridge that does not offer `message_context`, a
    /// stamp included: a client sends context where it is taken and nowhere
    /// else.
    contextualize(message = {}, current = viewingContext?.snapshot?.()) {
      if (!messageContext) return withoutViewingContext(message);
      return messageWithContext(message, current);
    },

    clearSentSelection(context) {
      viewingContext?.clearSelectionIfMatches?.(context);
    },

    configureCapabilities(greeting = {}) {
      repository.assertActive();
      greeted = true;
      const capabilities = chatCapabilitiesOf(greeting);
      ({ messageContext, threadPostOperations, secretAttachments } = capabilities);
      dismissalSupport.remember(capabilities.dismissFailed);
      liveThreadReplies = capabilities.threadReplies;
      replySupport.remember(liveThreadReplies);
      liveSecretAttachments = secretAttachments;
      void rememberSecretSupport(scope?.deviceId, { secrets: {
        attachments: secretAttachments,
        sealedUpload: secretAttachments,
        metadataEvents: secretAttachments,
      } });
      viewingContext?.setEnabled?.(messageContext);
      announceCapabilityChanges(controllers);
    },

    controller(identity, { recoverDraft = true } = {}) {
      repository.assertActive();
      assertAddress(identity);
      const key = controllerKey(identity);
      identity = identityAtCurrentGeneration(identity);
      if (identity.threadId) repository.observeThreadGeneration(identity.conversationId, identity.threadId, identity.threadGenerationRevision);
      const held = controllers.get(key);
      if (held) {
        if (held.identity.conversationId !== identity.conversationId) {
          throw new Error("Agent controller cannot be rebound to a different conversation");
        }
        return held;
      }
      const controller = new ChatController(repository, identity);
      controllers.set(key, controller);
      if (recoverDraft) void recoverPreviousDraft(controller).catch(() => {});
      // Legacy stand-ins have no device index entry and can first surface
      // when their conversation is opened after greeting.
      void controller.resumeCachedPosts().catch(() => {});
      return controller;
    },

    /** Ask for a clear the reader confirmed. The marker is saved before the
     *  request, so no tab can hear of the new thread first and carry the old
     *  draft into it. Only a refused clear gives the draft back: when the
     *  answer is lost, the bridge may have cleared the conversation. */
    async clearConversation(identity, threadId, request) {
      const key = storedControllerKey(identity);
      const mark = (cleared) => repository.cacheDrafts
        && writeUiRecord(repository.clearMarkerAddress({ ...identity, threadId }), cleared);
      localClears.add(key);
      try {
        await mark(true);
        return await request(repository.currentCall());
      } catch (error) {
        if (!uncertainWriteError(error)) {
          localClears.delete(key);
          await mark(false);
        }
        throw error;
      }
    },

    observeThreadGeneration(conversationId, threadId, revision = 0) {
      const current = generations.get(conversationId);
      if (obsoleteRepositoryGeneration(conversationId, threadId, revision)) return;
      rememberRetiredGeneration(conversationId, current);
      generations.set(conversationId, threadId);
      generationRevisions.set(conversationId, revision);
      const retired = [];
      for (const [key, controller] of controllers) {
        if (controller.identity.conversationId !== conversationId || controller.identity.threadId === threadId) continue;
        retireController(key, controller);
        retired.push(controller);
      }
      repository.releaseHistory(conversationId);
      for (const controller of retired) carryControllerDraft(controller, threadId, revision);
    },

    createProvisional({ entityId = "", conversationId = "" } = {}) {
      repository.assertActive();
      provisionalSequence += 1;
      const owner = entityId || conversationId || "unaddressed";
      const draftId = `draft-${scopeKey}-${owner}-${provisionalSequence}`;
      const controller = new ChatController(repository, { entityId, conversationId, agentId: "", draftId });
      controllers.set(controllerKey(controller.identity), controller);
      return controller;
    },

    provisional(draftId, { entityId = "", conversationId = "" } = {}) {
      repository.assertActive();
      if (!draftId) throw new Error("Provisional controller requires a draft id");
      const identity = { entityId, conversationId, agentId: "", draftId };
      const key = controllerKey(identity);
      const held = controllers.get(key);
      if (held) return held;
      const controller = new ChatController(repository, identity);
      controllers.set(key, controller);
      return controller;
    },

    resolveProvisional(controller, identity) {
      repository.assertActive();
      if (!controller || !controller.belongsTo(repository) || !controller.identity.draftId) {
        throw new Error("Only this repository's provisional controller can be resolved");
      }
      assertAddress(identity);
      if (controller.isBound()) {
        const same = controller.identity.entityId === identity.entityId
          && controller.identity.agentId === identity.agentId
          && controller.identity.conversationId === identity.conversationId;
        if (same) return controller;
        throw new Error("Provisional chat controller is already bound to another destination");
      }
      const occupied = controllers.get(controllerKey(identity));
      if (occupied && occupied !== controller) throw new Error("Agent already has a chat controller");
      controllers.delete(controllerKey(controller.identity));
      // Keep the provisional id as immutable lineage on the controller. It is
      // no longer used as the repository key, but lets a captured creation
      // submission prove which provisional owner was resolved.
      const provisionalConversationId = controller.identity.conversationId;
      controller.bindIdentity(identity);
      repository.observeThreadGeneration(identity.conversationId, identity.threadId, identity.threadGenerationRevision);
      repository.releaseHistory(provisionalConversationId);
      controller.adoptThreadState(repository.history(identity.conversationId, identity).threadState);
      controllers.set(controllerKey(identity), controller);
      return controller;
    },

    historyIdentity(conversationId) {
      const history = repository.history(conversationId);
      return history ? history.identity : null;
    },

    history(conversationId, ownership = {}) {
      repository.assertActive();
      if (!conversationId) return null;
      let history = histories.get(conversationId);
      if (!history) {
        const identity = Object.freeze({ scopeKey, conversationId, ...ownership, deviceId: scope?.deviceId });
        history = Object.freeze({
          identity,
          threadCache: createThreadCache(),
          threadState: createThreadState({ ownerId: identity }),
        });
        histories.set(conversationId, history);
      }
      return history;
    },

    releaseHistory(conversationId) {
      const history = histories.get(conversationId);
      if (!history) return;
      history.threadState.dispose();
      history.threadCache.reset();
      histories.delete(conversationId);
    },

    railView(key) {
      repository.assertActive();
      let state = railViews.get(key);
      if (!state) {
        const saved = localState.railViews[key] || {};
        state = {
          selectedAgentId: typeof saved.selectedAgentId === "string" ? saved.selectedAgentId : null,
          panelMode: saved.panelMode === "console" ? "console" : "chat",
        };
        railViews.set(key, state);
      }
      const persist = () => {
        mutateStoredState((fresh) => {
          fresh.railViews[key] = { ...state };
        });
      };
      return Object.freeze({
        selectedAgentId: () => state.selectedAgentId,
        chooseAgent: (agentId) => { state.selectedAgentId = agentId || null; persist(); },
        panelMode: () => state.panelMode,
        setPanelMode: (mode) => { state.panelMode = mode; persist(); },
      });
    },

    retarget(nextCall) {
      repository.assertActive();
      if (typeof nextCall !== "function") throw new Error("Chat repository requires an RPC call function");
      currentCall = nextCall;
    },

    /**
     * Settle every post this device is unsure about, over the session it is on
     * now (#30 point 2).
     *
     * Called when a reconnect has greeted its bridge, which is the first moment
     * there is anything to ask: the repository outlives a session, so the posts
     * a dead path stranded are still here, and the ledger that can answer them
     * is reachable again. Every conversation, not only the one on screen — the
     * rail reconciles the selected agent when it re-reads its row, and that left
     * a post in an unopened conversation saying "Delivery uncertain" until
     * somebody happened to look at it.
     *
     * Conversations are settled one after another rather than at once: the
     * re-sends are writes to a transcript, and a device that has just come back
     * should not be handed a burst of them.
     *
     * Never throws. A resolution that cannot be reached is reported and tried
     * again on the next reconnect; a repository whose scope has gone, or a
     * bridge with no operation ledger, has nothing to do here and says so with
     * an empty list.
     */
    /**
     * Every attachment fetch a dead path ate is worth asking for again (#30
     * point 3).
     *
     * Each conversation's thread state held its failed fetches apart: a bridge
     * that refused a path stays refused, and one that was never answered because
     * nothing carried it goes back to being asked for. Returns how many paths
     * across how many conversations were released, for the caller's record.
     */
    retryDeferredAttachments() {
      if (!active) return { conversations: 0, paths: 0 };
      let conversations = 0;
      let paths = 0;
      for (const history of histories.values()) {
        const released = history.threadState.retryDeferredAttachments?.() || [];
        if (!released.length) continue;
        conversations += 1;
        paths += released.length;
      }
      return { conversations, paths };
    },

    async resolveUncertainPosts() {
      if (!active || !greeted) return [];
      await discoverCachedPostOwners();
      const resolved = [];
      for (const controller of [...controllers.values()]) {
        if (!active) break;
        try {
          await controller.resumeCachedPosts();
          resolved.push(...await controller.resolveUncertain());
        } catch {
          /* One conversation's failure is not the others': the posts behind it
             are still worth settling, and this one is tried again next time. */
        }
      }
      return resolved;
    },

    dispose() {
      if (!active) return;
      active = false;
      epoch += 1;
      currentCall = null;
      stopThreadGenerations();
      stopWriteOperations();
      for (const listener of [...retirementListeners]) listener();
      retirementListeners.clear();
      for (const controller of controllers.values()) controller.dispose();
      for (const history of histories.values()) history.threadState.dispose();
      controllers.clear();
      histories.clear();
      railViews.clear();
    },
  };

  return repository;
}
