// The panels a machine's own settings page stands up for what its bridge owns.
//
// Every one of them is an answer from that one machine, so they all ask on the
// page's own connection and paint from the cache meanwhile. Which panels there
// are, and the category each is under, is a list, so adding another is a line
// here and no page learns the order by hand.

import { contextFor } from "../core/deviceContexts.js";
import { agentModesPanelHtml, mountAgentModes } from "../core/agentModes.js";
import { defaultHarnessPanelHtml, mountDefaultHarness } from "../core/defaultHarness.js";
import { isolationPanelHtml, mountDeviceIsolation } from "../core/isolation.js";
import { mountProjectAgentSetting, projectAgentPanelHtml } from "../core/projectAgentSetting.js";
import { agentRolesPanelHtml, mountAgentRoles } from "../core/agentRolesPanel.js";
import { mountTranscription, transcriptionPanelHtml } from "../core/transcriptionPanel.js";
import { mountWatchSetting, watchSettingPanelHtml } from "../core/watchSetting.js";
import { mountWorkspaceLifecycleSetting, workspaceLifecyclePanelHtml } from "../core/workspaceLifecycleSetting.js";

/** The panels this machine's bridge owns: each states its own markup and mounts
 *  itself on the page's connection, so they are stood up in one pass. */
const BRIDGE_PANELS = [
  { category: "agents", html: agentModesPanelHtml, mount: mountAgentModes },
  { category: "agents", html: defaultHarnessPanelHtml, mount: mountDefaultHarness },
  { category: "project-agent", html: projectAgentPanelHtml, mount: mountProjectAgentSetting },
  { category: "models", html: agentRolesPanelHtml, mount: mountAgentRoles },
  { category: "isolation", html: isolationPanelHtml, mount: mountDeviceIsolation },
  // Whether this machine watches what its agents file (#65). The bridge holds
  // it because the bridge is what decides, at the moment an agent files.
  { category: "tasks", html: watchSettingPanelHtml, mount: mountWatchSetting },
  // When a workspace is quiet, and whether quiet ones lose their build output
  // (#167). The reclaim service acts on them with no browser open.
  { category: "workspaces", html: workspaceLifecyclePanelHtml, mount: mountWorkspaceLifecycleSetting },
  // What turns a recording into text on this machine (#556).
  { category: "transcription", html: transcriptionPanelHtml, mount: mountTranscription },
];

/** The account's copy of what this machine offers is what these panels have
 *  just changed, so the registry is told to ask again. Guarded twice over: the
 *  device page opens its own connection and may be looking at a machine the app
 *  holds no context for, and a refused re-read is the catalog's business, not
 *  this save's — the panel has its confirmation either way. */
async function refreshAccountCatalog(deviceId) {
  try {
    await contextFor(deviceId)?.refreshModelCatalog();
  } catch {
    // The next surface that asks this machine for its harnesses reads it again.
  }
}

/** Where each panel stands. The hosts stay while the panels in them are rebuilt,
 *  so which category is shown survives a reconnect. */
export const devicePanelHostsHtml = () =>
  BRIDGE_PANELS.map(({ category }) => `<div data-settings-category="${category}"></div>`).join("");

/**
 * Paint and wire every panel about `device`, on `callRpc`, in the hosts
 * `bridgeHost` holds. `deviceName` answers with the current label, which can
 * change while the page stays open.
 */
export function standUpDevicePanels({ bridgeHost, callRpc, device, deviceName = () => device.name }) {
  const hosts = [...bridgeHost.children];
  const options = { callRpc, deviceId: device.id, deviceName, onSaved: () => refreshAccountCatalog(device.id) };
  BRIDGE_PANELS.forEach((panel, index) => { hosts[index].innerHTML = panel.html(); });
  void Promise.allSettled(BRIDGE_PANELS.map((panel, index) => panel.mount(hosts[index], options)));
  return () => {
    for (const host of hosts) host.innerHTML = "";
  };
}
