import { readVoiceSettings } from "./settings.js";
import { VOICE_PERMISSION_ROWS, voicePermission } from "./permissionRows.js";

export { VOICE_PERMISSION_ROWS, voicePermission };

const denied = Object.freeze({ status: "denied" });

/** Every disclosure or effect uses the committed policy at its last synchronous
 * boundary. The app supplies the preview revision only from its approval UI. */
export function createVoicePolicy({ account, isCurrent = () => true, selected = () => true, read = () => readVoiceSettings(account) }) {
  async function currentSettings() {
    if (!isCurrent()) return null;
    const settings = await Promise.resolve().then(read).catch(() => null);
    return isCurrent() && settings?.enabled && !settings.policyPending && selected(settings) ? settings : null;
  }

  async function offered(names) {
    const settings = await currentSettings();
    return settings ? names.filter((name) => voicePermission(settings.permissions, name) !== "never") : [];
  }

  async function dispatch(tool, perform, previewRevision) {
    const settings = await currentSettings();
    if (!settings || !isCurrent()) return denied;
    const choice = voicePermission(settings.permissions, tool);
    if (choice === "never") return denied;
    if (previewRevision !== undefined && (choice !== "ask" || settings.revision !== previewRevision)) {
      return { status: "stale" };
    }
    if (choice === "ask" && previewRevision === undefined) return { status: "ask", revision: settings.revision };
    return { status: "ran", value: await perform(settings) };
  }

  async function check(tool) {
    const settings = await currentSettings();
    return { settings, revision: settings?.revision, choice: settings ? voicePermission(settings.permissions, tool) : "never" };
  }

  return { offered, dispatch, check };
}
