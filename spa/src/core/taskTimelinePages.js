// Negotiated task reads and atomic, page-owned additions to cached history.
import { preserveCommentReads } from "./commentReadCache.js";
import { App } from "../appState.js";
import { authenticatedAccountId } from "./accountIdentity.js";
import { taskSecretsAvailable } from "./taskSecretSupport.js";
import { taskHistoryCursorRefusal, taskHistoryCursorView } from "./taskHistoryV2.js";
import { cachedTaskComments, copyCommentSecrets, hydrateTimelineSecrets, taskSecretDetailOf } from "./taskSecretCoverage.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { mergeCachedAtomically, readCanonicalCached, recordWriteOf } from "./localCache.js";
import { contextFor, whenGreeted } from "./deviceContexts.js";
import { ANSWER_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS } from "./sessionRpc.js";
import { attachTaskTimelineAnchors, mergeTaskTimeline, sameTimelineAskCoverage, taskTimelineFields, taskTimelineOrderKey } from "./taskTimelineWindow.js";
export { mergeTaskTimeline } from "./taskTimelineWindow.js";

export function taskDetailReadParams(deviceId, taskId, before = null) {
  if (bridgeCapabilities(deviceId)?.tasks?.timelinePaged !== true) return before ? null : { task_id: taskId };
  return { task_id: taskId, timeline_paged: true, limit: 50, ...(before ? { before } : {}) };
}

export function taskTimelineAnchorReadParams(deviceId, taskId, anchor) {
  const params = taskDetailReadParams(deviceId, taskId);
  return params?.timeline_paged ? { ...params, timeline_anchor: anchor } : null;
}

export function isTaskTimelineCursorFence(error) {
  const code = error?.code || error?.error_code;
  return code === "invalid_cursor" || code === "cursor_expired"
    || (code === "invalid_params" && error?.details?.reason === "task_timeline_cursor_invalid");
}

export function taskDetailRecord(answer) {
  const record = { task: answer?.task || null, timeline: [], ...taskTimelineFields(answer) };
  if (Object.hasOwn(answer || {}, "has_more")) record.timeline_identities = answer.task?.identities || {};
  return record;
}

function pagedParams(taskId, { before, anchor }) {
  return { task_id: taskId, timeline_paged: true, limit: 50,
    ...(before ? { before } : {}), ...(anchor ? { timeline_anchor: anchor } : {}) };
}

function sendSecretDetail(options, stands) {
  const epoch = App.accountEpoch, account = authenticatedAccountId();
  const current = () => stands() && options.active() && epoch === App.accountEpoch && account === authenticatedAccountId();
  const assertCurrent = () => {
    if (!current()) throw new Error("This task's session changed before reading its secret attachments.");
  };
  const answer = options.callRpc("tasks.secretDetail", pagedParams(options.taskId, options), { assertCurrent, ...(options.signal ? { signal: options.signal } : {}) });
  return { legacy: false, secretDetail: true, answer, current };
}

/** Voice asks for the whole timeline. HTTPS has no way to carry the paging
 * options, and a request may be older than the first page. */
function detailParams({ deviceId, taskId, before, anchor, excludeSecrets }) {
  if (excludeSecrets) return null;
  return anchor ? taskTimelineAnchorReadParams(deviceId, taskId, anchor) : taskDetailReadParams(deviceId, taskId, before);
}

function sendTaskDetail(options, stands) {
  if (!stands() || !options.active()) return null;
  const { deviceId, taskId } = options;
  if (usesSecretDetail(options)) return sendSecretDetail(options, stands);
  if (options.secretOnly) return null;
  const params = detailParams(options);
  const legacy = !params?.timeline_paged;
  const args = options.signal ? [{ signal: options.signal }] : [];
  return { legacy, answer: options.callRpc("tasks.get", params || { task_id: taskId }, ...args), current: stands };
}

function usesSecretDetail(options) {
  const view = taskHistoryCursorView(options.before);
  const canRead = !options.excludeSecrets && taskSecretsAvailable(bridgeCapabilities(options.deviceId));
  if (view === "secret" && !canRead) throw taskHistoryCursorRefusal();
  return canRead && view !== "public";
}

/** Select request shape under the same greeting that owns its cache write. */
async function readTaskDetail({ active, ...options }) {
  const context = contextFor(options.deviceId);
  const direct = () => !contextFor(options.deviceId);
  const request = context ? await whenGreeted(context, (stands) => sendTaskDetail({ ...options, active }, stands))
    : { sent: sendTaskDetail({ ...options, active }, direct) };
  const sent = request && await request.sent;
  if (!sent) return null;
  const raw = await sent.answer;
  const accept = () => active() && sent.current();
  if (!accept()) return null;
  const answer = sent.secretDetail ? taskSecretDetailOf(raw, options) : raw;
  return { answer, legacy: sent.legacy, secretDetail: sent.secretDetail === true, accept };
}

// Older history is serialized per visit. Bound the greeting wait as well
// as the RPC so a stalled request cannot indefinitely hold the retry button.
async function readOlderTaskDetail(options) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("The bridge did not answer the older history request before the deadline.");
      controller.abort(error);
      reject(error);
    }, DEFAULT_RPC_TIMEOUT_MS + ANSWER_TIMEOUT_MS);
  });
  const { signal } = controller;
  try {
    return await Promise.race([
      readTaskDetail({ ...options, signal, active: () => !signal.aborted && options.active() }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function requestTaskDetail({ active = () => true, ...options }) {
  const request = { ...options, active };
  return options.before ? readOlderTaskDetail(request) : readTaskDetail(request);
}

const sameGeneration = (held, answer) => (!held?.timeline_incarnation || held.timeline_incarnation === answer?.timeline_incarnation)
  && sameTimelineAskCoverage(held, answer);
const validPage = (address, answer) => answer?.task?.id === address.sub && Array.isArray(answer.timeline)
  && (!answer.task.project_id || answer.task.project_id === address.entityId);

function pageComments(held, answer) {
  const cached = cachedTaskComments(held);
  return preserveCommentReads(copyCommentSecrets(answer.timeline, cached), cached);
}

const compareHistory = (left, right) => {
  const a = taskTimelineOrderKey(left), b = taskTimelineOrderKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
};

export async function renewTaskTimelineCursor(address, before, options) {
  const written = recordWriteOf(await readCanonicalCached(address));
  const request = await requestTaskDetail(options);
  if (!request?.accept() || !validPage(address, request.answer)) return null;
  const head = taskDetailRecord(request.answer);
  const renewed = await mergeCachedAtomically(address, (held) => {
    if (!request.accept() || !held?.task || held.next_cursor !== before) return null;
    const history = mergeTaskTimeline(held, { ...head, task: held.task }, { renew: true });
    const next = { ...held };
    for (const field of Object.keys(taskTimelineFields(held))) delete next[field];
    return { ...next, ...taskTimelineFields(history) };
  }, { atWrite: written });
  return renewed ? { cursor: head.next_cursor || null } : null;
}

function addOlderRows(held, older, answer) {
  const rows = new Map(older.map((row) => [`${row.type}:${row.id}`, row]));
  for (const row of copyCommentSecrets(held.timeline, answer.timeline)) rows.set(`${row.type}:${row.id}`, row);
  const timeline = [...rows.values()];
  if (older.length && held.timeline?.length && compareHistory(older.at(-1), held.timeline[0]) >= 0) {
    timeline.sort(compareHistory);
  }
  return timeline;
}

function confirmRetainedHistory(next, held, older) {
  const boundary = older.length ? taskTimelineOrderKey(older[0]) : held.timeline_retained_before;
  const prefix = next.has_more ? held.timeline.filter((row) => taskTimelineOrderKey(row) < boundary) : [];
  const suffix = held.timeline.filter((row) => taskTimelineOrderKey(row) >= held.timeline_retained_before);
  next.timeline = addOlderRows({ timeline: suffix }, [...prefix, ...older], { timeline: older });
  if (prefix.length) next.timeline_retained_before = boundary;
  else delete next.timeline_retained_before;
}

export function prependTaskTimeline(address, before, answer, accept = () => true) {
  return mergeCachedAtomically(address, (held) => {
    if (!accept() || !held?.task || held.next_cursor !== before || !validPage(address, answer) || !sameGeneration(held, answer)) return null;
    const older = pageComments(held, answer);
    const next = { ...held, has_more: answer.has_more === true, next_cursor: answer.next_cursor || null };
    if (held.timeline_retained_before) confirmRetainedHistory(next, held, older);
    else next.timeline = addOlderRows(held, older, answer);
    next.timeline_identities = { ...answer.task.identities, ...answer.timeline_identities, ...held.timeline_identities, ...held.task.identities };
    return attachTaskTimelineAnchors(next, held.timeline_anchor_pages, { inheritCursor: !held.timeline_retained_before });
  });
}

function anchorPage(held, anchor, answer) {
  return { ...taskTimelineFields(answer), anchor,
    timeline: pageComments(held, answer),
    timeline_identities: { ...answer.task.identities, ...held.timeline_identities, ...held.task.identities } };
}

export function keepTaskTimelineAnchor(address, anchor, answer, accept = () => true) {
  return mergeCachedAtomically(address, (held) => {
    if (!accept() || !held?.task || !validPage(address, answer) || !sameGeneration(held, answer)) return null;
    if (!answer.timeline.some((row) => row.id === anchor)) return null;
    const next = hydrateTimelineSecrets(held, answer.timeline);
    const previous = Object.entries(next.timeline_anchor_pages || {}).filter(([id]) => id !== anchor).slice(-3);
    return { ...next, timeline_anchor_pages: Object.fromEntries([...previous, [anchor, anchorPage(held, anchor, answer)]]) };
  });
}

export function supplementTaskCommentSecrets(address, anchor, answer, accept) {
  return mergeCachedAtomically(address, held => {
    if (!accept() || !held?.task || !validPage(address, answer) || !sameGeneration(held, answer)) return null;
    if (!answer.timeline.some(row => row.type === "comment" && row.id === anchor)) return null;
    const next = hydrateTimelineSecrets(held, answer.timeline);
    return next === held ? null : next;
  });
}
