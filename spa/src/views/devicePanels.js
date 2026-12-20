// The panels a machine's own settings page stands up: the projects it holds
// and the settings its bridge owns.
//
// Every one of them is an answer from that one machine, so they are all mounted
// on the page's own connection and none of them exists until the machine is
// answering. Which panels there are is a list, so adding another is a line
// here and no page learns the order by hand.

import { contextFor } from "../core/deviceContexts.js";
import { refreshFeed } from "../core/taskFeed.js";
import { deviceProjectsPanelHtml, mountDeviceProjects } from "./deviceProjects.js";
import { agentModesPanelHtml, mountAgentModes } from "../core/agentModes.js";
import { defaultHarnessPanelHtml, mountDefaultHarness } from "../core/defaultHarness.js";
import { isolationPanelHtml, mountDeviceIsolation } from "../core/isolation.js";
import { mountProjectAgentSetting, projectAgentPanelHtml } from "../core/projectAgentSetting.js";
import { agentRolesPanelHtml, mountAgentRoles } from "../core/agentRolesPanel.js";
import { mountWatchSetting, watchSettingPanelHtml } from "../core/watchSetting.js";
import { mountWorkspaceLifecycleSetting, workspaceLifecyclePanelHtml } from "../core/workspaceLifecycleSetting.js";

/** The panels this machine's bridge owns: each states its own markup and mounts
 *  itself on the page's connection, so they are stood up in one pass. */
const BRIDGE_PANELS = [
  { html: agentModesPanelHtml, mount: mountAgentModes },
  { html: defaultHarnessPanelHtml, mount: mountDefaultHarness },
  { html: projectAgentPanelHtml, mount: mountProjectAgentSetting },
  { html: agentRolesPanelHtml, mount: mountAgentRoles },
  { html: isolationPanelHtml, mount: mountDeviceIsolation },
  // Whether this machine watches what its agents file (#65). The bridge holds
  // it because the bridge is what decides, at the moment an agent files.
  { html: watchSettingPanelHtml, mount: mountWatchSetting },
  // When a workspace is quiet, and whether quiet ones lose their build output
  // (#167). The reclaim service acts on them with no browser open.
  { html: workspaceLifecyclePanelHtml, mount: mountWorkspaceLifecycleSetting },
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

/**
 * Paint and wire every panel about `device`, on `callRpc`.
 *
 * `deviceName` answers with the current label, which can change while the page
 * stays open.
 *
 * The markup is rebuilt on each call, so a reconnect starts from what the
 * machine says now and not from the last connection's refusal.
 */
export function standUpDevicePanels({ projectsHost, bridgeHost, callRpc, device, deviceName = () => device.name }) {
  projectsHost.innerHTML = deviceProjectsPanelHtml();
  bridgeHost.innerHTML = BRIDGE_PANELS.map((panel) => panel.html()).join("");
  const mounts = [mountDeviceProjects(projectsHost, {
    callRpc,
    deviceId: device.id,
    deviceName: device.name,
    // The rail is where the new project is looked for next: the app's own
    // context for this machine reads it again. It has none while the machine
    // has never answered the app itself, and then there is nothing to re-read.
    onProjectCreated: (_project, target) => refreshFeed(target.id),
  })];
  const options = { callRpc, deviceId: device.id, deviceName, onSaved: () => refreshAccountCatalog(device.id) };
  for (const panel of BRIDGE_PANELS) mounts.push(panel.mount(bridgeHost, options));
  void Promise.allSettled(mounts);
  return () => {
    projectsHost.innerHTML = "";
    bridgeHost.innerHTML = "";
  };
}
