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
const riftReady = (settings) => settings?.isolation_available?.rift === true;
const isRunning = (status) => Object.hasOwn(PROGRESS, status?.state || "");

const sentence = (text) => (!text || /[.!?…]$/.test(text) ? text || "" : `${text}.`);
const sentences = (...texts) => texts.filter(Boolean).map(sentence).join(" ");
const said = (message, detail = "", action = null) => ({ message, detail, action });
const again = (kind) => ({ kind, label: "Check again" });

const checkFailed = ({ error, project_reason: project }) =>
  said("Rift is installed. Build couldn’t verify it.", sentences(error, project), again("check"));

const INSTALL = { kind: "install", label: "Install Rift…" };
const STAYS_GIT = "Git worktree keeps working on this device.";

/** Each step the bridge offers, where nothing has been tried yet. */
const OFFERED = {
  install: () => said(UNVERIFIED, "", INSTALL),
  check: checkFailed,
  none: ({ reason }) => reason ? said(sentence(reason), STAYS_GIT) : null,
};
/** The same steps where the project locks Rift whatever its CLI can do. */
const OFFERED_WITH_LOCKED_PROJECT = {
  install: ({ project_reason: project }) => said("Installing Rift won’t make it available here yet.", sentence(project), INSTALL),
  check: ({ project_reason: project }) => said("Rift is installed, but it isn’t available here.", sentence(project)),
  none: ({ project_reason: project }) => said(sentence(project), STAYS_GIT),
};

function idle(status, { removed }) {
  if (!removed) return (status.project_reason ? OFFERED_WITH_LOCKED_PROJECT : OFFERED)[status.action || "none"](status);
  const offered = status.action === "install";
  return said("Rift is no longer installed on this device.",
    sentence(status.project_reason || (offered ? UNVERIFIED : status.reason)), offered ? INSTALL : null);
}

/** A finished install beside settings that still lock Rift. Only a read that
 *  failed is worth repeating; one that succeeded brought the real reason. */
const STILL_LOCKED = {
  failed: () => said(NOT_REFRESHED, "", again("refresh")),
  read: ({ version }, settings) => said(`Rift ${version} is installed, but it isn’t available here.`,
    sentence(settings.isolation_available.reason)),
  reading: () => said("Refreshing these settings…"),
};

/** What an attempt that has ended says while Rift is still unavailable. */
const ENDED = {
  failed: ({ action, error, reason, project_reason: project }) => said("Rift was not installed.", sentences(error, reason, project),
    action === "install" ? { kind: "install", label: "Try again…" } : null),
  check_failed: checkFailed,
  refresh_failed: ({ error }) => said(NOT_REFRESHED, sentence(error), again("check")),
  installed: (status, { refresh, settings }) => STILL_LOCKED[refresh](status, settings),
};

const installed = ({ state, version }) => state === "installed"
  ? said(`Rift ${version} is installed. Your work isolation setting has not changed.`, UNVERIFIED)
  : null;

/** What to show for one bridge answer beside the cached settings, or null for
 *  nothing. `refresh` is how this page's settings read after an install went:
 *  "reading", "read" or "failed". `watched` is an attempt this page saw running, and `removed` an
 *  install this page asked to check and found gone. */
export function riftInstallView({ status, settings, refresh = "reading", watched = false, removed = false }) {
  if (!status) return null;
  if (isRunning(status)) return said(PROGRESS[status.state](status.version));
  if (!riftLocked(settings)) return watched ? installed(status) : null;
  return (ENDED[status.state] || idle)(status, { settings, refresh, removed });
}

export const riftInstallHtml = () => `<div class="rift-install" data-rift="panel" hidden>
      <p data-rift="message" role="status" aria-live="polite"></p>
      <p class="dim" data-rift="detail"></p>
      <button class="btn" type="button" data-rift="action"></button>
      <p class="adderr" data-rift="error" role="alert"></p>
    </div>`;

const confirmation = ({ version, project_reason: project }, deviceName) => ({
  title: `Install Rift ${version} on ${deviceName}?`,
  intro: "Build installs it on this device for the current user only, without administrator access.",
  actions: [
    `Download the Rift ${version} release from github.com/anomalyco/rift and verify its checksum.`,
    "Install it in a folder Build manages. Other Rift installs and your shell settings stay as they are.",
    "Check that it works with Build. Your work isolation setting stays as it is until you change it.",
    ...(project ? [`Rift stays unavailable in these settings after the install. ${sentence(project)}`] : []),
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
  let status, settings, problem = "", lost = false, busy = false, refresh = "reading", watched = false, removed = false;

  const view = () => {
    const shown = riftInstallView({ status, settings, refresh, watched, removed });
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
    refresh = "reading";
    paint();
    refresh = await record.pull(() => callRpc("settings.get")).then(() => "read", () => "failed");
  };
  const pause = () => new Promise((resolve) => { setTimeout(resolve, pollMs); });
  /** An attempt under way or done outlives whatever went wrong asking for it. */
  const take = (answer) => {
    status = answer;
    if (isRunning(status) || status.state === "installed") problem = "";
  };
  /** Take an answer and follow it until the attempt ends. Cached settings are
   *  not its explanation until this page has read them or needs no read. */
  const follow = async (answer) => {
    refresh = "reading";
    take(answer);
    while (isRunning(status) && current()) {
      watched = true;
      paint();
      await pause();
      if (current()) take(await callRpc("bridge.rift_install_status"));
    }
    await record.whenPainted();
    if (status.state !== "installed" || !current()) return;
    if (watched || !riftReady(settings)) await refreshSettings();
    else refresh = "read";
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
      const confirmed = await confirmAction(confirmation(status, deviceName()), { signal: lifetime.signal });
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
