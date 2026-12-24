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
import { displayText, PAGE_SIZE } from "./context.js";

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

function comments(timeline) {
  return timeline.filter((entry) => entry.type === "comment" && entry.body && !entry.dismissed)
    .slice(-PAGE_SIZE).map((entry) => ({ role: entry.author?.kind === "user" ? "user" : "other", text: displayText(entry.body, 180) }));
}

export async function readTask(target, lifetime, commit) {
  const result = await taskDetail(target, lifetime, commit);
  if (!result) return { error: "task_unavailable" };
  const { task, timeline = [] } = result.value;
  return { status: "looked_up", cached: result.cached, number: task.number,
    title: displayText(task.title), task_status: task.status, body: displayText(task.body, 640), comments: comments(timeline) };
}

export async function recentMessages(target, lifetime, commit) {
  if (!target.conversationId || !target.threadId) return { error: "conversation_unavailable" };
  const address = threadCacheAddress(target);
  const cached = () => readCached(address).then((record) => record?.value);
  const previous = await cached();
  if (!previous) {
    await syncThreadWindow({ ...target, address, active: lifetime.current, call: voiceRpc(target, lifetime, commit) });
  }
  const window = previous ?? await cached();
  if (!window || window.thread_id !== target.threadId) return { error: "conversation_unavailable" };
  const messages = window.items.filter((item) => item.type === "message" && !isDismissedPost(item) && !isProvisionalItem(item))
    .slice(-PAGE_SIZE).map(({ data }) => ({ role: data.role === "user" ? "user" : "assistant", text: displayText(data.body, 255) }))
    .filter(({ text }) => text);
  return { status: "looked_up", cached: Boolean(previous), messages };
}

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
  return value?.task_id === taskId ? { value, cached: !refresh } : null;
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

export async function cachedRequestRows(taskRows, taskLists) {
  const key = (deviceId, projectId, taskId) => JSON.stringify([deviceId, projectId, taskId]);
  const tracked = new Set(taskLists.flatMap(({ project, tasks }) =>
    tasks.filter((task) => task.has_pending_asks).map(({ id }) => key(project.deviceId, project.id, id))));
  const candidates = taskRows.filter(({ target }) => tracked.has(key(target.deviceId, target.projectId, target.taskId))).slice(0, 40);
  const result = [];
  for (const row of candidates) {
    const { deviceId, projectId, taskId } = row.target;
    const detail = await readTaskRecord(deviceId, projectId, taskId);
    if (!detail?.task) continue;
    for (const entry of pendingTaskAsks(detail)) result.push({
      ...row, key: `request:${row.key}:${entry.id}`, kind: "request", requestId: entry.id,
      text: entry.body, author: entry.author?.kind, pendingSet: pendingTaskAsks(detail).map(({ id }) => id),
    });
  }
  return result;
}
