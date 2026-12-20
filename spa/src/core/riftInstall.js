// Installing the Rift CLI from Work isolation (#179).
//
// The bridge decides everything: whether an install is offered, which release
// it is, and how an attempt goes. This module words those answers, asks the
// person to confirm the named device, and refreshes the cached settings when an
// attempt ends. It never changes which isolation is chosen.

import { bridgeCapabilities, onBridgeGreeted } from "./changeEvents.js";
import { confirmAction } from "./confirm.js";
import { deviceSettingsAddress, watchSettingsRecord } from "./settingsRecords.js";
import { watchSheetLifetime } from "./sheetLifetime.js";

const POLL_MS = 1000;
const UNVERIFIED = "Copy-on-write support will be checked when Build creates a checkout.";
const NOT_REFRESHED = "Rift is installed and verified. Build couldn’t refresh these settings.";

const PROGRESS = {
  downloading: (version) => `Downloading Rift ${version}…`,
  verifying: () => "Verifying the download…",
  installing: () => "Installing Rift…",
  checking: () => "Checking that Rift works with Build…",
};
const riftLocked = (settings) => settings?.isolation_available?.rift === false;
const isRunning = (status) => Object.hasOwn(PROGRESS, status?.state || "");

const sentence = (text) => (!text || /[.!?…]$/.test(text) ? text || "" : `${text}.`);
const said = (message, detail = "", action = null) => ({ message, detail, action });
const again = (kind) => ({ kind, label: "Check again" });

const checkFailed = ({ error }) => said("Rift is installed. Build couldn’t verify it.", sentence(error), again("check"));

const INSTALL = { kind: "install", label: "Install Rift…" };

function idle(status, _refreshing, removed) {
  if (removed) {
    const offered = status.action === "install";
    return said("Rift is no longer installed on this device.", offered ? UNVERIFIED : sentence(status.reason), offered ? INSTALL : null);
  }
  if (status.action === "install") return said(UNVERIFIED, "", INSTALL);
  if (status.action === "check") return checkFailed(status);
  return status.reason ? said(sentence(status.reason), "Git worktree keeps working on this device.") : null;
}

/** What an attempt that has ended says while Rift is still unavailable. */
const ENDED = {
  failed: ({ action, error, reason }) => said("Rift was not installed.", [error, reason].filter(Boolean).map(sentence).join(" "),
    action === "install" ? { kind: "install", label: "Try again…" } : null),
  check_failed: checkFailed,
  refresh_failed: ({ error }) => said(NOT_REFRESHED, sentence(error), again("check")),
  installed: (_status, refreshing) => refreshing ? said("Refreshing these settings…") : said(NOT_REFRESHED, "", again("refresh")),
};

const installed = ({ state, version }) => state === "installed"
  ? said(`Rift ${version} is installed. Your work isolation setting has not changed.`, UNVERIFIED)
  : null;

/** What to show for one bridge answer beside the cached settings, or null for
 *  nothing. `watched` is an attempt this page saw running, and `removed` an
 *  install this page asked to check and found gone. */
export function riftInstallView({ status, settings, refreshing = false, watched = false, removed = false }) {
  if (!status) return null;
  if (isRunning(status)) return said(PROGRESS[status.state](status.version));
  if (!riftLocked(settings)) return watched ? installed(status) : null;
  return (ENDED[status.state] || idle)(status, refreshing, removed);
}

export const riftInstallHtml = () => `<div class="rift-install" data-rift="panel" hidden>
      <p data-rift="message" role="status" aria-live="polite"></p>
      <p class="dim" data-rift="detail"></p>
      <button class="btn" type="button" data-rift="action"></button>
      <p class="adderr" data-rift="error" role="alert"></p>
    </div>`;

const confirmation = (version, deviceName) => ({
  title: `Install Rift ${version} on ${deviceName}?`,
  intro: "Build installs it on this device for the current user only, without administrator access.",
  actions: [
    `Download the Rift ${version} release from github.com/anomalyco/rift and verify its checksum.`,
    "Install it in a folder Build manages. Other Rift installs and your shell settings stay as they are.",
    "Check that it works with Build. Your work isolation setting stays as it is until you change it.",
  ],
  confirmLabel: "Install Rift",
});

function painter(host) {
  const find = (name) => host.querySelector(`[data-rift=${name}]`);
  const [panel, message, detail, action, error] = ["panel", "message", "detail", "action", "error"].map(find);
  const say = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  return {
    panel, action,
    paint(view, problem, busy) {
      panel.hidden = !view && !problem;
      say(message, view?.message || "");
      say(detail, view?.detail || "");
      say(error, problem);
      say(action, view?.action?.label || "");
      action.hidden = !view?.action;
      action.disabled = busy;
    },
  };
}

/** Wire the install to one device. Nothing is sent after the panel leaves the
 *  page, and an open confirmation closes with it. The page can open before the
 *  device has said what it can do, so a later greeting starts it too. */
export function mountRiftInstall(host, {
  callRpc, deviceId, deviceName, pollMs = POLL_MS,
  supported = () => bridgeCapabilities(deviceId).rift?.install === true,
}) {
  const ui = painter(host);
  if (!ui.panel) return { ready: Promise.resolve(), dispose: () => {} };

  const lifetime = new AbortController();
  const current = () => !lifetime.signal.aborted && ui.panel.isConnected;
  let status, settings, problem = "", lost = false, busy = false, refreshing = false, watched = false, removed = false;

  const view = () => {
    const shown = riftInstallView({ status, settings, refreshing, watched, removed });
    return lost ? { ...(shown || said("")), action: again("status") } : shown;
  };
  const paint = () => { if (current()) ui.paint(view(), problem, busy); };
  const record = watchSettingsRecord(deviceSettingsAddress(deviceId), (held) => {
    settings = held;
    paint();
  });
  const stopGreeting = onBridgeGreeted((id) => { if (id === deviceId) void start(); });
  const dispose = watchSheetLifetime(current, () => {
    lifetime.abort();
    stopGreeting();
    record.dispose();
  });

  const refreshSettings = async () => {
    refreshing = true;
    paint();
    // A refused read leaves the old settings, which the view already words.
    await record.pull(() => callRpc("settings.get")).catch(() => {});
    refreshing = false;
  };
  const pause = () => new Promise((resolve) => { setTimeout(resolve, pollMs); });
  /** Take an answer and follow it until the attempt ends. */
  const follow = async (answer) => {
    status = answer;
    while (isRunning(status) && current()) {
      watched = true;
      paint();
      await pause();
      if (current()) status = await callRpc("bridge.rift_install_status");
    }
    if (status.state === "installed" && watched && current()) await refreshSettings();
  };
  const readStatus = async () => {
    try {
      const answer = await callRpc("bridge.rift_install_status");
      lost = false;
      await follow(answer);
    } catch (error) {
      lost = true;
      problem = `Build couldn’t read the Rift install status: ${sentence(error.message)}`;
    }
  };
  /** A refused check whose file has gone: the device's answer replaces the refusal. */
  const noticeRemoval = async () => {
    removed = !lost && status.state === "idle" && status.action !== "check";
    if (!removed) return;
    problem = "";
    await refreshSettings();
  };
  const request = async (action, version) => {
    let answer;
    removed = false;
    try {
      answer = await callRpc("bridge.install_rift", { device_id: deviceId, version, action });
    } catch (error) {
      // The request may still have arrived, so the device says what is true now.
      problem = sentence(error.message);
      if (current()) await readStatus();
      if (action === "check" && current()) await noticeRemoval();
      return;
    }
    watched = true;
    try {
      await follow(answer);
    } catch (error) {
      lost = true;
      problem = `Build couldn’t read the Rift install status: ${sentence(error.message)}`;
    }
  };
  const steps = {
    install: async () => {
      const { version } = status;
      const confirmed = await confirmAction(confirmation(version, deviceName()), { signal: lifetime.signal });
      if (confirmed && current()) await request("install", version);
    },
    check: () => request("check", status.version),
    refresh: refreshSettings,
    status: readStatus,
  };
  const run = async (step) => {
    if (busy || !current()) return;
    busy = true;
    problem = "";
    paint();
    try {
      await step();
    } finally {
      busy = false;
      paint();
    }
  };
  ui.action.onclick = () => {
    const kind = view()?.action?.kind;
    if (kind) void run(steps[kind]);
  };
  const start = async () => { if (!status && supported()) await run(readStatus); };
  return { ready: start(), dispose };
}
