// Explicit returns keep the project's last face; ordinary project links keep
// opening Tasks. This belongs to local UI state, separate from file replicas.
import { projectLayoutCacheId } from "./directoryScope.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { isProjectSettings } from "./projectSettingsRoute.js";
import { projectRoute } from "./projectModel.js";
import { PAGE_TAB } from "./projectPages/route.js";

const FACES = new Set(["tasks", "changes", "files"]);
const isPage = (route) => route?.tab === PAGE_TAB && typeof route.pageId === "string";
const standsOnFace = (route) => FACES.has(route?.tab) || isPage(route);
const pendingWrites = new Map();
const addressOf = (route) => uiAddress({
  deviceId: route.deviceId, entityId: projectLayoutCacheId(route.projectId),
  view: "project", kind: "rail", sub: "return",
});
const keyOf = (route) => JSON.stringify([route.deviceId, route.projectId]);

function filesPlace(route) {
  return {
    ...(route.file ? { file: route.file } : {}),
    ...(route.file && Number.isInteger(route.line) && route.line > 0 ? { line: route.line } : {}),
  };
}

function sourcePlace(route, tab) {
  const place = tab === "changes" ? { ...(route.commit ? { commit: route.commit } : {}) } : filesPlace(route);
  return { tab, ...(route.sourceId ? { sourceId: route.sourceId } : {}), ...place };
}

function locationOf(route) {
  if (isPage(route)) return { tab: PAGE_TAB, pageId: route.pageId };
  const tab = FACES.has(route.tab) ? route.tab : "tasks";
  if (tab === "tasks") return { tab, ...(route.view ? { view: route.view } : {}) };
  return sourcePlace(route, tab);
}

async function storeLocation(route, location) {
  const record = watchUiState(addressOf(route), () => {});
  try {
    await record.write(location);
    return true;
  } finally {
    record.dispose();
  }
}

export function rememberProjectRailRoute(route) {
  if (route?.name !== "project" || !route.deviceId || !route.projectId || isProjectSettings(route)) return Promise.resolve(false);
  const key = keyOf(route);
  const location = locationOf(route);
  const write = (pendingWrites.get(key) || Promise.resolve())
    .then(() => storeLocation(route, location)).catch(() => false);
  pendingWrites.set(key, write);
  void write.then(() => { if (pendingWrites.get(key) === write) pendingWrites.delete(key); });
  return write;
}

export async function projectReturnRoute(project) {
  const route = projectRoute(project);
  if (!route.deviceId || !route.projectId) return route;
  await pendingWrites.get(keyOf(route));
  const record = watchUiState(addressOf(route), () => {});
  try {
    const saved = await record.ready;
    return standsOnFace(saved) ? { ...route, ...locationOf(saved) } : route;
  } finally {
    record.dispose();
  }
}
