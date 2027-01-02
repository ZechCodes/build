import { loadIcons } from "../core/iconStore.js";
// Connection gate. Before the app can load we need a live, owned device.
// Three entry states: onboarding (no devices yet), waiting (devices exist but
// none online — auto-reconnect), connected (open an authenticated bridge connection and render).
//
// The waiting screen is not only a boot state. Every surface in the app is
// about a machine, so an account that has run out of machines that can answer
// has nothing to stand on: the gate takes the app back and says which machines
// it is waiting for, and hands it straight back when one of them lands.

import { developmentPairingLateText, isDevelopmentChannel } from "../core/developmentInstallation.js";
import { $ } from "../dom.js";
import {
  allDevicesOfflineText,
  deviceUnreachableText,
  devicesBlockedText,
  devicesNotReachedYetText,
  esc,
  pairingConnectingText,
  pairingConnectingTitle,
  pairingLateText,
  waitingForDeviceText,
} from "../core/text.js";
import { App, render, renderUnlessStanding, unmountView } from "../app.js";
import { connectDevice, openDeviceSessions, securityStopText, stopWatchingForWake, watchForWake } from "../connection.js";
import { deviceAwayText, deviceAwayWord } from "../core/deviceAway.js";
import {
  awaitingFirstAnswer, contextFor, existingDeviceLifecycle, knownContexts, liveContexts, onDeviceStateChanged,
} from "../core/deviceContexts.js";
import { deviceNameOf } from "../core/devicePolicy.js";
import { markNothingAnswers } from "../connectionStatus.js";
import { onDevicesChanged, readCachedDevices, readPresence, refreshDevices, stopWatchingPresence, watchPresence } from "../devices.js";
import { renderAppBehindBridgeGate, renderBridgeBehindAppGate } from "./versionGate.js";
import { approveDevice, fetchDownloads, lookupDevice, mintInstallCommand } from "../api.js";
import { currentPlatformKey } from "../core/platform.js";
import { downloadsPlaceholderHtml, mountDownloads } from "../core/downloads.js";
import { openAddDevice } from "../sheets/addDevice.js";
import { startFeed, stopFeed } from "../core/taskFeed.js";
import { startCacheSync } from "../core/cacheSync.js";
import { startGithubRepos } from "../core/githubRepos.js";
import { initInboxRail } from "../core/inboxShell.js";
import { initLayout } from "../core/layoutController.js";
import { initToolbar } from "../core/toolbar.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { isSettingsEntry } from "../core/settingsHistory.js";
import { signOutHtml } from "../core/signOut.js";
import { pendingDeviceHtml } from "../core/deviceFingerprint.js";
import { accountReadCadence, isPairingConnecting, notePairingApproved, onPairingChanged } from "../core/pendingPairing.js";
import { restoreWriteOperations } from "../core/writeOperationRuntime.js";
import { deviceTransportFor, canTryHttp } from "../core/httpConnections.js";
import { transportReasonText } from "../core/deviceTransportSelection.js";
import { mountHttpTransportControls } from "../core/httpTransportControls.js";
import { modalDialogHtml, openModal } from "../core/modal.js";

/** Whether the cache's two readers are up. They are started once, before any
 *  session answers, and stood down when a gate screen takes the page (which is
 *  what stops the feed). Without this the three-second watch below would stop
 *  and restart both of them on every tick it spends waiting for a machine. */
let cacheReaderEpoch = null;

// The gate screens are self-contained — body.gated hides the inbox rail (and
// its reopen toggle), the toolbar, the agent rail and the console via CSS while
// they own #root. A screen that takes #root takes it from the mounted view, so
// the view goes with it: the hand-back builds the route again only when
// nothing is standing there (app.js renderUnlessStanding).
function setGate(on) {
  App.gated = on;
  App.gateScreen = null;
  stopWatchingForFirstDevice();
  document.body.classList.toggle("gated", on);
  document.body.classList.remove("gate-settings");
  if (on) {
    unmountView();
    cacheReaderEpoch = null;
    stopFeed(); // no session to poll — the inbox is hidden while gated
    // The account's presence is the app's cadence (spec rule 6); a gated page
    // has its own, quicker one below, and two of them would read twice.
    stopWatchingPresence();
    stopWatchingForWake();
  }
}

/**
 * A gate screen that waits for a device. Settings need none, so they may
 * stand in for the screen: `paint` draws the screen again when the reader
 * leaves it, and a hold renewed while they are there leaves their page alone.
 */
function holdPage(paint) {
  const settingsAreStanding = Boolean(App.gateScreen) && isSettingsEntry(App.route);
  if (!settingsAreStanding) setGate(true);
  App.gateScreen = paint;
  document.body.classList.add("gate-settings");
  // App settings and its device menu can stand before a device is paired.
  void initLayout();
  if (settingsAreStanding) return undefined;
  const painted = isSettingsEntry(App.route) ? undefined : paint();
  if (isSettingsEntry(App.route)) render();
  return painted;
}

let stopWatchingForFirstDevice = () => {};

/** A device paired from App settings ends the first run, as one paired on the
 *  gate's own screen does. */
function watchForFirstDevice() {
  stopWatchingForFirstDevice();
  const stop = onDevicesChanged(() => {
    if (App.devices.length) void boot();
  });
  stopWatchingForFirstDevice = () => {
    stop();
    stopWatchingForFirstDevice = () => {};
  };
}

/** Start reading the cache: the sync layer, and the feed's seed. Neither says
 *  anything on the wire until a context is live. Answers when the feed has
 *  read the disk, so a caller painting a shell can put the rows in with it. */
function startCacheReaders() {
  if (cacheReaderEpoch === App.accountEpoch) return undefined;
  return restartCacheReaders();
}

/** Both readers, from the top: a pass per device and a fresh set of
 *  subscriptions, with the feed reading the disk behind them. What a machine
 *  answering after nothing could is worth — the gap the hold covered announced
 *  nothing, so the cache is filled again rather than trusted. */
function restartCacheReaders() {
  cacheReaderEpoch = App.accountEpoch;
  startCacheSync();
  void startGithubRepos();
  return startFeed();
}

/** Whether the reader is standing in the app rather than on a gate screen.
 *  A shell the cache painted is as real as one a session painted, so the gate
 *  screens below never take it away: an account with nothing that can answer
 *  is a note in the connection menu, not a page with the app removed from it.
 *  (Both version gates still take the page — a bridge answering in a shape
 *  this tab cannot read is not something the cache can stand in for.) */
const shellIsPainted = () => App.gated === false;

/** A gate screen with a painted shell under it does not paint. It says what it
 *  would have said on the one control that is about the account's machines,
 *  and answers that the reader keeps their page. */
function keepPaintedShell() {
  if (!shellIsPainted()) return false;
  markNothingAnswers(true);
  return true;
}

/**
 * The whole app, off the disk, before anything is asked of the network.
 *
 * Everything the first screen shows was written by the last session: which
 * machines the account has, and each machine's board with its two lists. So
 * the gate reads them and hands the page straight to the reader. The device
 * GET and the authenticated bridge connection catch up in the background.
 *
 * An empty cache has nothing to stand on, and the
 * gate screens are what a first run sees, exactly as before.
 */
async function paintFromCache(onCachePaint) {
  if (shellIsPainted()) return onCachePaint?.();
  // A version gate has the page, and the cache cannot stand in for it: a
  // bridge answering in a shape this tab cannot read is not a board to
  // repaint. The gate's own watch re-boots while it is up, and painting the
  // last good board over it would take away the only thing saying why.
  if (gatedDeviceId) return;
  const devices = await readCachedDevices({ clearMissing: true });
  if (!devices.length) return;
  await Promise.all([restoreWriteOperations(App.devices), loadIcons(App.devices.map(device => device.id))]);
  setGate(false);
  // The rail's rows, read off disk for every machine the list names — awaited,
  // so the shell and what is in it land in the same frame.
  await startCacheReaders();
  const panelReady = initInboxRail();
  initToolbar();
  renderUnlessStanding(); // the hash route survives a reload, so deep links paint from disk too
  await panelReady;
  return onCachePaint?.();
}

// Whether the gate is holding the app for want of a machine that can answer,
// and how it hears that that changed.
let holding = false;
let stopWatchingDevices = null;
// One boot at a time, and a counter every screen paint checks itself against:
// two overlapping boots must not paint over each other.
let gateGeneration = 0;
let connectingPromise = null;

async function connectToApp(asked) {
  // The two readers of the cache come up first, so the inbox has its rows
  // while the handshake is still happening rather than after it.
  startCacheReaders();
  // Every online device is opened at once; the app comes up on whichever
  // answers first rather than waiting out the slowest one. The gate names no
  // home: which device that is, the account list and the user's pick already
  // say, and each device takes it in hand as it lands.
  await openDeviceSessions(asked).first;
  gateGeneration += 1;
  stopWatchingForOnline();
  // Adoption already started each device's pass. Keep the lock, subscriptions
  // and captured snapshots unless a gate took the readers down in the meantime.
  handBackToReader({ keepReaders: true });
  initInboxRail();
  initToolbar();
  // The hash route survives the gate, so deep links land where they point; a
  // route the cache already painted is left standing (#170).
  renderUnlessStanding();
  // Last, because it reads the account as it starts listening: the machine that
  // answered may have greeted a bridge no adapter here speaks to while the app
  // was coming up, and the page it has earned is the version gate this stands.
  holdAppWhileNoDeviceAnswers();
}

/** Give the page back to the reader: the shell is theirs again, the picker says
 *  what the rail is showing, and the cache is read and filled again.
 *
 *  Recovery from a hold starts both readers afresh. An ordinary first
 *  connection keeps the readers started before dialing.
 *
 *  The bridges are already greeted: connection.js greets every device as it
 *  lands it, which is before the first one answers here. */
function handBackToReader({ keepReaders = false } = {}) {
  holding = false;
  gatedDeviceId = null;
  setGate(false);
  markNothingAnswers(false);
  if (keepReaders) startCacheReaders();
  else restartCacheReaders();
  // Which machines the account has, and which of them are up, is read from the
  // api from here on: a late device joins on it, and a machine whose bridge has
  // gone is marked away on it (spec rule 6).
  watchPresence();
  // And the wake signals, which drop the reconnect back-off to its floor when the
  // screen or the network comes back (#60).
  watchForWake();
}

/**
 * Hold the app whenever nothing can answer, and hand it back when something
 * can.
 *
 * Reachability is not news the feed carries — a row does not change when the
 * machine behind it goes — so it is heard from the registry. One device of
 * several going is the rail's business: its rows grey and the account carries
 * on. The last one going is the whole app's, because there is no longer a
 * machine for any surface to be about.
 *
 * The account is read as this starts listening as well as whenever it moves: a
 * greeting settles while the app is still coming up, and a bridge no adapter
 * here speaks to announces that once. A gate that only listened would wait for
 * news that had already been told.
 */
export function holdAppWhileNoDeviceAnswers() {
  stopWatchingDevices?.();
  const readAccount = () => {
    if (liveContexts().length) return leaveHold();
    if (gatedContext() && !hasOnlineRecoveryCandidate()) return holdForDevices();
    if (allDevicesOffline()) return holdForDevices();
    // Before the first presence read there is no state to put on screen, but a
    // device landing still owes the shell its one handoff (feed, route, chrome).
    if (!App.devices.length) {
      holding = true;
      return;
    }
    // A pre-connection listener is waiting to perform the shell's one-time
    // handoff when the first context lands. Once contexts exist, losing them
    // while presence remains online is recovery and keeps the shell in place.
    // A context a page stood up over a machine's records is not one landing.
    if (!knownContexts().some((context) => !awaitingFirstAnswer(context))) {
      holding = true;
      return;
    }
    leaveHold();
  };
  stopWatchingDevices = onDeviceStateChanged(readAccount);
  readAccount();
}

/** Nothing can answer: the mounted view goes, and the screen says why. A
 *  machine whose bridge speaks an API major nothing here claims is answering —
 *  in a shape this tab cannot read — so it gets the version gate rather than
 *  the waiting screen.
 *
 *  The waiting screen carries the account's presence with it. This is the
 *  reader that hears an actually offline machine come back, on the gate's own
 *  three seconds rather than the app's fifteen. Online connection recovery is
 *  owned by connection.js and never takes the mounted workspace away. */
function holdForDevices() {
  if (holding && holdIsOnScreen()) {
    // The screen is up and what the machines say has changed under it: one of
    // them is blocked now, with a reason on its row and a retry to press (rule
    // 3). A version gate has no list to repaint and paints nothing, and a
    // shell that kept the page is already wearing its mark.
    paintWaiting(App.devices);
    if (!App._watch) watchForOnline();
    return;
  }
  holding = true;
  const behind = gatedContext();
  if (behind) {
    showVersionGate(behind);
    return;
  }
  renderWaiting();
  // Whatever the screen is, the account is watched at the gate's own cadence:
  // a machine coming back is what hands the app — or the wire under a painted
  // shell — back to the reader.
  watchForOnline();
}

const allDevicesOffline = () => App.devices.length > 0 && App.devices.every((device) => device.status === "offline" && !canTryHttp(device.id));

/** Whether the screen this hold stands on is still on the page. A hold is only
 *  as good as what it put there: one whose screen has been taken down leaves a
 *  page with nothing on it, so it is stood up again rather than trusted. A
 *  hold over a painted shell put the app itself there, which is still up —
 *  unless what this hold owes is a version gate, which a painted shell does
 *  not stand in for any more than an empty page does. */
const holdIsOnScreen = () => Boolean($("#waitlist") || gatedDeviceId || (shellIsPainted() && !gatedContext()));

/** A machine answered: the reader gets the route they were standing on back,
 *  with the feed reading that machine again. The hold stopped the feed, so this
 *  starts it — the device that just landed is live by the time this runs, and
 *  its own joinFeed finds it already polling.
 *
 *  A page the hold kept (a painted shell wearing the picker's mark) is the
 *  route already, and stays: a reconnect is not a navigation, and the page
 *  repaints when the cache it reads is written (#170). A page a gate screen
 *  took is built again. */
function leaveHold() {
  if (!holding) return;
  stopWatchingForOnline();
  handBackToReader();
  renderUnlessStanding();
}

/** Stop the waiting screen's poll. Every way back into the app runs this: a
 *  poll left armed fires at an app the reader is already standing in, enters it
 *  again, and builds the rail, the toolbar and the route over whatever was
 *  mounted. */
function stopWatchingForOnline() {
  clearInterval(App._watch);
  App._watch = null;
  gateTick = null;
}

/** How often the gate asks the account again while it is holding the page.
 *  The app's own presence cadence is 15 s (devices.js); a screen whose whole
 *  purpose is waiting for a machine asks quicker. */
const GATE_CADENCE_MS = 3000;

/**
 * The gate's clock — the one place this screen starts a timer.
 *
 * What it reads is the account's REST list (`GET /api/devices`, spec rule 6),
 * which has no push path and is the one thing this client still reads on a
 * cadence. Never a bridge: the gate is up precisely when there is no machine
 * to ask anything of, and it hands the page back the moment there is.
 *
 * One tick function at a time, so arming a second waiting loop can never leave
 * the first one running behind it — a poll nobody holds a handle to re-enters
 * the app over whatever the reader is standing in.
 */
function watchOnGateCadence(tick) {
  stopWatchingForOnline();
  gateTick = tick;
  const cadence = accountReadCadence(GATE_CADENCE_MS);
  App._watch = setInterval(() => {
    // A pairing's second-by-second wait ending puts the clock back on its own.
    if (accountReadCadence(GATE_CADENCE_MS) !== cadence) watchOnGateCadence(tick);
    tick();
  }, cadence);
}

/** The tick the gate's clock is running, so an approve can re-pace it. */
let gateTick = null;

// A device the reader just approved is asked for every second while it comes
// up, and the screen waiting on it says so; when it lands or its wait runs out,
// the clock slows and the screen says what it says of any device.
onPairingChanged(() => {
  if (gateTick) watchOnGateCadence(gateTick);
  paintWaiting(App.devices);
});

/** One boot at a time: a second call while the first is still opening devices
 *  waits on the same promise rather than starting a second handshake. */
async function enterApp(asked) {
  if (connectingPromise) return connectingPromise;
  App._connecting = true;
  connectingPromise = connectToApp(asked);
  try {
    return await connectingPromise;
  } finally {
    connectingPromise = null;
    App._connecting = false;
  }
}

// Poll for a device to come online, then connect automatically. It is the same
// read the app makes on its own cadence (devices.js): a machine the account has
// started calling online again is opened by it, and one whose bridge has gone
// is marked away — which is what lets a machine that was blocked be asked for
// again when it comes back.
function watchForOnline() {
  const generation = gateGeneration;
  watchOnGateCadence(async () => {
    const devices = await readPresence();
    if (generation !== gateGeneration) return;
    if (!devices) return;
    if (!devices.length) {
      stopWatchingForOnline();
      await renderOnboarding();
      return;
    }
    paintWaiting(devices);
    try {
      await enterApp();
    } catch {
      if (generation !== gateGeneration) return;
      if (!renderFatalConnectionState() && hasOnlineRecoveryCandidate()) {
        enterShellWhileRecovering();
      }
    }
  });
}

const STEP_BULLET =
  "flex:none;width:22px;height:22px;border-radius:50%;background:var(--accent-soft);color:var(--accent);display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:600";

const stepHtml = (number, body) =>
  `<div style="display:flex;gap:12px;align-items:flex-start;padding:10px 0"><span style="${STEP_BULLET}">${number}</span><div>${body}</div></div>`;

/** The three steps of a first run, as pure html. Step 1 holds the downloads
 *  placeholder; mountDownloads fills it from the api once it answers. */
function onboardingStepsHtml() {
  return `
    <div style="max-width:680px;margin:44px auto 0;padding:0 16px">
      <div style="display:flex;justify-content:flex-end;margin-bottom:12px">
        ${signOutHtml()}
      </div>
      <h1 style="margin:0 0 6px">Welcome to Build</h1>
      <p class="settings-intro" style="margin:0 0 10px">Pair the device that runs your coding agents.</p>
      <p class="dim" style="font-size:12.5px;margin:0 0 22px">Agents run on your machine in YOLO mode; Build makes what they did visible, it does not sandbox them.</p>
      <div class="panel">
        ${stepHtml(
          1,
          `<b>${isDevelopmentChannel() ? "Prepare a dev bridge" : "Install the bridge"}</b> on the machine where your code lives.
          <div style="margin-top:8px">${downloadsPlaceholderHtml()}</div>`,
        )}
        ${stepHtml(
          2,
          `<b>Enter its pairing code</b> — ${isDevelopmentChannel() ? "only after dev pairing has been separately authorized." : "the bridge prints it when it starts, and again while it waits for you."}
          <div class="addproj" style="margin-top:6px"><input id="ocode" ${fieldTraits("code")} placeholder="e.g. G6ZP-KD2U" style="text-transform:uppercase" />
            <button class="btn primary" id="olookup">Add device</button></div>`,
        )}
        ${stepHtml(3, "<b>Compare the fingerprint</b> with the one your bridge printed. If it matches, approve the device.")}
      </div>
      <div id="opairbox"></div>
      <div class="adderr" id="oerr"></div>
    </div>`;
}

/** Lookup → fingerprint → approve, unchanged. The pairing code is what actually
 *  pairs a device, so it is wired before the downloads block is asked for and
 *  stays usable whatever that route answers. */
function bindPairing() {
  const lookup = async () => {
    const code = $("#ocode").value.trim().toUpperCase();
    if (!code) return;
    $("#oerr").textContent = "";
    let device;
    try {
      device = await lookupDevice(code);
    } catch (e) {
      $("#oerr").textContent = e.message;
      return;
    }
    $("#opairbox").innerHTML = pendingDeviceHtml(device, "oapprove");
    $("#oapprove").onclick = async () => {
      $("#oapprove").disabled = true;
      $("#oerr").textContent = "";
      try {
        await approveDevice(code);
        notePairingApproved(device);
        $("#opairbox").innerHTML = "";
        await boot();
      } catch (e) {
        $("#oerr").textContent = e.message;
        $("#oapprove").disabled = false;
      }
    };
  };
  $("#olookup").onclick = lookup;
  $("#ocode")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") lookup();
  });
}

/** The approve screen for a code the bridge's approve link handed in (#319),
 *  over whatever the page shows. Once the device is approved, a page a gate
 *  screen holds boots again, as its own Add device does; an app already
 *  standing reads the account list again, as Settings does. */
export function openPairingLink(code) {
  openAddDevice(() => (App.gated ? boot() : refreshDevices()), { code, fromLink: true });
}

// The first run: no approved device on this account. Nobody can enter a pairing
// code before there is a bridge to print one, so the download comes first — on
// the same screen, above the code the bridge will print.
async function renderOnboarding() {
  const painted = holdPage(paintOnboarding);
  watchForFirstDevice();
  await painted;
}

async function paintOnboarding() {
  $("#root").innerHTML = onboardingStepsHtml();
  bindPairing();
  $("#ocode").focus({ preventScroll: true });
  await mountDownloads($("#root"), {
    fetchDownloads,
    mintInstallCommand,
    platformKey: currentPlatformKey(),
    clipboard: navigator.clipboard,
  });
}

function paintWaiting(devices) {
  const list = $("#waitlist");
  if (!list) return;
  const title = $("#waittitle");
  if (title) title.textContent = waitingTitle(devices);
  const watching = $("#watchmsg");
  if (watching) watching.textContent = watchingText(devices);
  const intro = $("#waitintro");
  if (intro) intro.textContent = waitingText(devices);
  const html = devices.map(waitingRowHtml).join("");
  // This runs every three seconds while the page waits for a device. Until one
  // of them says something new, the list is left exactly as it is.
  if (list.innerHTML !== html) list.innerHTML = html;
}

/** One machine under the waiting screen's heading: what the account calls it,
 *  and — for one nothing could reach directly — the reason in a word and the
 *  one thing a reader can do about it (spec rule 3). A machine that is simply
 *  offline has nothing to press: it comes back when its bridge does. */
function waitingRowHtml(device) {
  const context = contextFor(device.id);
  const blocked = Boolean(context?.blocked);
  const word = blocked ? deviceAwayWord(context) : isPairingConnecting(device) ? "connecting…" : device.status;
  return `
    <div class="projrow"><span class="pname">${esc(device.name)}</span>
      <span class="ppath mono" style="font-size:11px">${esc(device.fingerprint.slice(0, 16))}…</span>
      <span class="dim" style="font-size:11.5px"><span class="dot" style="background:${device.status === "online" && !blocked ? "var(--green)" : "var(--dim)"}"></span> ${esc(word)}</span>
      ${blocked ? `<button class="btn mini" type="button" data-retry-device="${esc(device.id)}">Retry</button>` : ""}
      <button class="btn mini" type="button" data-transport-device="${esc(device.id)}">Connection</button></div>`;
}

/** A reader asking one machine again from the screen that is waiting on it. The
 *  hold hands the app back by itself the moment that machine answers; one that
 *  could not be reached again wears its new reason here. */
function retryOneDevice(deviceId) {
  connectDevice(deviceId, { reason: "gate" }).catch(() => paintWaiting(App.devices));
}

function openWaitingTransport(trigger) {
  if ($("#wait-transport")) return;
  const modal = openModal({
    scrimId: "wait-transport", trap: true, initialFocus: "h3", restoreFocus: () => trigger,
    dialogHtml: modalDialogHtml(`<section></section>
      <div class="row"><button type="button" class="btn" data-close-transport>Close</button></div>`,
      { labelledBy: "wait-transport-title" }),
    onClose() {
      dispose();
      if (App.viewDispose === teardown) App.viewDispose = null;
    },
  });
  const controls = modal.body.querySelector("section");
  const dispose = mountHttpTransportControls(controls, trigger.dataset.transportDevice);
  const heading = controls.querySelector("h3");
  heading.id = "wait-transport-title";
  heading.tabIndex = -1;
  const teardown = () => { modal.setVisible(false); void modal.close(); };
  modal.body.querySelector("[data-close-transport]").onclick = modal.close;
  App.viewDispose = teardown;
}

/** Why the page is waiting, one sentence per situation. A machine the account
 *  calls online that this client has never opened is a handshake still to
 *  happen, so nothing has gone; once every such machine has been reached and
 *  lost, the account has run out — named when there is one machine to name,
 *  and said of all of them when there are several.
 *
 *  It is the account's own list that decides which of those it is, not what
 *  this client happens to hold. A machine that was already down when the page
 *  loaded was never opened here and has no context, so counting contexts read
 *  an account of two machines as an account of one — and named whichever of
 *  them this client had reached. */
const WAITING_TEXT = {
  blocked: devicesBlockedText,
  unreached: devicesNotReachedYetText,
  lone: (devices) => deviceUnreachableText(devices[0].name, contextFor(devices[0].id)?.offlineSince || Date.now()),
  neverSeen: (devices) => isDevelopmentChannel() ? developmentPairingLateText(devices[0].name) : pairingLateText(devices[0].name),
  all: allDevicesOfflineText,
};

const waitingSituation = (devices) => {
  // A machine the account still calls online that nothing here could reach
  // directly is the one situation on this screen with something to press: it is
  // not offline, and waiting will not fix it (rule 3).
  if (devices.some((device) => device.status === "online" && contextFor(device.id)?.blocked)) return "blocked";
  const unreached = devices.some((device) => device.status === "online" && !contextFor(device.id));
  if (unreached) return "unreached";
  // An empty list too: the account's last machine revoked in another tab.
  if (devices.length !== 1) return "all";
  // A lone machine the account has never heard from was approved and has not
  // come up since: what to check is its bridge (#321).
  return devices[0].last_seen_at === null ? "neverSeen" : "lone";
};

/** The first device a pairing on this page is waiting for that the account
 *  lists and does not call online yet. */
const pairingOnScreen = (devices) => devices.find(isPairingConnecting) || null;
function connectionChoicePrompt(devices) {
  for (const device of devices) {
    const { reason } = deviceTransportFor(device.id);
    if (reason === "choose_connection") return "Open Connection beside your device to review who can read your work over HTTPS.";
    if (reason === "no_encrypted_connection") return transportReasonText(reason) + " Open Connection to review your options.";
  }
  return "";
}

const waitingText = (devices) => {
  const pairing = pairingOnScreen(devices);
  if (pairing) return pairingConnectingText(pairing.name);
  const prompt = connectionChoicePrompt(devices);
  if (prompt) return prompt;
  const setup = devices.map((device) => deviceTransportFor(device.id)).find((transport) => transport.kind === "blocked");
  if (setup) return transportReasonText(setup.reason);
  const unavailable = knownContexts().find((context) => context.blocked === "no-webrtc");
  if (unavailable) return deviceAwayText(unavailable, deviceNameOf(devices, unavailable.deviceId));
  return WAITING_TEXT[waitingSituation(devices)](devices);
};

const waitingTitle = (devices) => {
  const pairing = pairingOnScreen(devices);
  if (pairing) return pairingConnectingTitle(pairing.name);
  return connectionChoicePrompt(devices) ? "Choose a connection" : waitingForDeviceText(devices.length);
};

const watchingText = (devices) => {
  if (pairingOnScreen(devices)) return "⟳ checking every second…";
  return connectionChoicePrompt(devices) ? "⟳ checking for changes…" : "⟳ watching for a device to come online…";
};

function renderWaiting() {
  if (keepPaintedShell()) return;
  holdPage(() => paintWaitingScreen(App.devices));
}

function paintWaitingScreen(devices) {
  $("#root").innerHTML = `
    <div style="max-width:680px;margin:44px auto 0;padding:0 16px">
      <h1 style="margin:0 0 6px" id="waittitle">${esc(waitingTitle(devices))}</h1>
      <p class="settings-intro" id="waitintro" style="margin:0 0 18px">${esc(waitingText(devices))}</p>
      <div class="panel"><div id="waitlist"></div></div>
      <div class="wait-row"><span class="dim" id="watchmsg">${esc(watchingText(devices))}</span>
        <button class="btn" id="retrybtn">Retry now</button>
        <button class="btn" id="addmore">Add another device…</button></div>
      <div class="adderr" id="oerr"></div>
    </div>`;
  paintWaiting(devices);
  $("#waitlist").onclick = (event) => {
    const asked = event.target.closest("[data-retry-device], [data-transport-device]");
    if (asked?.dataset.retryDevice) retryOneDevice(asked.dataset.retryDevice);
    if (asked?.dataset.transportDevice) openWaitingTransport(asked);
  };
  // A machine this client has stopped dialling — its key was not the key this
  // account pinned — is the one thing on this screen that waiting will not fix,
  // so it is said where the screen says what went wrong.
  $("#oerr").textContent = securityStopText();
  // The account-wide Retry: every machine on this screen is one this client
  // could not reach, so it asks for all of them again rather than for whatever
  // a plain boot would think was worth asking (rule 3).
  $("#retrybtn").onclick = () => boot({ retry: true });
  $("#addmore").onclick = () => openAddDevice(boot);
}

function renderConnectionRefusal(message) {
  setGate(true);
  $("#root").innerHTML = `
    <div style="max-width:680px;margin:44px auto 0;padding:0 16px">
      <h1 style="margin:0 0 6px">Couldn’t connect securely</h1>
      <p class="settings-intro">Build stopped connecting to protect this device.</p>
      <div class="adderr" id="oerr">${esc(message)}</div>
    </div>`;
}

function renderPresenceUnavailable() {
  if (!keepPaintedShell()) holdPage(paintPresenceUnavailable);
  watchForBoot();
}

function paintPresenceUnavailable() {
  $("#root").innerHTML = `
    <div style="max-width:680px;margin:44px auto 0;padding:0 16px">
      <h1 style="margin:0 0 6px">Loading your devices…</h1>
      <p class="settings-intro">Build couldn’t refresh device status. Your last known workspace is unchanged.</p>
      <div class="wait-row"><button class="btn" id="retrybtn">Retry now</button></div>
    </div>`;
  $("#retrybtn").onclick = () => boot();
}

/** Ask the whole account again on the gate's cadence, for as long as this boot
 *  is the one the page belongs to. */
function watchForBoot() {
  const generation = gateGeneration;
  watchOnGateCadence(() => {
    if (generation === gateGeneration) boot();
  });
}

function enterShellWhileRecovering() {
  handBackToReader();
  startCacheReaders();
  initInboxRail();
  initToolbar();
  renderUnlessStanding();
  holdAppWhileNoDeviceAnswers();
}

// ---- the version gates (wire spec step 2.5) ----------------------------------
//
// Every greeting selects an adapter for the bridge that answered it, or names
// the side that is out of date. The two screens below own #root for as long
// as that is the answer; the greeting of a reconnect onto a bridge an adapter
// claims — the user updated it, or switched device — lets the app back in.

/** The machine a version gate is standing over, while one is up. */
let gatedDeviceId = null;

/** Which screen a machine no adapter here speaks to gets, by the side that is
 *  behind. A kind, so a table rather than a chain. */
const VERSION_GATES = {
  app: showAppBehindGate,
  bridge: showBridgeBehindGate,
};

/** The machine the gate is about when nothing can answer and some machine is
 *  behind: app-behind first, because a reload fixes that one at no cost. */
function gatedContext() {
  const behind = knownContexts().filter((context) => context.unsupported);
  return behind.find((context) => context.unsupported === "app") || behind[0] || null;
}

function showVersionGate(context) {
  gatedDeviceId = context.deviceId;
  setGate(true);
  VERSION_GATES[context.unsupported](context);
}

/** The bridge speaks a newer major than this bundle. The reload is offered
 *  only once the served-version watcher has found something newer to land on. */
function showAppBehindGate(context) {
  renderAppBehindBridgeGate($("#root"), {
    deviceName: deviceNameOf(App.devices, context.deviceId),
    bridgeVersion: context.apiVersion,
    onReload: App.updateAvailable ? () => location.reload() : null,
  });
}

/** The bridge speaks an older major than any adapter here. The screen stands
 *  before the install line is minted, and carries it once it is. */
async function showBridgeBehindGate(context) {
  const root = $("#root");
  const shown = { deviceName: deviceNameOf(App.devices, context.deviceId), bridgeVersion: context.apiVersion };
  renderBridgeBehindAppGate(root, shown);
  if (isDevelopmentChannel()) return;
  let minted;
  try {
    minted = await mintInstallCommand();
  } catch {
    return; // the instruction stands without the line
  }
  if (gatedDeviceId === context.deviceId && root === $("#root")) {
    renderBridgeBehindAppGate(root, { ...shown, installCommand: minted.install_command });
  }
}

/** The account's machines, or nothing and a page that says so.
 *
 *  A failed read is the one case where what the app holds is all it has: the
 *  statuses are whatever the last successful read left, which after a paint
 *  from the cache is as old as the cache. So the state of the page decides
 *  what that costs. A gate screen with a machine the account last called
 *  online is handed the shell to stand in while the read recovers; anything
 *  else — including a shell the cache already painted — goes to the screen
 *  that says the account could not be read, which over a painted shell is the
 *  mark on the picker and the gate's own watch rather than a page. */
async function readDevicesForBoot(generation) {
  try {
    return await refreshDevices();
  } catch {
    if (generation !== gateGeneration) return null;
    if (App.gated && hasOnlineRecoveryCandidate()) enterShellWhileRecovering();
    else if (App.gated && App.devices.some((device) => deviceTransportFor(device.id).kind === "blocked")) holdForDevices();
    else renderPresenceUnavailable();
    return null;
  }
}

async function finishFailedBoot(generation) {
  if (renderFatalConnectionState()) return;
  const refreshedDevices = await readDevicesForBoot(generation);
  if (!refreshedDevices || generation !== gateGeneration) return;
  if (!refreshedDevices.length) return renderOnboarding();
  if (hasOnlineRecoveryCandidate()) return enterShellWhileRecovering();
  holdForDevices();
}

function renderFatalConnectionState() {
  const refusal = securityStopText();
  if (refusal) {
    if (hasOnlineRecoveryCandidate()) return false;
    renderConnectionRefusal(refusal);
    return true;
  }
  if (gatedContext()) {
    if (hasOnlineRecoveryCandidate()) return false;
    holdForDevices();
    return true;
  }
  const unsupportedTransport = knownContexts().find((context) => context.blocked === "no-webrtc");
  if (!unsupportedTransport) return false;
  if (hasOnlineRecoveryCandidate()) return false;
  holdForDevices();
  return true;
}

function hasOnlineRecoveryCandidate() {
  const barred = new Set(
    knownContexts()
      .filter((context) =>
        context.unsupported ||
        context.blocked === "no-webrtc" ||
        existingDeviceLifecycle(context.deviceId)?.snapshot().securityStop)
      .map((context) => context.deviceId),
  );
  return App.devices.some((device) => {
    const selection = deviceTransportFor(device.id);
    return !barred.has(device.id) && selection.kind !== "blocked" && (device.status === "online" || selection.kind === "http");
  });
}

export async function boot({ retry = false, onCachePaint } = {}) {
  const generation = ++gateGeneration;
  stopWatchingForOnline();
  stopWatchingForFirstDevice();
  // Before the network: the page the reader had is the page they get back.
  await paintFromCache(onCachePaint);
  if (generation !== gateGeneration) return;
  const devices = await readDevicesForBoot(generation);
  if (!devices) return;
  if (generation !== gateGeneration) return;
  if (!devices.length) {
    await renderOnboarding();
    return;
  }
  try {
    await enterApp({ retry });
    return;
  } catch {
    /* API presence is only a hint; the relay is not ready yet → waiting */
  }
  if (generation !== gateGeneration) return;
  await finishFailedBoot(generation);
}
