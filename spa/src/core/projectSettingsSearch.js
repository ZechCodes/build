// The settings of a device's projects, as its settings search finds them: each
// project by its name, and every page of its settings. They are said from the
// cached project list, so they are found while the device is away.
import { deviceProjectSettingsRoute } from "./deviceSettingsRoute.js";
import { offeredProjectSections } from "./projectSettingsRoute.js";
import { deviceProjectsAddress, watchSettingsRecord } from "./settingsRecords.js";
import { visibleProjects } from "./spaceView.js";
import { settingsSearch } from "./settingsSearch.js";
import { webhookSupportAddress } from "./webhookCache.js";

const PAGE_SYNONYMS = {
  general: "name rename environment space status",
  sources: "repositories folders git remote branch",
  workspaces: "checkouts worktrees",
  "agent-defaults": "isolation compaction worktree rift",
  secrets: "environment variables keys tokens grants",
  webhooks: "hooks http inbound events",
  lifecycle: "archive delete hide stalled tasks",
};

const PLACE = "Projects";

const projectEntries = (deviceId, supports) => ({ project_id: id, name }) => [
  { name, synonyms: "project settings", control: null, place: PLACE, route: deviceProjectSettingsRoute(deviceId, id) },
  ...offeredProjectSections(null, supports).map(([page, label]) => ({
    name: label,
    synonyms: `${name} ${PAGE_SYNONYMS[page]}`,
    control: null,
    place: `${PLACE} › ${name}`,
    route: deviceProjectSettingsRoute(deviceId, id, page),
  })),
];

// The entries are of no category of the device's: its word would make every
// page of every project answer to "projects".
const NO_CATEGORIES = new Map();

/** `{ search(query), dispose() }` over the projects the cache holds for a device. */
export function watchProjectSettingsSearch(deviceId) {
  let projects = [];
  let supports = { webhooks: false };
  const records = [
    watchSettingsRecord(deviceProjectsAddress(deviceId), (held) => { projects = Array.isArray(held) ? held : []; }),
    watchSettingsRecord(webhookSupportAddress(deviceId), (held) => { supports = { webhooks: held?.supported === true }; }),
  ];
  return {
    search: (query) => settingsSearch(NO_CATEGORIES, visibleProjects(projects, deviceId).flatMap(projectEntries(deviceId, supports)))(query),
    dispose: () => { for (const record of records) record.dispose(); },
  };
}
