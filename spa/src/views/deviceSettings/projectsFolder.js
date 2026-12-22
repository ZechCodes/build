// Where a machine keeps new projects and cloned repositories.
import { $ } from "../../dom.js";
import { deviceOverviewRoute } from "../../core/deviceDashboardRoute.js";
import { hashFromRoute } from "../../core/router.js";
import { esc } from "../../core/text.js";
import { openBrowser } from "../../sheets/browser.js";

const overviewHref = (deviceId) => esc(hashFromRoute(deviceOverviewRoute(deviceId)));

export const projectsFolderHtml = (name, deviceId) => `<div class="panel">
      <h3>Projects folder</h3>
      <p class="dim">New projects and cloned repositories will be kept in this folder on <span id="device-projects-device-name">${esc(name)}</span>. Existing projects stay where they are.</p>
      <div class="projfolder"><code id="device-projects-path">Loading…</code>
        <button class="btn" id="device-projects-change" disabled>Choose folder…</button></div>
      <p id="device-projects-status" role="status" aria-live="polite"></p>
      <p><a id="device-projects-overview" href="${overviewHref(deviceId)}">See this device’s projects</a></p>
    </div>`;

/** `record` is the cached device settings, `connection` the page's own. */
export function mountProjectsFolder(root, { deviceId, deviceName, connection, isActive, write }) {
  const label = root.querySelector("#device-projects-path");
  const change = root.querySelector("#device-projects-change");
  const status = root.querySelector("#device-projects-status");
  let path = null;
  let savingOn = null;
  let browserOpen = false;

  const allowChange = () => { change.disabled = !(path && connection.isUp()); };
  const show = (saved) => {
    path = saved;
    label.textContent = path || "Unavailable";
    allowChange();
  };
  const closeBrowser = () => {
    if (browserOpen) $("#scrim").classList.remove("show");
    browserOpen = false;
  };
  const isSaving = () => Boolean(savingOn?.());

  const save = async (chosen) => {
    if (!isActive() || isSaving()) return;
    const current = connection.holding();
    savingOn = current;
    try {
      const settings = await connection.call("settings.set", { projects_dir: chosen });
      if (!current()) return;
      await write(settings);
      if (!current()) return;
      status.textContent = "Saved. New projects will use this folder.";
      closeBrowser();
    } catch (error) {
      if (current()) ($("#berr") || status).textContent = error.message;
    } finally {
      if (savingOn === current) savingOn = null;
    }
  };

  change.onclick = () => {
    browserOpen = true;
    void openBrowser({
      title: `Choose a projects folder on ${deviceName()}`,
      deviceId,
      gitOnly: false,
      fallbackFromMissingStart: true,
      startPath: label.textContent,
      callRpc: connection.call,
      onChoose: save,
      onCancel: closeBrowser,
    });
  };

  return {
    show,
    allowChange,
    closeBrowser,
    /** What stands where a folder would, while none has ever been read. */
    showMissing: (words) => { if (!path) label.textContent = words; },
  };
}
