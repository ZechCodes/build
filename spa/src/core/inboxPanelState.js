import { projectVisible } from "./spaceView.js";
// A tab keeps its own side panel. Only an actual change publishes a default
// for the next window, so reloading a background tab cannot steal that place.
import { App } from "../appState.js";
import {
  openConversation, selectedConversationKey, selectedProjectsOrigin, selectedTask, subscribeConversation,
} from "./conversationHost.js";
import { deviceKey, routeProjectKey } from "./deviceKey.js";
import { deviceFeedNow } from "./feedRows.js";
import { agentRowForKey, chatRowKey, taskConversationKey, TASK_ROW } from "./inboxConversations.js";
import { layoutState, resetPanelLayout, revealFace, setPanelOpen, subscribeLayout } from "./layoutController.js";
import { initialUiState, uiAddress, updateUiState, writeTabUiState } from "./localUiState.js";
import { hasChatPlace, takePushOpenMark } from "./router.js";
import { chosenChat, openChatRoute, releaseChat, subscribeChat } from "./shell.js";
import { readTasksRecord } from "./trackerCache.js";

const ADDRESS = uiAddress({ view: "inbox", kind: "layout", sub: "panel" });
// initRouter removes this one-shot marker before the cache finishes reading.
const fromPush = takePushOpenMark(globalThis.location?.hash).fromPush;

function selection() {
  const task = selectedTask();
  if (task) return { deviceId: task.deviceId, projectId: task.projectId, taskId: task.taskId };
  const chat = chosenChat();
  if (!chat?.agentId) return null;
  const { deviceId, projectId } = chat.route;
  return { deviceId, projectId, agentId: chat.agentId, preservePageRoute: chat.preservePageRoute };
}

function panelState() {
  const { face, open, effective } = layoutState();
  return { face, visible: effective !== "workspace" || open, selection: selection(), fromProjects: Boolean(selectedProjectsOrigin()) };
}

// Back, a Projects row and an author link can all leave a different chat
// in the URL. Compare the link with this tab's previous URL, independently
// of the panel selection. Never copy a page URL into the browser default.
function pageChat() {
  const route = App.route.route || App.route;
  if (!hasChatPlace(route)) return null;
  return JSON.stringify([routeProjectKey(route), route.workspaceId, route.agent, route.agentView, route.newAgent]);
}

function explicitLink({ value, fromTab }) {
  const link = pageChat();
  return fromPush || (link !== null && (!fromTab || value.link !== link));
}

function recoverPanel() {
  resetPanelLayout();
  releaseChat();
}

async function cachedRow({ deviceId, projectId, agentId, taskId }) {
  const feed = deviceFeedNow(deviceId);
  const projectKey = deviceKey(deviceId, projectId);
  if (!feed?.projects?.some(project => project.projectKey === projectKey)) return null;
  if (agentId) return agentRowForKey(feed, chatRowKey(projectKey, agentId));
  const record = await readTasksRecord(deviceId, projectId);
  const task = record?.tasks?.find(task => task.id === taskId);
  if (!task) return null;
  const row = { kind: TASK_ROW, deviceId, projectId, projectKey, taskId, number: task.number };
  return { ...row, key: taskConversationKey(row) };
}

function restoreSelection(saved, row) {
  if (!row || !projectVisible(row.deviceId, row.projectId)) return releaseChat();
  if (saved.fromProjects) {
    const projectOrigin = { key: row.key, projectKey: row.projectKey };
    return openConversation(row, { focus: false, projectOrigin });
  }
  if (saved.selection.preservePageRoute) return openChatRoute(row.route, { preservePageRoute: true });
  if (row.key !== selectedConversationKey()) return openConversation(row, { focus: false });
}

async function restorePanel(saved, row) {
  if (await restoreSelection(saved, row) === false) throw new Error("Cannot open saved conversation");
  const face = row && saved.face === "detail" ? "detail" : "list";
  revealFace(face, { still: true });
  if (!saved.visible) setPanelOpen(false);
}

function rememberPanel(epoch, publish) {
  let previous;
  const save = (share = true) => {
    if (epoch !== App.accountEpoch) return;
    const next = panelState();
    const signature = JSON.stringify(next);
    if (signature === previous) return;
    previous = signature;
    writeTabUiState(ADDRESS, { ...next, link: pageChat() });
    if (share) void updateUiState(ADDRESS, () => next, () => epoch === App.accountEpoch);
  };
  // A switch within the same rail announces its route just before changing
  // its selection. Read both together, once the whole switch has settled.
  let queued = false;
  const changed = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; save(); });
  };
  subscribeChat(changed);
  subscribeConversation(changed);
  subscribeLayout(changed);
  save(publish);
}

export async function restoreInboxPanel() {
  const epoch = App.accountEpoch;
  let linked;
  try {
    const saved = await initialUiState(ADDRESS);
    linked = explicitLink(saved);
    if (linked || !saved.value) return;
    const row = saved.value.selection ? await cachedRow(saved.value.selection) : null;
    if (epoch === App.accountEpoch) await restorePanel(saved.value, row);
  } catch {
    // A bad record or a failed open must leave a way to choose another chat.
    // If even the read failed, leave an incoming link alone.
    linked ??= explicitLink({ fromTab: false });
    if (epoch === App.accountEpoch && !linked) recoverPanel();
  } finally {
    if (epoch === App.accountEpoch) rememberPanel(epoch, linked);
  }
}
