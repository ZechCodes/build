import { App } from "../../appState.js";
import { authenticatedAccountId } from "../../core/accountIdentity.js";
import { saveLegacyVoiceFlag, watchLegacyVoiceFlag } from "../../core/voiceAgent/legacyPreference.js";

export function mountVoiceSettings(root, { registerDispose, isCurrent }) {
  const accountId = authenticatedAccountId();
  if (!accountId) return;
  const epoch = App.accountEpoch;
  const current = () => isCurrent() && epoch === App.accountEpoch && accountId === authenticatedAccountId();
  root.innerHTML = `
    <h2>Voice agent (experimental)</h2>
    <label><input id="voice-proof-enabled" type="checkbox" disabled> Enable experimental voice</label>
    <p class="settings-intro">Start voice from the workspace header or the bottom strip on a phone.</p>`;
  const toggle = root.querySelector("#voice-proof-enabled");
  registerDispose(watchLegacyVoiceFlag(accountId, (enabled) => {
    toggle.checked = enabled;
    toggle.disabled = false;
  }, current));
  toggle.onchange = async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    const saved = await saveLegacyVoiceFlag(accountId, enabled, current).catch(() => false);
    if (!saved && current()) { toggle.checked = !enabled; toggle.disabled = false; }
  };
}
