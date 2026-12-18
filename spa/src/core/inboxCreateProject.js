// A project made from inside the inbox's create modal.
//
// The modal steps aside for the surface that makes projects and comes back
// with the new one chosen. Which surface depends on the device: one that makes
// environments uses the workspace wizard, and any other uses the New project
// sheet. The two hand back differently. The sheet calls back with the project
// it made. The wizard ends by navigating, so its `navigate` option is replaced
// with one that keeps the route it was about to open and stays put. Other
// callers of the wizard are unchanged.
//
// Neither surface reports a cancel. The modal reappears once nothing creating
// is on screen any more. A short settle covers the wizard's own handoff from
// its form to its progress sheet.

import { openNewRepo } from "../sheets/newRepo.js";
import { openCreateWorkspaceWizard } from "./createWorkspaceWizard.js";
import { creationCall } from "./inboxDevices.js";
import { layoutFloats, layoutState, setPanelOpen } from "./layoutController.js";
import { projectRoute } from "./projectModel.js";
import { refreshFeed } from "./taskFeed.js";

/** What is on screen while a creating surface is still open. */
const CREATING_SURFACES = "#scrim.show, #create-scrim, #create-workspace-progress-scrim";
export const SURFACE_SETTLE_MS = 300;

/** The devices whose projects come from the wizard, as inboxView reads them. */
export function wizardSupport(environmentNavigation) {
  const navigation = environmentNavigation || {};
  return navigation.creationSupport || navigation.support || navigation.createSupport || {};
}

const offersWizard = (support, deviceId) =>
  (deviceId ? support[deviceId] === true : Object.values(support).some(Boolean));

/** Call `settled` once no creating surface has been open for a moment. */
function whenSurfacesClose(settled) {
  let timer = null;
  const check = () => {
    if (document.querySelector(CREATING_SURFACES)) {
      clearTimeout(timer);
      timer = null;
      return;
    }
    // Unrelated repaints must not restart the wait between sheets.
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (document.querySelector(CREATING_SURFACES)) return;
      observer.disconnect();
      settled();
    }, SURFACE_SETTLE_MS);
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  check();
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}

// Before the wizard reads its targets and draft, an empty screen means
// "still opening". Only start watching for dismissal after that read.
function watchWizard(wizard, onDone) {
  let disposed = false;
  let stop;
  const watch = error => {
    if (!disposed) stop = whenSurfacesClose(() => onDone(error));
  };
  wizard.ready.then(() => watch(), watch);
  return () => {
    disposed = true;
    if (stop) stop();
    else wizard.detach?.();
  };
}

/** A route the wizard opens, as the project the modal should choose. */
const madeFromRoute = (route) => (route?.projectId && route?.deviceId
  ? { projectId: route.projectId, deviceId: route.deviceId, workspaceId: route.workspaceId || "" }
  : null);

function openWizard(deviceId, made) {
  return openCreateWorkspaceWizard({
    deviceId: deviceId || undefined,
    fixedProject: false,
    navigate: (route) => made(madeFromRoute(route)),
  });
}

function openSheet({ deviceId, devices, support }, made) {
  openNewRepo((project, target) => {
    made({ projectId: project?.id || project?.project_id, deviceId: target.id, name: project?.name || "" });
  }, {
    devices: (devices || []).filter((device) => !support[device.id]),
    defaultDeviceId: deviceId || undefined,
    callRpcFor: creationCall,
  });
}

/**
 * Step aside for project creation, then come back.
 *
 * `onMade({deviceId, projectId, workspaceId?, name?})` is called when a project
 * was made. `onDone()` is called once the creating surface has gone, whether
 * or not anything was made.
 */
export function startNewProject({ deviceId = "", devices = [], environmentNavigation = null, onMade, onDone }) {
  const support = wizardSupport(environmentNavigation);
  const made = (target) => {
    if (target?.projectId && target?.deviceId) onMade(target);
  };
  if (offersWizard(support, deviceId)) return watchWizard(openWizard(deviceId, made), onDone);
  openSheet({ deviceId, devices, support }, made);
  return whenSurfacesClose(onDone);
}

function openLegacyInboxProject({ deviceId, devices, anchor, navigate }) {
  // The legacy sheet sits beneath the floating Inbox.
  const reopenInbox = layoutFloats() && layoutState().open;
  if (reopenInbox) setPanelOpen(false);
  let created = false;
  openSheet({ deviceId, devices, support: {} }, target => {
    created = true;
    navigate(projectRoute({ id: target.projectId, deviceId: target.deviceId }));
    void refreshFeed(target.deviceId);
  });
  whenSurfacesClose(() => {
    if (created || !anchor.isConnected) return;
    if (reopenInbox) setPanelOpen(true);
    anchor.focus({ preventScroll: true });
  });
}

/** Open creation directly from Inbox, retaining the legacy sheet for older devices. */
export function openInboxProject({ deviceId, devices, anchor, navigate }) {
  return openCreateWorkspaceWizard({
    deviceId: deviceId || undefined,
    projectOnly: true,
    opener: anchor,
    navigate,
    onUnsupported: () => openLegacyInboxProject({ deviceId, devices, anchor, navigate }),
  });
}
