import { bindThemeControl, loadThemePreference, themeControlHtml } from "../../core/theme.js";

export function mountAppearanceSettings({ root }) {
  root.innerHTML = `
    <div class="panel">
      <p class="settings-intro">System follows your OS, and keeps following it — including when it turns dark at dusk.</p>
      ${themeControlHtml(loadThemePreference())}
    </div>`;
  bindThemeControl(root.querySelector("#themepick"));
}
