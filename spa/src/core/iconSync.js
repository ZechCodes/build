import { onBridgeGreeted } from "./changeEvents.js";
import { liveContexts } from "./deviceContexts.js";
import { onIconsChangedPush } from "./iconEvents.js";
import { iconSession, refreshIcons } from "./identityIcons.js";
import { failedIconUrl, watchAllIcons } from "./iconStore.js";
import { repaintIcons } from "./harnessIcon.js";
import { onSyncReturn } from "./visibility.js";

function sync(deviceId) {
  if (!deviceId) return;
  const { call, active } = iconSession(deviceId);
  void refreshIcons(deviceId, call, active).catch(() => {}); // A failed list keeps the last offline copy.
}

function failed(event) {
  if (!event.target?.matches?.("img.identity-image")) return;
  const deviceId = failedIconUrl(event.target.src);
  if (deviceId) repaintIcons(deviceId);
}

export function startIconSync() {
  const stops = [
    onBridgeGreeted(sync),
    onIconsChangedPush(sync),
    onSyncReturn(() => {
      for (const { deviceId, adapter } of liveContexts()) if (adapter?.capabilities.icons?.v1) sync(deviceId);
    }),
    watchAllIcons(repaintIcons),
  ];
  document.addEventListener("error", failed, true);
  return () => {
    stops.forEach(stop => stop());
    document.removeEventListener("error", failed, true);
  };
}
