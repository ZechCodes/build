// The adapter for API major 3: everything this SPA knows about the wire. The
// module keeps its v1 name. The coordinated 3.24 release establishes durable
// write acceptance and requires the matching bridge before dispatch.
//
// A surface never asks what version the bridge reports — it asks the adapter's
// `capabilities`, the names in the current greeting.
//
// The adapter also owns error normalisation. A refusal carries `error_code`,
// `retryable` and `details` beside the string; one that is the string alone
// becomes `ApiError("unknown")` with the text intact. A view therefore reads
// `error.code` whatever it is talking to.

import { managementCallSupported, usesSecretManagement } from "../../secretManagementSupport.js";
import { needsTaskApprovalWait, TASK_APPROVAL_WAIT_UPDATE } from "../../taskApprovalWaits.js";
import { usesTaskSecrets } from "../../taskSecretSupport.js";
import { TASK_DETAIL_V2, TASK_TIMELINE_V2 } from "../../taskHistoryV2.js";
import { satisfies } from "../semver.js";
import { compactionWriteError } from "./compactionParams.js";
import { ackConfirmMethods, submitWrite } from "./writeMethods.js";

/** The range of bridge versions this adapter claims. */
export const range = ">=3.24.0 <4.0.0";

/** The API major it is the adapter for. */
export const major = 3;

/** Exact review verbs: capability lookup and dispatch share this closed list. */
export const REVIEW_METHODS = Object.freeze({
  get: "tasks.review.get", snapshot: "tasks.review.snapshot", diff: "tasks.review.diff",
  complete: "tasks.review.complete", act: "tasks.review.act",
  open: "tasks.review.open", push: "tasks.review.push", update: "tasks.review.update",
  merge: "tasks.review.merge", close: "tasks.review.close", reopen: "tasks.review.reopen",
  refresh: "tasks.review.refresh", retryDelivery: "tasks.review.retryDelivery",
});

/** `ApiError.code` for a refusal that named none. */
export const UNKNOWN_CODE = "unknown";

/** The closed set of codes a bridge refuses with (`api/mod.rs`), plus the
 *  client-side stand-in for a refusal that named none. Additive within a major:
 *  an unrecognised code still arrives on the ApiError as it was sent. */
export const ERROR_CODES = Object.freeze([
  "unknown_method",
  "invalid_params",
  "not_found",
  "already_exists",
  "locked",
  "project_archived",
  "conflict",
  "task_terminal",
  "stale_version",
  "stale_body",
  "stale_secret_refs",
  "unavailable",
  "busy",
  "unsupported_version",
  "unsupported_feature",
  "internal",
  UNKNOWN_CODE,
]);

/** Every push a bridge sends on a session: the change events, the terminal
 *  frames and the signalling one. An event of any other type is a no-op, never
 *  a throw — a later bridge may add one. `fixtures/api/v1/events.json` carries
 *  one example of each, and both ends are held to it. */
export const EVENT_TYPES = Object.freeze([
  "changes",
  "term.output",
  "term.reset",
  "term.closed",
  "rtc.ice",
  "rtc.diagnostics",
  "bridge.update_status",
  "models.changed",
  "icons.changed",
  "project.space_changed",
  "harnesses.changed",
  "compaction.changed",
  "secrets.changed",
  "writes.confirmed",
  "writes.progress",
  "bridge.restarting",
  "webhooks.changed",
  "project.library_changed",
  "alerts.changed",
]);

/** A refusal, whichever shape it arrived in. */
export class ApiError extends Error {
  constructor(code, message, { retryable = false, details = {}, cause, timedOut = false, uncertain = false, deadline } = {}) {
    super(message || code);
    this.name = "ApiError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.timedOut = timedOut;
    this.uncertain = uncertain;
    if (deadline !== undefined) this.deadline = deadline;
    if (cause !== undefined) this.cause = cause;
  }
}

function messageOf(thrown) {
  if (typeof thrown === "string" && thrown) return thrown;
  if (thrown instanceof Error && thrown.message) return thrown.message;
  if (thrown && typeof thrown.error === "string" && thrown.error) return thrown.error;
  return "the call failed";
}

function fieldsOf(thrown) {
  const source = thrown && typeof thrown === "object" ? thrown : {};
  const details = source.details && typeof source.details === "object" ? source.details : {};
  return {
    code: typeof source.error_code === "string" && source.error_code ? source.error_code : UNKNOWN_CODE,
    retryable: source.retryable === true,
    details,
    timedOut: source.timedOut === true,
    uncertain: source.uncertain === true,
    deadline: source.deadline,
  };
}

/**
 * Whatever a call rejected with — an Error the transport threw, a raw refusal
 * reply, a bare string — as an ApiError. An ApiError is returned untouched, so
 * a normaliser in a retry loop never double-wraps.
 */
export function normalizeError(thrown) {
  if (thrown instanceof ApiError) return thrown;
  const fields = fieldsOf(thrown);
  return new ApiError(fields.code, messageOf(thrown), {
    ...fields,
    cause: thrown instanceof Error ? thrown : undefined,
  });
}

/** The bridge read this call and said no, whether or not an adapter has wrapped
 *  its refusal. Any other failure leaves open whether the call arrived. */
export const refusedByBridge = (thrown) => Boolean(thrown?.bridgeRefusal || thrown?.cause?.bridgeRefusal);

/** A result off the wire. Unknown fields are kept, not stripped: forward
 *  compatibility is the rule on both ends, and a caller reads what it knows. */
export function parseResult(method, result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError(`${method}: result is not an object`);
  }
  return result;
}

/** A push off the session, or null for one this major does not know. */
export function parseEvent(event) {
  if (!event || typeof event !== "object") return null;
  return EVENT_TYPES.includes(event.type) ? event : null;
}

/** The names a greeting announces. An absent or malformed list, or a
 *  greeting outside this major, claims nothing. */
function namesOf(greeting, version) {
  if (typeof greeting?.api_version !== "string" || !satisfies(version, range)) return new Set();
  const names = new Set(Array.isArray(greeting.capabilities) ? greeting.capabilities : []);
  if (!satisfies(version, ">=3.90.0 <4.0.0")) names.delete("connections.setup");
  if (!satisfies(version, ">=3.94.0 <4.0.0")) names.delete("agent.rename");
  return names;
}

/** Implementation support. HTTP Openings also require the matching descriptor. */
export function supportsTerminalWebSocket(greeting) {
  return namesOf(greeting, greeting?.api_version).has("term.websocket");
}

function secretCapabilities(names, version) {
  const supported = satisfies(version, ">=3.36.0 <4.0.0");
  return {
    attachments: supported && names.has("secrets.attachments"),
    sealedUpload: supported && names.has("secrets.sealedUpload"),
    metadataEvents: supported && names.has("secrets.metadataEvents"),
    environmentScope: supported && names.has("secrets.environmentScope"),
  };
}

const secretRequirements = [
  "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents",
  "secrets.create", "secrets.list", "secrets.revoke", "secrets.audit",
];

function supportsSecretFeature(names, greeting, requirements) {
  return [...secretRequirements, ...requirements].every(name => names.has(name))
    && eventsOf(greeting).includes("secrets.changed");
}

function supportsManagementFeature(names, greeting, mounted) {
  return mounted && supportsSecretFeature(names, greeting, ["secrets.management", "secrets.inventory", "secrets.edit"]);
}

const supportsTaskAsks = (names) => names.has("tasks.asks") && names.has("tasks.dismiss_ask");

function taskCapabilities(base, names, greeting, {
  taskSecretRoute = true, taskHistoryV2 = true, v1TimelinePaging = true,
}) {
  const secretAttachments = taskSecretRoute && base.secrets.attachments
    && supportsSecretFeature(names, greeting, ["tasks.secretAttachments", "tasks.secretDetail"]);
  const timelinePaged = (v1TimelinePaging && base.tasks.timelinePaged) || (taskHistoryV2 && names.has(TASK_TIMELINE_V2));
  const detailV2 = taskHistoryV2 && names.has(TASK_DETAIL_V2);
  return { ...base.tasks, timelinePaged, detailV2, secretAttachments,
    asks: supportsTaskAsks(names), waitingOnReviewApproval: names.has("tasks.waitingOnReviewApproval") };
}

/** The existing surface-facing flags, selected independently by name. Unknown
 *  names never become flags. Subscription kinds and push event names continue
 *  to come from their own advertised lists. */
export function capabilitiesOf(greeting, version = greeting?.api_version || "0.0.0", routes = {}) {
  const { managementRoutes = true, iconRoutes, spaceRoutes } = routes;
  const names = namesOf(greeting, version);
  const base = baseCapabilitiesOf(greeting, names, version);
  const management = base.secrets.attachments && supportsManagementFeature(names, greeting, managementRoutes);
  return {
    ...base, spaces: { v1: supportsSpaces(names, greeting, version, spaceRoutes) },
    icons: { v1: supportsIcons(names, greeting, version, iconRoutes) },
    rift: { install: names.has("rift.install") },
    tasks: taskCapabilities(base, names, greeting, routes),
    secrets: { ...base.secrets, management },
  };
}

function supportsSpaces(names, greeting, version, mounted = true) {
  return mounted && satisfies(version, ">=3.96.0 <4.0.0")
    && ["spaces.v1", "space.key_get", "space.key_install", "project.set_space"].every(name => names.has(name))
    && eventsOf(greeting).includes("project.space_changed");
}

function supportsIcons(names, greeting, version, mounted = true) {
  if (!mounted || !satisfies(version, ">=3.95.0 <4.0.0")) return false;
  return ["icons.v1", "icon.list", "icon.read", "icon.set"].every(name => names.has(name))
    && eventsOf(greeting).includes("icons.changed");
}

function alertCapabilities(names, greeting) {
  const v1 = names.has("alerts.v1") && eventsOf(greeting).includes("alerts.changed");
  return { v1, snooze: v1 && names.has("alerts.snooze") && names.has("alerts.unsnooze") };
}

function baseCapabilitiesOf(greeting, names, version) {
  const subscriptions = names.has("changes.subscriptions");
  const kinds = greeting?.changes?.kinds;
  return {
    connections: { setup: names.has("connections.setup") },
    writes: { epoch: names.has("bridge.epoch"), ackConfirmMethods: ackConfirmMethods(greeting, names.has("bridge.epoch")) },
    changes: {
      subscriptions,
      filesHints: names.has("changes.filesHints"),
      kinds: subscriptions && Array.isArray(kinds) ? kinds.filter((kind) => typeof kind === "string") : [],
      projectSources: names.has("changes.projectSources"),
    },
    git: { projectSources: names.has("git.projectSources"), showPaths: names.has("git.showPaths") },
    term: { projectSources: names.has("term.projectSources") },
    fs: {
      treePaged: names.has("fs.treePaged"),
      projectSources: names.has("fs.projectSources"),
      projectSourcePath: names.has("fs.projectSourcePath"),
      uploads: names.has("fs.uploadBegin"),
      largeUploads: names.has("fs.largeUploads"),
      createDirectory: names.has("fs.createDirectory"),
      createFile: names.has("fs.createFile"),
    },
    requests: { priority: names.has("requests.priority") },
    models: { dynamicCatalog: names.has("models.dynamicCatalog") },
    rtc: { clientLanCache: names.has("rtc.clientLanCache") },
    errors: { codes: names.has("errors.codes") },
    diffs: { perFile: names.has("diffs.perFile") },
    bodies: { pages: names.has("bodies.pages"), mediaRawPages: names.has("fs.mediaRawPages") },
    sync: {
      device: names.has("sync.device"),
      projectTasks: names.has("sync.projectTasks"),
      task: names.has("sync.task"),
    },
    reviews: {
      snapshotRetired: names.has("tasks.review.snapshotRetired"),
      ...Object.fromEntries(Object.entries(REVIEW_METHODS).map(([verb, method]) => [verb, names.has(method)])),
      reject: names.has("tasks.review.reject"),
      author: names.has("tasks.review.author"),
      verdictDelivery: names.has("tasks.review.verdictDelivery"),
      comments: names.has("tasks.reviewComments"),
      commits: names.has("tasks.review.commits"),
      commit: names.has("tasks.review.commit"),
      since: names.has("tasks.review.since"),
      anchorCommit: names.has("tasks.review.anchorCommit"),
      forTask: names.has("tasks.review.forTask"),
      taskChoices: names.has("tasks.listSummaries"),
      linkedTaskChoices: names.has("tasks.listLinkedWorkspace"),
      pullRequests: names.has("tasks.review.pullRequests"),
    },
    tasks: {
      commentReads: names.has("tasks.commentReads"),
      timelinePaged: names.has("tasks.timelinePaged"),
      context: names.has("tasks.context"),
      assignProjectAgent: names.has("tasks.assignProjectAgent"),
      attachments: names.has("tasks.attachments"),
      watching: names.has("tasks.watching"),
      doneSinceLeft: names.has("tasks.doneSinceLeft"),
      commentUserNotifies: names.has("tasks.commentUserNotifies"),
      listPaged: names.has("tasks.listPaged"),
      listSummaries: names.has("tasks.listSummaries"),
      filterChoices: names.has("tasks.filterChoices"),
      counts: names.has("tasks.counts"),
      lookup: names.has("tasks.lookup"),
      file: names.has("tasks.file"),
      listWatched: names.has("tasks.listWatched"),
      listAttention: names.has("tasks.listAttention"),
      listLinkedWorkspace: names.has("tasks.listLinkedWorkspace"),
      listTracked: names.has("tasks.listTracked"),
      listReviewMode: names.has("tasks.listReviewMode"),
      listOrder: names.has("tasks.listOrder"),
      listReadiness: names.has("tasks.listReadiness"),
      listExcludeAssignee: names.has("tasks.listExcludeAssignee"),
      bodyPrecondition: names.has("tasks.bodyPrecondition"),
      waitingOn: names.has("tasks.waitingOn"),
      subtasks: names.has("tasks.subtasks"),
      listSubtasks: names.has("tasks.listSubtasks"),
    },
    secrets: secretCapabilities(names, version),
    compaction: { harnessThresholds: names.has("compaction.harnessThresholds"), harnessDefault: names.has("compaction.harnessDefault") },
    conversations: { settings: names.has("conversations.settings"), reset: names.has("conversation.reset") },
    github: { repos: names.has("github.repos") },
    inbox: { pin: names.has("inbox.pin") && satisfies(version, ">=3.92.0 <4.0.0"), messageFacts: names.has("inbox.messageFacts") },
    messages: { context: names.has("messages.context") },
    threads: {
      postOperations: names.has("threads.postOperations"),
      attachmentChunks: names.has("thread.attachmentChunks"),
      leanActivity: names.has("threads.leanActivity"),
      dismissFailed: names.has("threads.dismissFailed"),
      replies: names.has("thread.replies"),
      userMessages: names.has("thread.user_messages"),
    },
    branches: { finishDelete: names.has("branches.finishDelete") },
    push: { registerKey: names.has("push.registerKey"), revokeKey: names.has("push.revokeKey") },
    agents: { createdBy: names.has("agents.createdBy"), projectWorkers: names.has("agents.projectWorkers"),
      projectWorkerSurfaces: names.has("agents.projectWorkerSurfaces"), rename: names.has("agent.rename") },
    projects: { updateSource: names.has("project.update_source"), syncBase: names.has("sources.syncBase"), syncBasePath: names.has("sources.syncBasePath") },
    environments: {
      list: names.has("environments"),
      createProject: names.has("environments"),
      projectOnly: names.has("project_only_creation"),
      create: names.has("environments.create"),
      addedSources: names.has("projects.addedSources"),
      archive: names.has("projects.archive"),
      projectRename: names.has("projects.rename"),
      environmentRename: names.has("environments.rename"),
      secrets: names.has("secrets.environmentScope"),
      deleteEnvironment: names.has("environments.delete"),
      deleteProject: names.has("projects.deleteTasks"),
      deletePreview: names.has("projects.deletePreview"),
    },
    workspaces: {
      measureSizes: names.has("workspace.measure_sizes"),
      setLocked: names.has("workspace.set_locked"),
      setAutoSuspend: names.has("workspace.set_auto_suspend"),
      suspends: names.has("workspace.suspend") && names.has("workspace.resume"),
    },
    webhooks: { v1: names.has("webhooks.v1") && eventsOf(greeting).includes("webhooks.changed") },
    alerts: alertCapabilities(names, greeting),
  };
}

function usesGenericWrite(capabilities, [method, params]) {
  // Uploads and task-secret receipts have their own immediate wire path.
  return method !== "secrets.create" && !usesTaskSecrets(method, params) && !usesSecretManagement(method, params)
    && capabilities.writes.ackConfirmMethods.includes(method);
}

// The write service persists acknowledged results, and a rotate result holds
// a one-time credential. It is only ever sent as a direct session call.
function guardWebhookRotate(capabilities, [method]) {
  if (method === "webhooks.rotate" && capabilities.writes.ackConfirmMethods.includes(method)) {
    throw new ApiError("unsupported_feature", "This bridge would store the new webhook credential. Update the bridge to rotate it.");
  }
}

function guardManagement(capabilities, [method, params]) {
  if (usesSecretManagement(method, params) && !managementCallSupported(capabilities, method, params)) {
    throw new ApiError("unsupported_feature", "This bridge does not support the requested secret management coverage.");
  }
}

function guardApprovalWait(capabilities, [method, params]) {
  if (needsTaskApprovalWait(method, params) && !capabilities.tasks.waitingOnReviewApproval) {
    throw new ApiError("unknown_method", TASK_APPROVAL_WAIT_UPDATE);
  }
}

/** The pushes the greeting names. A greeting that names none claims none. */
function eventsOf(greeting) {
  return Array.isArray(greeting?.events) ? greeting.events.filter((name) => typeof name === "string") : [];
}

/**
 * Bind a session's `call` to this major.
 *
 * @param call `(method, params, options?) => Promise<result>` — the session's
 *   own rpc, which may reject with an Error or (defensively) resolve a raw
 *   `{ok:false}` reply. Either becomes an ApiError.
 * @param greeting the `session.hello` reply this adapter was selected for.
 */
export function create(call, greeting, { writeOperations, ...availableRoutes } = {}) {
  const reported = greeting?.api_version;
  const version = typeof reported === "string" && reported ? reported : "0.0.0";
  const capabilities = capabilitiesOf(greeting, version, availableRoutes);
  const wrapped = async (...args) => {
    guardManagement(capabilities, args);
    guardApprovalWait(capabilities, args);
    guardWebhookRotate(capabilities, args);
    const refusal = compactionWriteError(args[0], args[1], capabilities.compaction.harnessThresholds, capabilities.compaction.harnessDefault);
    if (refusal) throw new ApiError(refusal.code, refusal.message);
    let reply;
    try {
      if (usesGenericWrite(capabilities, args)) {
        if (typeof writeOperations?.submit !== "function") throw new ApiError("unavailable", "Write operations are not ready.");
        reply = await submitWrite(writeOperations, ...args);
      } else reply = await call(...args);
    } catch (thrown) {
      throw normalizeError(thrown);
    }
    if (reply && typeof reply === "object" && reply.ok === false) throw normalizeError(reply);
    return reply;
  };
  return {
    major,
    range,
    version,
    call: wrapped,
    capabilities,
    events: eventsOf(greeting),
    parseResult,
    parseEvent,
  };
}
