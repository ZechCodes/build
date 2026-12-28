import { App } from "../../appState.js";
import { threadCacheAddress } from "../conversationCache.js";
import { captureDeviceGreeting, knownDeviceContext, whenGreeted } from "../deviceContexts.js";
import { mergeCachedAtomically, readCached } from "../localCache.js";
import { captureTaskContentRead } from "../taskContentAuthority.js";
import { createTaskReviewRepository, reviewAddress } from "../taskReviewCache.js";
import { reviewDiffAddress, reviewDiffParams } from "../taskReviewReads.js";
import { canReviewRead } from "../taskReviewSupport.js";
import { requestTaskDetail, taskDetailRecord } from "../taskTimelinePages.js";
import { unreadAsks } from "../trackerAttentionModel.js";
import { captureTaskDetailRead, readTaskRecord, taskAddress, writeTaskRecord } from "../trackerCache.js";
import { isDismissedPost, isProvisionalItem } from "../thread.js";
import { syncThreadWindow } from "../threadSync.js";
import { displayText } from "./displayText.js";
import { leftOut, mostThatFit } from "./listAnswers.js";

const LATEST = 5;

const unavailable = () => Object.assign(new Error("The selected device is unavailable."), { code: "voice_target_unavailable" });

export function voiceDeviceCurrent(deviceId) {
  return App.devices.some(({ id }) => id === deviceId);
}

async function scopedAnswer(request, greeting, lifetime) {
  if (!request) throw unavailable();
  const answer = await request.sent;
  if (!request.stands() || !greeting.current() || !lifetime.current() || answer?.error) throw unavailable();
  return answer;
}

export function voiceRpc({ deviceId }, lifetime, commit, supports = () => true) {
  return async (method, params, options = {}) => {
    const context = knownDeviceContext(deviceId);
    if (!context?.accountActive() || !lifetime.current()) throw unavailable();
    const greeting = captureDeviceGreeting(context);
    if (!greeting) throw unavailable();
    const request = await whenGreeted(context, (stands) => commit(() => {
      if (!stands() || !greeting.current() || !voiceDeviceCurrent(deviceId) || !supports(context.adapter.capabilities)) {
        throw unavailable();
      }
      return context.rpc(method, params, options);
    }));
    return scopedAnswer(request, greeting, lifetime);
  };
}

/** What `read` finds, or null when it takes too long. */
export async function withinTime(lifetime, ms, read) {
  const expiry = new AbortController();
  const expired = Promise.withResolvers();
  const timer = setTimeout(() => { expiry.abort(); expired.resolve(null); }, ms);
  const signal = AbortSignal.any([lifetime.signal, expiry.signal].filter(Boolean));
  const bounded = { ...lifetime, signal, current: () => lifetime.current() && !signal.aborted };
  try { return await Promise.race([read(bounded), expired.promise]); }
  finally { clearTimeout(timer); }
}

export async function taskDetail(target, lifetime, commit, { live = false } = {}) {
  const { deviceId, projectId, taskId } = target;
  const held = await readTaskRecord(deviceId, projectId, taskId);
  if (held?.task && !live) return { value: held, cached: true };
  return pullTask(target, lifetime, commit).catch(() => null);
}

async function pullTask({ deviceId, projectId, taskId }, lifetime, commit) {
  const address = taskAddress(deviceId, projectId, taskId);
  const [detailBasis, contentRead] = await Promise.all([
    captureTaskDetailRead(deviceId, projectId, taskId), captureTaskContentRead(address, { revalidate: "full" }),
  ]);
  const request = await requestTaskDetail({ deviceId, projectId, taskId, active: lifetime.current,
    callRpc: voiceRpc({ deviceId }, lifetime, commit), signal: lifetime.signal, excludeSecrets: true });
  if (!request?.accept() || !ownsTask(request.answer, projectId, taskId)) return null;
  const answer = request.answer;
  const detail = { ...taskDetailRecord(answer), timeline: answer.timeline ?? [] };
  await writeTaskRecord(deviceId, projectId, taskId, detail, { accept: request.accept, detailBasis, contentRead });
  return request.accept() ? { value: detail, cached: false } : null;
}

const ownsTask = (answer, projectId, taskId) => answer?.task?.id === taskId && answer.task.project_id === projectId;

/** The saved end of a chat, or null when it is of an earlier conversation. */
async function savedWindow(target) {
  if (!target.conversationId || !target.threadId) return null;
  const window = (await readCached(threadCacheAddress(target)))?.value;
  return window?.thread_id === target.threadId ? window : null;
}

/** The saved end of a chat, read from its device when it lacks what is needed. */
async function threadWindow(target, lifetime, commit, hasNeeded = () => true) {
  if (!target.conversationId || !target.threadId) return null;
  const previous = await savedWindow(target);
  if (previous && hasNeeded(previous)) return previous;
  await syncThreadWindow({ ...target, address: threadCacheAddress(target), active: lifetime.current, call: voiceRpc(target, lifetime, commit) });
  return savedWindow(target);
}

const messageIn = (window, messageId) =>
  window?.items.find(({ type, data }) => type === "message" && data.id === messageId)?.data.body;

/** The whole text of one message in a chat, or nothing when it is not at hand. */
export async function threadMessage(target, messageId, lifetime, commit) {
  const has = (window) => messageIn(window, messageId) !== undefined;
  return messageIn(await threadWindow(target, lifetime, commit, has).catch(() => null), messageId);
}

/** The whole text of one comment in a task's timeline. */
export const commentIn = (detail, commentId) => detail?.timeline?.find(({ id }) => id === commentId)?.body;

/** The whole comment or message a request was raised with, when the app has it
 * saved. This asks no device. */
export async function savedOriginal({ target, sourceId, chat }) {
  if (target.taskId) return commentIn(await readTaskRecord(target.deviceId, target.projectId, target.taskId), sourceId);
  return chat ? messageIn(await savedWindow(chat), sourceId) : undefined;
}

export async function recentMessages(target, lifetime, commit) {
  const window = await threadWindow(target, lifetime, commit);
  if (!window) return { error: "conversation_unavailable" };
  const messages = window.items.filter((item) => item.type === "message" && !isDismissedPost(item) && !isProvisionalItem(item))
    .slice(-LATEST).map(({ data }) => ({ role: data.role === "user" ? "user" : "assistant", text: displayText(data.body, 255) }))
    .filter(({ text }) => text);
  return (limit) => mostThatFit(messages.toReversed(), (latest) =>
    ({ status: "looked_up", messages: latest.toReversed(), ...leftOut(messages.length - latest.length) }), limit);
}

/** Null when the review could not be read; `value` is null when the task has none. */
export async function reviewMetadata(target, lifetime, commit, { live = false } = {}) {
  const { deviceId, projectId, taskId } = target;
  const held = () => readCached(reviewAddress(target)).then((record) => record?.value?.review);
  let value = await held();
  const refresh = live || !value;
  if (refresh) {
    const rpc = voiceRpc(target, lifetime, commit, (support) => support?.reviews?.get);
    const repository = createTaskReviewRepository({ deviceId, projectId, taskId, callRpc: rpc, active: lifetime.current });
    if (!await repository.refresh()) return null;
    value = await held();
  }
  return { value: value?.task_id === taskId ? value : null, cached: !refresh };
}

export const reviewDirectoryName = (directory) => directory.name || directory.label || directory.id.split(":").at(-1);

const isChangesList = (value) => Array.isArray(value?.files ?? value?.changes) && !value.read_error;

export async function reviewChanges(target, snapshot, directory, comparison, lifetime, commit) {
  const scope = { ...target, snapshot, directory };
  const address = reviewDiffAddress(scope, comparison);
  const record = await readCached(address);
  if (isChangesList(record?.value)) return record.value;
  const params = { ...reviewDiffParams(scope, comparison), patch: false };
  const rpc = voiceRpc(target, lifetime, commit, (support) => canReviewRead(support?.reviews, params));
  try {
    const answer = await rpc("tasks.review.diff", params);
    if (!isChangesList(answer)) return null;
    // This is the same patch:false listing the task's review page caches.
    await mergeCachedAtomically(address, (held) => !lifetime.current() || held && !held.read_error ? null : answer);
    return answer;
  } catch {
    return null;
  }
}

export function pendingTaskAsks(detail) {
  return unreadAsks(detail.task, detail, true).filter((entry) => entry.ask_pending === true);
}

/** Exactly what a task asks, so that any change to one of its requests shows. */
export const askedExactly = (asks) => asks.map(({ id, body }) => [id, body]);
