// A tab keeps its own side panel. Only an actual change publishes a default
// for the next window, so reloading a background tab cannot steal that place.
import { App } from "../appState.js";
import { openConversation, selectedConversationKey, selectedTask, subscribeConversation } from "./conversationHost.js";
import { deviceKey, routeProjectKey } from "./deviceKey.js";
import { deviceFeedNow } from "./feedRows.js";
import { chatRowKey, everyAgentRow, taskConversationKey, TASK_ROW } from "./inboxConversations.js";
import { layoutState, revealFace, setPanelOpen, subscribeLayout } from "./layoutController.js";
import { initialUiState, uiAddress, updateUiState, writeTabUiState } from "./localUiState.js";
import { hasChatPlace, takePushOpenMark } from "./router.js";
import { chosenChat, releaseChat } from "./shell.js";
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
  return { deviceId, projectId, agentId: chat.agentId };
}

function panelState() {
  const { face, open, effective } = layoutState();
  return { face, visible: effective !== "workspace" || open, selection: selection() };
}

// Back keeps the chat mounted and can leave its agent in the URL. Only a
// reload of that same place may restore the list over a named conversation.
function explicitLink({ value, fromTab }) {
  const route = App.route.route || App.route;
  if (fromPush || route.newAgent || route.agentView) return true;
  if (!hasChatPlace(route)) return false;
  const saved = value?.selection;
  return !fromTab || saved?.agentId !== route.agent || routeProjectKey(saved) !== routeProjectKey(route);
}

async function cachedRow({ deviceId, projectId, agentId, taskId }) {
  const feed = deviceFeedNow(deviceId);
  const projectKey = deviceKey(deviceId, projectId);
  if (!feed?.projects?.some(project => project.projectKey === projectKey)) return null;
  if (agentId) return everyAgentRow(feed).find(row => row.key === chatRowKey(projectKey, agentId));
  const record = await readTasksRecord(deviceId, projectId);
  if (!record?.tasks?.some(task => task.id === taskId)) return null;
  const row = { kind: TASK_ROW, deviceId, projectId, projectKey, taskId };
  return { ...row, key: taskConversationKey(row) };
}

function restorePanel(saved, row) {
  if (row && row.key !== selectedConversationKey()) openConversation(row, { focus: false });
  if (!row) releaseChat();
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
    writeTabUiState(ADDRESS, next);
    if (share) void updateUiState(ADDRESS, () => next, () => epoch === App.accountEpoch);
  };
  save(publish);
  subscribeConversation(() => save());
  subscribeLayout(() => save());
}

export async function restoreInboxPanel() {
  const epoch = App.accountEpoch;
  const saved = await initialUiState(ADDRESS);
  const linked = explicitLink(saved);
  const row = !linked && saved.value?.selection ? await cachedRow(saved.value.selection) : null;
  if (epoch !== App.accountEpoch) return;
  if (!linked && saved.value) restorePanel(saved.value, row);
  rememberPanel(epoch, linked);
}
