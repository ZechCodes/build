// Every device's connection as it stands now, in the words the connection menu
// uses. It draws nothing: the menu and a device's overview both read it here.
import { App } from "../appState.js";
import { deviceRecoverySnapshot, onDeviceRecoveryChanged } from "../connection.js";
import { settingsAvailable } from "./connectionMenuRows.js";
import { connectionStatus, isRestoringInPlace } from "./connectionStatusModel.js";
import { liveContexts, onDeviceStateChanged, openedContext } from "./deviceContexts.js";
import { onHttpPreferencesChanged } from "./httpConnections.js";
import { isPairingConnecting, onPairingChanged } from "./pendingPairing.js";

const customHttpSources = new Set(["personal", "manual", "direct"]);

function activePath(context) {
  const session = context?.session;
  if (session?.transport !== "http") return context?.peerLink?.transportPath?.() || null;
  if (session.transportSource === "hosted") return "tunnel";
  return customHttpSources.has(session.transportSource) ? "custom" : null;
}

/** Whether a device is reached over hosted HTTPS now, which Cloudflare can read. */
export const isOnHostedHttps = (deviceId) => activePath(openedContext(deviceId)) === "tunnel";

function idleLabel(device) {
  if (isPairingConnecting(device)) return "Connecting…";
  if (!settingsAvailable(device)) return "Offline";
  const unsupported = openedContext(device.id)?.unsupported;
  if (unsupported === "bridge") return "Update required";
  if (unsupported === "app") return "Reload required";
  return "Offline";
}

function devicesNow() {
  const live = new Map(liveContexts().map((context) => [context.deviceId, context]));
  return App.devices.map((device) => {
    const context = live.get(device.id);
    return {
      id: device.id,
      name: device.name,
      live: live.has(device.id),
      restoring: isRestoringInPlace(context),
      path: activePath(context),
      hostname: context?.session?.transportHostname,
      idleLabel: context ? undefined : idleLabel(device),
    };
  });
}

/** The whole of what the ring and its menu say (core/connectionStatusModel.js). */
export const connectionsNow = () => connectionStatus({ devices: devicesNow(), recoveries: deviceRecoverySnapshot() });

export const connectionRowOf = (deviceId) =>
  connectionsNow().rows.find((row) => row.id === deviceId) ?? { label: "Offline" };

/** Hear every move of a connection except the devices list's own changes and a
 *  countdown's seconds. */
export function onConnectionsChanged(heard) {
  const stops = [onDeviceRecoveryChanged, onDeviceStateChanged, onHttpPreferencesChanged, onPairingChanged].map((listen) => listen(heard));
  return () => { for (const stop of stops) stop(); };
}
