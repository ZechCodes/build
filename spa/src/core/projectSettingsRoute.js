// The bare route selects General on desktop and is the section index on a phone.
export const PROJECT_SETTINGS = "settings";
export const PROJECT_SETTINGS_SECTIONS = new Map([
  ["general", "General"],
  ["sources", "Sources"],
  ["agent-defaults", "Agent defaults"],
  ["secrets", "Secrets"],
  ["webhooks", "Webhooks"],
  ["lifecycle", "Project lifecycle"],
]);

export const projectSettingsRoute = (deviceId, projectId) => ({
  name: "project", deviceId, projectId, tab: PROJECT_SETTINGS,
});

export const projectSettingsLinkId = (deviceId, projectId) =>
  `project-settings-${encodeURIComponent(deviceId)}/${encodeURIComponent(projectId)}`;

export const projectSettingsSection = (section) => PROJECT_SETTINGS_SECTIONS.has(section) ? section : "general";
export const isProjectSettings = (route) => route?.name === "project" && route.tab === PROJECT_SETTINGS;
