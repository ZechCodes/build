// What each App settings category mounts, and whose settings they are. Every
// category is its own mount: opening one reads and watches only what it shows.
import { renderArchive } from "../archive.js";
import { renderEnvironmentsSettings } from "../environmentsSettings.js";
import { mountAccountSettings } from "./account.js";
import { mountAppearanceSettings } from "./appearance.js";
import { mountDevicesSettings } from "./devices.js";
import { mountDiagnosticsSettings } from "./diagnostics.js";
import { mountDownloadsSettings } from "./downloads.js";
import { mountInsightsSettings } from "./insights.js";
import { mountNewWorkSettings } from "./newWork.js";
import { mountNotificationSettings } from "./notifications.js";
import { mountTranscriptionSettings } from "./transcription.js";
import { mountVoiceSettings } from "./voice.js";

const ACCOUNT = "Your account";
const THIS_BROWSER = "This browser";
const EVERY_DEVICE = "Every device";

export const APP_SETTINGS_SECTIONS = {
  account: { scope: ACCOUNT, mount: mountAccountSettings },
  insights: { scope: ACCOUNT, mount: mountInsightsSettings },
  appearance: { scope: THIS_BROWSER, mount: mountAppearanceSettings },
  notifications: { scope: THIS_BROWSER, mount: mountNotificationSettings },
  "new-work": { scope: THIS_BROWSER, mount: mountNewWorkSettings },
  "voice-agent": { scope: THIS_BROWSER, mount: mountVoiceSettings },
  transcription: { scope: THIS_BROWSER, mount: mountTranscriptionSettings },
  devices: { scope: ACCOUNT, mount: mountDevicesSettings },
  environments: { scope: EVERY_DEVICE, mount: renderEnvironmentsSettings },
  archive: { scope: EVERY_DEVICE, mount: renderArchive },
  downloads: { scope: ACCOUNT, mount: mountDownloadsSettings },
  diagnostics: { scope: THIS_BROWSER, mount: mountDiagnosticsSettings },
};
