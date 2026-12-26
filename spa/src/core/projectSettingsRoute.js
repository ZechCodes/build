// The bare route selects General on desktop and is the section index on a phone.
export const PROJECT_SETTINGS = "settings";
export const PROJECT_SETTINGS_SECTIONS = new Map([
  ["general", "General"],
  ["sources", "Sources"],
  ["workspaces", "Workspaces"],
  ["agent-defaults", "Agent defaults"],
  ["secrets", "Secrets"],
  ["webhooks", "Webhooks"],
  ["lifecycle", "Project lifecycle"],
]);

export const projectSettingsRoute = (deviceId, projectId) => ({
  name: "project", deviceId, projectId, tab: PROJECT_SETTINGS,
});

/** Where the project's workspaces are managed (#403). */
export const projectWorkspacesRoute = (deviceId, projectId) => ({
  ...projectSettingsRoute(deviceId, projectId), section: "workspaces",
});

export const projectSettingsLinkId = (deviceId, projectId) =>
  `project-settings-${encodeURIComponent(deviceId)}/${encodeURIComponent(projectId)}`;

export const projectSettingsSection = (section) => PROJECT_SETTINGS_SECTIONS.has(section) ? section : "general";
export const isProjectSettings = (route) => route?.name === "project" && route.tab === PROJECT_SETTINGS;

/** The pages to offer, as `[id, label]`. One for a feature the device's bridge
 *  has not advertised is offered only while it is the page that stands. */
export const offeredProjectSections = (selected, supports) =>
  [...PROJECT_SETTINGS_SECTIONS].filter(([id]) => id === selected || id !== "webhooks" || supports.webhooks);
