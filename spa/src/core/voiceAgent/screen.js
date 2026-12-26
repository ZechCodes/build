// What stands on the user's screen: the open chat, the page in the workspace
// area, and which of the two is in front. Names, places and paths only. What a
// file, a diff or a terminal says is never part of it.
import { App } from "../../appState.js";
import { showsInPanel } from "../alertModel.js";
import { appSettingsCategory, APP_SETTINGS_CATEGORIES } from "../appSettingsRoute.js";
import { selectedChatPlace, selectedConversationKey } from "../conversationHost.js";
import { DEVICE_SETTINGS_CATEGORIES, deviceSettingsCategory, openDeviceProject } from "../deviceSettingsRoute.js";
import { layoutState, paneShown } from "../layoutController.js";
import { pageBesidePanel } from "../layoutModel.js";
import { readCached } from "../localCache.js";
import { needsYouAlerts } from "../needsYouAlerts.js";
import { libraryAddress } from "../projectPages/records.js";
import { PROJECT_SETTINGS_SECTIONS, projectSettingsSection } from "../projectSettingsRoute.js";
import { consoleSizeShown } from "../shell.js";
import { needsYouShown } from "../trackerDashboardRender.js";
import { displayText } from "./displayText.js";

const TEXT_BYTES = 240;

const HIDDEN = Object.freeze({ hidden: true });

const allowed = (deviceId, { devices }) => devices.some(({ id }) => id === deviceId);

/** The parts that are known, each text no longer than there is room for. */
const known = (parts) => Object.fromEntries(Object.entries(parts).filter(([, value]) => value || value === 0)
  .map(([key, value]) => [key, typeof value === "string" ? displayText(value, TEXT_BYTES) : value]));

const rowAt = (rows, place) => rows.find(({ target }) => Object.entries(place).every(([part, id]) => target[part] === id));

// ─── The chat panel ──────────────────────────────────────────────────────────

/** What each kind of chat is called, and what tells it from another. */
const CHATS = {
  task: { shows: "task_chat", fields: ["id", "number", "name"] },
  project: { shows: "project_thread", fields: ["id", "name", "project"] },
  agent: { shows: "agent_chat", fields: ["id", "name"] },
};
const chatKind = (place, row) => row?.target.projectAgent ? CHATS.project : CHATS[place.kind];

function chatPanel(place, directory) {
  if (!place) return null;
  if (!allowed(place.deviceId, directory)) return HIDDEN;
  const { sources, describe } = directory;
  const key = selectedConversationKey();
  const row = [...sources.tasks, ...sources.agents].find((listed) => listed.key === key);
  const { shows, fields } = chatKind(place, row);
  const described = row ? describe(row) : {};
  return known({ shows, ...Object.fromEntries(fields.map((field) => [field, described[field]])) });
}

// ─── The workspace area ──────────────────────────────────────────────────────

const project = ({ deviceId, projectId }) => ({ of: "project", rows: "projects", at: { deviceId, projectId } });
const workspace = ({ deviceId, projectId, workspaceId }) =>
  ({ of: "workspace", rows: "workspaces", at: { deviceId, projectId, workspaceId } });
const task = ({ deviceId, projectId, taskId }) => ({ of: "task", rows: "tasks", at: { deviceId, projectId, taskId } });
const device = ({ id }) => ({ of: "device", rows: "devices", at: { deviceId: id } });
const branch = (route) => ({ of: "branch", name: route.branch });

const taskPage = (route) => ({ page: "Task", owner: task(route) });
const filesPage = ({ file, line }) => ({ page: "Files", file, line });
const changesPage = ({ commit, path, line }) => ({ page: "Changes", commit, file: path, line });
const settingsPage = (owner, section) => ({ page: "Project settings", section: PROJECT_SETTINGS_SECTIONS.get(section), owner });

async function madePage(route) {
  const library = (await readCached(libraryAddress(route)))?.value;
  return { page: library?.pages?.find(({ id }) => id === route.pageId)?.title || "Page" };
}

const reviewPage = ({ review, ...route }) => ({ page: "Review", view: review.view ?? "changes", revision: review.revision,
  commit: review.commit, file: review.path, line: review.line, owner: task(route) });

const PROJECT_TABS = {
  tasks: ({ view = "dashboard" }) => ({ page: "Tasks", view }),
  files: filesPage,
  changes: changesPage,
  settings: (route) => settingsPage(project(route), projectSettingsSection(route.section)),
  page: madePage,
};
const WORKSPACE_TABS = {
  tasks: (route) => route.taskId ? taskPage(route) : { page: "Tasks", view: route.view ?? "list" },
  files: filesPage,
  changes: changesPage,
};
const BRANCH_TABS = { files: filesPage, changes: changesPage };

/** The page of a tab. Its owner is the tab's own, unless the page has another. */
const inTab = (tabs, owner) => async (route) => ({ owner: owner(route), ...await tabs[route.tab]?.(route) });

function devicePage(route) {
  const open = openDeviceProject(route);
  return open ? settingsPage(project({ deviceId: route.id, projectId: open.projectId }), open.page)
    : { page: "Settings", section: DEVICE_SETTINGS_CATEGORIES.get(deviceSettingsCategory(route)), owner: device(route) };
}

/** What each route draws, by the name the user sees on it. */
const PAGES = {
  project: inTab(PROJECT_TABS, project),
  workspace: inTab(WORKSPACE_TABS, workspace),
  branch: inTab(BRANCH_TABS, branch),
  trackerTask: (route) => route.review ? reviewPage(route) : taskPage(route),
  task: () => ({ page: "Task" }),
  account: (route) => ({ page: "Settings", section: APP_SETTINGS_CATEGORIES.get(appSettingsCategory(route)) }),
  device: devicePage,
  deviceDashboard: (route) => route.project
    ? { page: "Project overview", owner: project({ deviceId: route.id, projectId: route.project }) }
    : { page: "Device overview", owner: device(route) },
  capture: () => ({ page: "Capture" }),
};

/** What a page belongs to. One voice has no row for goes without a name. */
function ownerOf(owner, { sources, describe }) {
  if (!owner?.rows) return owner && known(owner);
  const row = rowAt(sources[owner.rows], owner.at);
  if (!row) return null;
  const { id, number, name } = describe(row);
  return known({ of: owner.of, id, number, name });
}

/** A page about a device names it `id`, and one about work on it `deviceId`. */
const deviceOf = ({ name, id, deviceId }) => name.startsWith("device") ? id : deviceId;

/** A terminal over the whole page leaves only the page's name to tell. */
function withConsole({ page, ...details }, owner, size) {
  if (size === "full") return { page: "Terminal", ...owner, covered_page: page };
  return { page, ...owner, ...details, ...(size === "half" && { terminal_open: true }) };
}

async function workspaceArea(route, directory, size) {
  const deviceId = deviceOf(route);
  if (deviceId && !allowed(deviceId, directory)) return HIDDEN;
  const { owner, ...shown } = await PAGES[route.name]?.(route) ?? {};
  return shown.page ? withConsole(known(shown), ownerOf(owner, directory), size) : null;
}

// ─── What is in front ────────────────────────────────────────────────────────

const pageInSight = () => !paneShown("panel") || pageBesidePanel(layoutState());

/** `inbox` is a phone's list of chats, over both. */
const inFront = (chat, page) => chat && page ? "both" : chat ? "chat" : page ? "workspace" : "inbox";

const behind = (area, seen) => area && !seen ? { ...area, open_behind: true } : area;

// ─── Where questions show ────────────────────────────────────────────────────

const inThread = (at, place) => ({ at, deviceId: place.deviceId, shows: (alert) => showsInPanel(alert, place) });

/** Where the page itself shows questions: on a task, or listed under Needs you. */
function pagePlaces({ name, deviceId, projectId, workspaceId, taskId, tab }) {
  if (taskId) return [inThread("workspace_area", { kind: "task", deviceId, taskId })];
  if (!["project", "workspace"].includes(name) || tab !== "tasks" || !needsYouShown()) return [];
  const listed = new Set(needsYouAlerts(deviceId, { projectId, workspaceId }).map(({ id }) => id));
  return [{ at: "workspace_area", deviceId, shows: ({ id }) => listed.has(id) }];
}

/** The screen as voice is told of it, and the `places` on it that show
 * questions. A place the user's settings hide from voice is none of them. */
export async function readScreen(directory) {
  const route = App.route ?? { name: "inbox" };
  const chat = selectedChatPlace();
  const size = consoleSizeShown();
  const [chatSeen, pageSeen] = [Boolean(chat) && paneShown("detail"), pageInSight()];
  const [panel, area] = [chatPanel(chat, directory), await workspaceArea(route, directory, size)];
  const places = [
    ...(chatSeen && panel !== HIDDEN ? [inThread("chat_panel", chat)] : []),
    ...(pageSeen && area && area !== HIDDEN && size !== "full" ? pagePlaces(route) : []),
  ];
  return { places, shown: { in_front: inFront(chatSeen, pageSeen), chat_panel: behind(panel, chatSeen), workspace_area: behind(area, pageSeen) } };
}
