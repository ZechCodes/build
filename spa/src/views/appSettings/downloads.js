import { fetchDownloads, mintInstallCommand } from "../../api.js";
import { isDevelopmentChannel } from "../../core/developmentInstallation.js";
import { downloadsPlaceholderHtml, mountDownloads } from "../../core/downloads.js";
import { currentPlatformKey } from "../../core/platform.js";

export function mountDownloadsSettings({ root }) {
  root.innerHTML = `
    <div class="panel">
      <p class="settings-intro">${isDevelopmentChannel() ? "Dev bridges use a separately authorized source build." : "Install the bridge on another machine, or update this one."}</p>
      ${downloadsPlaceholderHtml()}
    </div>`;
  // The same block the first-run gate mounts. Its own api answer fills it, so
  // the page is not held on that round trip.
  void mountDownloads(root, {
    fetchDownloads,
    mintInstallCommand,
    platformKey: currentPlatformKey(),
    clipboard: navigator.clipboard,
  });
}
