// Session lifecycle: one session per device, carried by that device's own
// direct connection — open, land, block, retry — and which of them the app
// calls home.
//
// A selected HTTPS endpoint carries its own verified opening. For WebRTC,
// the device's rendezvous is how it is found and its sessions minted
// (core/rendezvous.js); it carries `rtc.*` and nothing else, and closes after
// channels open and bounded candidate gathering finishes. There is no relay
// underneath, so a
// device whose connection cannot be made is blocked by name, with a reason
// (rule 3): its rows stay in the rail, greyed, its scope and drafts survive,
// its calls are refused in those words, and recovery runs the sequence again
// while authoritative presence still calls the device online.
//
// The account-wide waiting screen is reserved for authoritative presence saying
// every machine is offline. Online machines recover behind the existing shell.

import * as transport from "@build/secure-transport";
import { RELAY_URL, voiceProofBrowser } from "./config.js";
import { captureSettingsAccount } from "./core/settingsAccount.js";
import { forgetVoiceServices, refreshVoiceServices } from "./core/voiceAgent/serviceList.js";
import { rememberVoiceProvider } from "./core/voiceAgent/providerCache.js";
import { createRelayRendezvous } from "./core/rendezvous.js";
import { createRendezvousLifecycle } from "./core/rendezvousLifecycle.js";
import { createDeviceConnectionAttempts } from "./core/deviceConnectionAttempts.js";
import { createDeviceRecoverySupervisor } from "./core/deviceRecovery.js";
import { openSession } from "./core/session.js";
import { raceAutomatic } from "./core/automaticRoutes.js";
import { checkCandidate, watchRtcWake } from "./core/rtcWake.js";
import { openPeerLink } from "./core/peerLink.js";
import { openRtcTerminalLink } from "./core/rtcTerminalLink.js";
import { clearTerminalPeerLinks, configureTerminalPeerLinks, terminalPeerLink } from "./core/terminalPeerLinks.js";
import { connectionDiagnosticReport, recordConnectionDiagnostic } from "./core/connectionDiagnostics.js";
import { dialFailureDetail } from "./core/dialFailureDetail.js";
import { cacheHealth } from "./core/localCache.js";
import { probeConnections } from "./core/connectionProbe.js";
import { isSignaling } from "./core/sessionSwitch.js";
import { fetchGatewayToken, fetchIceServers } from "./api.js";
import { App, rememberSelectedDevice } from "./app.js";
import {
  adoptBridgeSelection,
  adoptDeviceConnection,
  announceDeviceTransport,
  blockCurrentDevice,
  blockDeviceConnection,
  canAnswer,
  clearDeviceSecurityStops,
  closeQuietly,
  contextFor,
  deviceContextEra,
  deviceContextIdentity,
  existingDeviceLifecycle,
  greetingInFlight,
  homeContext,
  knownContexts,
  knownDeviceContext,
  liveContexts,
  loseDeviceConnection,
  markDevicePresenceAway,
  onDeviceStateChanged,
  openedContext,
  refuseDeviceConnection,
  releaseGreeting,
  retryDeviceConnection,
  resetDeviceContexts,
  retireDeviceContext,
} from "./core/deviceContexts.js";
import { deviceAwayText } from "./core/deviceAway.js";
import { deviceNameOf, listingCouldBeLagging } from "./core/devicePolicy.js";
import { pinnedDeviceTransportKey, refreshDevices } from "./devices.js";
import { followTerminalDevice, provideTerminalSessions, terminalDeviceId } from "./terminal/manager.js";
import { LIVENESS_TIMEOUT } from "./terminal/session.js";
import { flushCaptures } from "./core/composeView.js";
import { dispatchChangeEvent, greetBridge } from "./core/changeEvents.js";
import { refreshBridgeUpdateStatus } from "./core/bridgeUpdates.js";
import { deliverFeed, joinFeed } from "./core/taskFeed.js";
import { syncRestoredDevice } from "./core/cacheSync.js";
import { forgetRtcClientHints, rememberRtcClientSupport, rtcClientId, turnRenewalHint } from "./core/rtcClientHint.js";
import { openHttpDeviceConnection } from "./core/httpDeviceConnection.js";
import { pairingOf } from "./core/connectionChoices.js";
import {
  canTryHttp, chooseAutomaticRoute, rememberAutomaticRoute, deviceTransportFor, forgetHttpConnection, httpRecoveryCandidates, onConnectionChoicesChanged,
  restoreHttpConnections, retireHttpSelection, selectConnectionOption, selectHttpConnection, usesHttp,
} from "./core/httpConnections.js";
import { httpFailure } from "./core/httpEndpoint.js";
import { transportReasonText } from "./core/deviceTransportSelection.js";

// ---- one rendezvous per device (spec rules 4, 5 and 7) -----------------------

// How each machine is found, one rendezvous per device context. The map owns
// them because a machine can be dialled before it has a context — a connect
// that fails never lands one — and the context carries the same object, so
// anything holding a device can find the way to it.
/** The way to one machine, opened on demand by whatever needs it. A relay
 *  socket today; a direct-network listener is a second implementation of the
 *  same interface, and nothing below this line would know (rule 7). */
const rendezvousLifecycle = createRendezvousLifecycle((deviceId) =>
  createRelayRendezvous({
    deviceId,
    relayUrl: RELAY_URL,
    transport,
    WebSocketImpl: WebSocket,
    fetchToken: () => fetchGatewayToken(deviceId),
    // The api-pinned transport key, never a relay-supplied one: the relay is an
    // untrusted broker and session keys are sealed exclusively to that key.
    getPinnedDeviceKey: pinnedDeviceTransportKey,
  }),
);

configureTerminalPeerLinks({
  open: ({ deviceId, signal }) => openRtcTerminalLink({
    deviceId, signal, transport, fetchIceServers: (renew, abort) => fetchIceForBridge(deviceId, renew, abort),
    acquireRendezvous: () => rendezvousLifecycle.forDevice(deviceId).acquire(),
    clientId: () => rtcClientId(deviceId, pairedTransportKey(deviceId)),
  }),
  isCurrent: (context) => knownDeviceContext(context.deviceId) === context && canAnswer(context),
  onChanged: (context) => followTerminalsIfTheirs(context),
});

// One explicit attempt owner per device. This stage owns only the attempt and
// its provisional resources; deviceContexts remains the availability model.
const connectionAttempts = createDeviceConnectionAttempts();
const attemptedSelections = new Map();
const rtcSessionKeys = new WeakMap();
const pendingChoiceWrites = new Map();

// Recovery decides when another attempt may begin; connectionAttempts remains
// the sole owner of the attempt and every provisional transport it opens.
const deviceRecovery = createDeviceRecoverySupervisor({
  attempt: (deviceId, epoch) => attemptRecoveryDevice(deviceId, epoch),
  cancelAttempt: (deviceId) => connectionAttempts.forDevice(deviceId).cancel(),
});

/**
 * What the app listens to for "the reason the last dial failed has probably gone".
 *
 * Four signals, none of which is evidence about the machine on the other end,
 * all of which mean the wait is now pointless: the screen came back, the network
 * came back, the radio changed, the window was brought forward. A phone asleep for twenty minutes climbs the
 * back-off ladder out of its OWN absence, and the maintainer's was still
 * sitting on the top step when they picked it up — half a minute of nothing on
 * a device that was ready to connect (task #60).
 *
 * `visibilitychange` is the one that matters most and the one the app already had
 * for other purposes; `online` and the Network Information `change` are cheap and
 * cover a radio handover the screen never noticed. Each is recorded, so a report
 * carries the wake as well as the dials it caused.
 */
const WAKE_SIGNALS = Object.freeze([
  ["visible", () => document.visibilityState !== "hidden"],
  ["online", () => true],
  ["network-change", () => true],
  // The desktop app's window coming to the front. A window that was covered or
  // on another workspace, rather than minimised, was never hidden, so focusing
  // it fires no visibilitychange. Focus says nothing about whether the cause of
  // the last failure has gone — the 2026-10-21 report shows at least 30 s of
  // fast failures after a wake, and whether the network was back is what the
  // dial-failed `online` field now records — so it is only a hint to dial
  // early: it brings one dial forward and the back-off still governs.
  ["focus", () => true],
]);

let stopWakeWatch = null;

/** Retry every waiting device now, from the floor, because something changed —
 *  or, for a hint too weak to reset the ladder, bring the next dial forward
 *  within it (`deviceRecovery.nudge`). */
function wakeRecovery(reason, { hint = false } = {}) {
  const woken = hint ? deviceRecovery.nudge(reason) : deviceRecovery.wake(reason);
  // Only worth a line when it did something: a visibility flip on a healthy app
  // happens all day and says nothing.
  if (woken.woke.length) {
    recordConnectionDiagnostic("recovery", "woken", { reason, devices: woken.woke.length });
  }
  return woken;
}

/**
 * Listen for the four wake signals while the app is up. Re-entrant: asking
 * again re-arms the one set rather than adding a second.
 */
export function watchForWake() {
  stopWatchingForWake();
  const stopRtc = watchRtcWake((id) => {
    const key = dialSelectionKey(id);
    return () => {
      const selection = deviceTransportFor(id);
      // A speculative peer replacement bypasses Automatic. Leave a live
      // peer alone when the next fresh dial must try a tunnel first.
      return selection.kind === "webrtc" && !selection.automaticRoutes?.some(route => route.source === "hosted")
        && !connectionAttempts.isConnecting(id) && !deviceRecovery.snapshot(id) && dialSelectionKey(id, selection) === key;
    };
  }, connectOverChannels);
  const [visible] = WAKE_SIGNALS;
  const onVisible = () => {
    if (visible[1]()) wakeRecovery("visible");
  };
  const onOnline = () => wakeRecovery("online");
  const onNetworkChange = () => wakeRecovery("network-change");
  const onFocus = () => wakeRecovery("focus", { hint: true });
  // `navigator.connection` is absent on Safari and on desktop Firefox; a missing
  // signal costs nothing here because the other three still fire.
  const radio = globalThis.navigator?.connection;
  document.addEventListener("visibilitychange", onVisible);
  globalThis.addEventListener?.("online", onOnline);
  globalThis.addEventListener?.("focus", onFocus);
  radio?.addEventListener?.("change", onNetworkChange);
  stopWakeWatch = () => {
    stopRtc();
    document.removeEventListener("visibilitychange", onVisible);
    globalThis.removeEventListener?.("online", onOnline);
    globalThis.removeEventListener?.("focus", onFocus);
    radio?.removeEventListener?.("change", onNetworkChange);
  };
}

/** Stop listening (the gate took the app back, the account signed out). */
export function stopWatchingForWake() {
  stopWakeWatch?.();
  stopWakeWatch = null;
}

function selectionStillCurrent(deviceId, key) {
  const selection = deviceTransportFor(deviceId, { existing: true });
  // A tunnel can win a retry under the original WebRTC-only dial key.
  // If it is withdrawn, that key alone cannot identify the live endpoint.
  const endpoint = contextFor(deviceId)?.session?.transportSelectionKey;
  return dialSelectionKey(deviceId, selection) === key && (!endpoint || endpoint === selection.key);
}

export function syncDeviceRecoveryPresence(devices) {
  const listed = new Set(devices.map((device) => device.id));
  for (const [deviceId, key] of attemptedSelections) {
    if (listed.has(deviceId) && selectionStillCurrent(deviceId, key)) continue;
    retireAttemptSelection(deviceId);
    if (listed.has(deviceId)) retryDeviceConnection(deviceId);
  }
  deviceRecovery.syncPresence(httpRecoveryCandidates(devices));
}

function retireAttemptSelection(deviceId, { retireEndpoint = true } = {}) {
  attemptedSelections.delete(deviceId);
  deviceRecovery.stop(deviceId, { cancel: true });
  closeRendezvous(deviceId);
  blockCurrentDevice(deviceId, "transport-change");
  if (retireEndpoint) retireHttpSelection(deviceId);
}

onConnectionChoicesChanged((deviceId) => {
  const device = listedDevice(deviceId);
  if (!device || attemptedSelections.get(deviceId) === dialSelectionKey(deviceId)) return;
  prepareTransportChange(deviceId);
  if (wantsSession(device)) void connectDevice(deviceId, { reason: "transport-selection" }).catch(() => {});
  else syncHome(contextFor(deviceId));
});

export const deviceRecoverySnapshot = (deviceId) => deviceRecovery.snapshot(deviceId);
export const onDeviceRecoveryChanged = (listener) => deviceRecovery.subscribe(listener);

/** Close this machine's rendezvous whoever was holding it: the device is
 *  blocked, or gone, and nothing is negotiating with it any more. */
function closeRendezvous(deviceId) {
  rendezvousLifecycle.forDevice(deviceId).forceClose();
}

/** Let go of every attempt and rendezvous (sign-out, teardown): they are this
 *  account's, and none may land or remain open after the account has gone. */
export function forgetRendezvousSockets() {
  attemptedSelections.clear();
  pendingChoiceWrites.clear();
  deviceRecovery.reset();
  connectionAttempts.clear();
  clearTerminalPeerLinks();
  resetDeviceContexts();
  rendezvousLifecycle.clear();
  forgetRtcClientHints();
}

// ---- the connect sequence (spec rules 2 and 3) -------------------------------

/** Name why a device could not be reached, on the error that says so. The first
 *  answer wins: the layer nearest the failure knows best what it was. */
const becauseOf = (error, reason) => Object.assign(error, { blockedReason: error?.blockedReason || reason });

/** The same, for a step that is awaited rather than thrown in place. */
const failingAs = (reason, pending) =>
  pending.catch((error) => {
    throw becauseOf(error, reason);
  });

/** Which of rule 3's words this failure gets. Everything names itself on the
 *  way out; anything that did not is the connection failing. */
const reasonOf = (error) => error?.blockedReason || "failed";

/**
 * One device's E2EE session, minted over that device's rendezvous.
 *
 * Every rendezvous failure means the same thing — the bridge is not there to be
 * found — except a key that is not the one this account pinned, which is not an
 * outage at all: the machine answering is not the machine that was paired.
 */
async function mintAppSession(deviceId, rendezvous, authority) {
  try {
    const session = await openSession({
      rendezvous,
      transport,
      deviceId,
      // Automatic needs a verified greeting before the new session can make
      // the device available. User calls stay paused until adoption.
      isPaused: (method) => contextFor(deviceId)?.offline === true
        && !(method === "session.hello" && authority.provisional()),
      // The only carrier this session ever had has gone (rule 3's `lost`).
      onLost: () => {
        if (authority.current()) authority.lose();
      },
      // The bridge saying something moved. A frame nobody asked for reaches the
      // surfaces showing that device's state — except the signaling pushes,
      // which belong to the upgrade negotiating them.
      onPush: (payload) => {
        if (authority.adopted() && !isSignaling(payload.type)) dispatchChangeEvent(payload, deviceId);
      },
    });
    let regreeting = null;
    session.bridgeEpoch.onUnexpected(() => {
      if (!authority.current() || regreeting) return;
      const context = contextFor(deviceId);
      if (context?.session !== session) return;
      regreeting = greetLiveBridge(context, { isAuthoritative: () => authority.current() });
      void regreeting.finally(() => { regreeting = null; });
    });
    return session;
  } catch (error) {
    throw becauseOf(error, error?.securityCritical ? "refused" : "unreached");
  }
}

const fetchIceForBridge = (deviceId, renew, signal) =>
  renew ? fetchIceServers(deviceId, { turnRenewal: true, signal }) : fetchIceServers(deviceId);

function preloadIceForBridge(deviceId, renew) {
  const requestedAt = Date.now();
  const pending = fetchIceForBridge(deviceId, renew);
  pending.catch(() => {}); // A cancelled or mismatched mint has no consumer.
  return async (signal) => {
    const login = await pending;
    if (!login?.turn_ttl_s) return login;
    // The device may have slept during the handshake.
    if (Date.now() - requestedAt >= login.turn_ttl_s * 1000) return fetchIceForBridge(deviceId, renew, signal);
    return { ...login, requestedAt };
  };
}

// First dials overlap the mint with the handshake on known pairings. A
// bridge upgrade or rollback discards the prediction on this same dial.
function iceForLink(deviceId, preload) {
  const hint = turnRenewalHint(listedDevice(deviceId));
  let initial = preload && hint.known !== null ? preloadIceForBridge(deviceId, hint.known) : null;
  return (session) => {
    const renew = session.turnRenewal === true;
    hint.remember(renew);
    if (hint.known !== renew) initial = null;
    return (signal) => {
      const servers = initial ? initial(signal) : fetchIceForBridge(deviceId, renew, signal);
      initial = null;
      return failingAs("ice-servers", servers);
    };
  };
}

/**
 * This device's direct connection: the one carrier it will have.
 *
 * `rtc.*` rides the rendezvous — the session's own routing rule — and the two
 * cues below are what keeps the relay open only while something is negotiating:
 * bounded gathering completion lets it go, and a connection that failed asks
 * for it back
 * before it offers the restart.
 */
function openDirectLink(deviceId, session, sessionLease, authority, candidate, getIceServers) {
  let restartLease = null;
  return openPeerLink({
    openingSignal: candidate?.signal,
    binding: session.peerBinding,
    clientId: () => rtcClientId(deviceId, pairedTransportKey(deviceId)),
    signal: (method, params, options) => failingAs("refused", session.call(method, params, options)),
    fetchIceServers: getIceServers,
    onPush: session.onPush,
    confirmCarried: () => session.confirmCarried(),
    diagnosticId: `${deviceId}:${session.sessionId}`,
    onConnected: (signalingComplete) => {
      const lease = restartLease;
      restartLease = null;
      // Recovery restores the app immediately; its fresh native gathering
      // still owns this lease until candidates land or the budget expires.
      void Promise.resolve(signalingComplete).then(() => lease?.release());
    },
    onFailed: async () => {
      if (!authority.adopted()) throw new Error(`stale rendezvous restart for ${deviceId}`);
      const lease = sessionLease.reacquire();
      if (!lease) throw new Error(`stale rendezvous restart for ${deviceId}`);
      restartLease = lease;
      try {
        await session.reattachSignaling();
      } catch (error) {
        lease.release();
        if (restartLease === lease) restartLease = null;
        throw error;
      }
    },
  });
}

const listedDevice = (deviceId) => App.devices.find((device) => device.id === deviceId);
const pairedTransportKey = (deviceId) => listedDevice(deviceId)?.transport_public_key_b64 || null;
const devicePairing = (deviceId) => {
  const device = listedDevice(deviceId);
  return device ? pairingOf(device) : null;
};
function dialSelectionKey(deviceId, selection = deviceTransportFor(deviceId, { existing: true })) {
  const pairing = devicePairing(deviceId);
  // A change read can lose storage while a peer is serving this pairing.
  // Keep that session's push and loss callbacks authoritative. No provisional
  // candidate or HTTPS session can inherit the old dial key this way.
  if (selection.storageUnavailable && selection.kind === "webrtc") {
    const live = rtcSessionKeys.get(contextFor(deviceId)?.session);
    if (live && live.pairing === pairing) return live.key;
  }
  return JSON.stringify([pairing, selection.automaticKey ?? selection.key]);
}

// Intentionally content-free and bounded; support can ask a user to run this
// after a failure without requiring the console to have been open beforehand.
// The whole record rather than the events alone: somebody reading this out of a
// console is the person who most needs to know the ring dropped something (#60).
globalThis.buildConnectionDiagnostics = connectionDiagnosticReport;
// Its twin that asks rather than remembers: one carry check per machine, now.
globalThis.buildConnectionProbe = (timeoutMs) => probeConnections(timeoutMs);
// Whether the local cache every surface paints from is answering, and if not,
// since when and why (#169). Its events are in the dump above, as `local-cache`.
globalThis.buildCacheHealth = () => cacheHealth();

/**
 * Find this machine, open its connection, and put the session on it.
 *
 * `stillWanted` is asked once more with the connection open and before anything
 * is landed: a dial runs for as long as a relay round trip and two handshakes,
 * and the account can let the machine go in that time. What this dial opened is
 * this dial's to close — and nothing else is, because by then the machine may
 * have been handed back and a newer dial may have landed a session at it.
 */
async function connectOverChannels(deviceId, attempt, candidate, preloadIce) {
  if (!globalThis.RTCPeerConnection) {
    throw becauseOf(new Error("this browser cannot open a direct connection"), "no-webrtc");
  }
  const sessionLease = rendezvousLifecycle.forDevice(deviceId).acquire();
  attempt.own(sessionLease, (lease) => lease.release());
  let session;
  let link;
  let lifetime = null;
  const contextEra = deviceContextEra();
  const contextIdentity = deviceContextIdentity(deviceId);
  const key = dialSelectionKey(deviceId);
  const authority = {
    current: () => deviceContextEra() === contextEra
      && deviceContextIdentity(deviceId) === contextIdentity
      && dialSelectionKey(deviceId) === key
      && (lifetime?.current() ?? attempt.isCurrent()),
    provisional: () => Boolean(candidate) && !lifetime && authority.current(),
    adopted: () => Boolean(lifetime) && authority.current(),
    lose: () => lifetime && loseEstablishedConnection(deviceId, lifetime),
  };
  try {
    const prepareIce = iceForLink(deviceId, preloadIce);
    session = await mintAppSession(deviceId, sessionLease.rendezvous, authority);
    if (!authority.current()) {
      closeQuietly(session);
      throw new Error(`connection attempt for ${deviceId} was cancelled`);
    }
    if (!attempt.own(session, closeQuietly)) throw new Error(`connection attempt for ${deviceId} was cancelled`);
    link = await openDirectLink(deviceId, session, sessionLease, authority, candidate, prepareIce(session));
    // The session's path probe stands down while the link is putting the path
    // right itself (#30): a restart keeps the channels open and owns its own
    // verdict, and two things judging one path reach it twice.
    session.watchRecovery(() => link.recovery.snapshot().recovering);
    session.carryVoice?.(link);
    // The ring says which way each machine is carrying, read live off the link
    // (connectionStatus.js). It repaints on availability and on recovery, and a
    // re-nomination is neither — so a path that changed under a steady session
    // would otherwise keep showing the old word until something unrelated
    // redrew it (#31).
    link.onPathChanged(announceDeviceTransport);
    // And on every restart it begins and ends: a path being put right is a
    // machine being reconnected to, and the ring says so (#123).
    link.recovery.subscribe(announceDeviceTransport);
    if (!attempt.own(link, (owned) => owned.close())) {
      throw new Error(`connection attempt for ${deviceId} was cancelled`);
    }
    if (!authority.current()) throw new Error(`connection attempt for ${deviceId} was cancelled`);
    const landed = await landSession(session, link, sessionLease.release, attempt, authority, (adopted) => {
      lifetime = adopted;
      rtcSessionKeys.set(session, { pairing: devicePairing(deviceId), key });
      attempt.release(session);
      attempt.release(link);
      attempt.own(adopted, () => loseEstablishedConnection(deviceId, adopted));
    }, candidate);
    if (!attempt.isCurrent()) throw new Error(`connection attempt for ${deviceId} was cancelled`);
    attempt.release(lifetime);
    return landed.context;
  } finally {
    attempt.release(sessionLease);
    // A landed link owns the lease until its initial signaling settles.
    if (!lifetime?.current()) sessionLease.release();
  }
}

/**
 * Connect one device and land it (spec rule 3's sequence).
 *
 * Any failure blocks that device: its rendezvous and session close, its link is
 * dropped, its rows grey with the reason, and whatever was queued for a wire is
 * refused in those words. Nothing falls back to the relay. Recovery, the Retry
 * controls, and presence when the machine comes back all call this same one
 * attempt owner.
 */
export function connectDevice(deviceId, { recoveryEpoch = null, reason = "unnamed" } = {}) {
  handTerminalsTheirMint();
  const attemptOwner = connectionAttempts.forDevice(deviceId);
  // Who asked, and whether they started a dial or joined one. Five callers can
  // reach here — recovery's timer, the gate, a row's Retry, presence coming back,
  // and the stale-device guess — and when a phone woke on 2026-09-20 two dials
  // overlapped: the first completed, paid for a TURN allocation, and was discarded
  // as superseded the instant its channels opened (task #60 point 3). The attempt
  // owner single-flights on its own `active`, so whichever two callers raced did
  // so around that guard rather than through it, and nothing in the record said
  // which they were. Now it does.
  recordConnectionDiagnostic(`${deviceId}:dial`, "dial", {
    reason,
    joined: attemptOwner.connecting,
  });
  // Callers converge on the attempt owner's exact promise. Only the caller that
  // starts it reports its outcome to recovery, or one failure would advance the
  // backoff once per observer rather than once per dial.
  if (attemptOwner.connecting) return attemptOwner.connect(() => null);
  if (deviceRecovery.coolingDown(deviceId)) return Promise.reject(httpFailure("rate_limited"));
  const epoch = recoveryEpoch ?? deviceRecovery.beginAttempt(deviceId);
  const identity = deviceContextIdentity(deviceId);
  const key = dialSelectionKey(deviceId);
  const current = () => deviceContextIdentity(deviceId) === identity && dialSelectionKey(deviceId) === key;
  const pending = attemptOwner.connect(
    (attempt) => connectOnce(deviceId, attempt),
    { onFailure: (error) => { if (current()) connectionFailed(deviceId, error); } },
  );
  pending.then(
    () => { if (current()) deviceRecovery.connected(deviceId, { epoch }); },
    (error) => {
      if (current()) deviceRecovery.failed(deviceId, {
        epoch, retryable: retryableConnectionFailure(deviceId, error), retryAfterMs: error?.retryAfterMs,
      });
    },
  );
  return pending;
}

function attemptRecoveryDevice(deviceId, epoch) {
  retryDeviceConnection(deviceId);
  connectDevice(deviceId, { recoveryEpoch: epoch, reason: "recovery" }).catch(() => {});
}

function retryableConnectionFailure(deviceId, error) {
  const lifecycle = existingDeviceLifecycle(deviceId)?.snapshot();
  if (lifecycle?.securityStop || contextFor(deviceId)?.unsupported) return false;
  return !error?.securityCritical && !["no-webrtc", "http-setup"].includes(error?.blockedReason);
}

async function connectOnce(deviceId, attempt) {
  // Barred for good: offering the same pinned key to the same impostor again
  // would neither fix that nor tell anyone about it.
  const securityStop = existingDeviceLifecycle(deviceId)?.snapshot().securityStop;
  if (securityStop) throw new Error(securityStop);
  const selection = deviceTransportFor(deviceId);
  const key = dialSelectionKey(deviceId, selection);
  const firstDial = !attemptedSelections.has(deviceId);
  attemptedSelections.set(deviceId, key);
  if (selection.kind === "blocked") {
    if (selection.reason === "policy_unknown") void refreshDevices().catch(() => {});
    throw becauseOf(new Error(transportReasonText(selection.reason)), "http-setup");
  }
  // Each delayed candidate needs permission to start a new connection.
  const current = () => attempt.isCurrent() && dialSelectionKey(deviceId, deviceTransportFor(deviceId)) === key;
  const dial = (route, child, candidate) => route.kind === "http"
    ? connectOverHttp(deviceId, child, route, () => dialSelectionKey(deviceId) === key, candidate)
    : connectOverChannels(deviceId, child, candidate, firstDial);
  const routes = selection.automaticRoutes?.filter((route) => route.kind !== "webrtc" || globalThis.RTCPeerConnection);
  const connected = routes
    ? await raceAutomatic(routes, attempt, {
      current,
      choose: (route) => chooseAutomaticRoute(deviceId, selection, route),
      dial, prepare: checkCandidate,
    })
    : await dial(selection, attempt, null);
  if (current() && selection.automaticKey) {
    void rememberAutomaticRoute(deviceId, deviceTransportFor(deviceId)).catch(() => {});
  }
  return connected;
}

async function connectOverHttp(deviceId, attempt, selection, selectionCurrent, candidate) {
  try {
    return await openHttpDeviceConnection(deviceId, attempt, {
      selection,
      selectionCurrent, candidate,
      greet: greetLiveBridge,
      onLost: (lifetime, error) => loseEstablishedConnection(deviceId, lifetime, error?.retryAfterMs),
      onAdopt: (context) => { joinFeed(context); syncHome(context); followTerminalsIfTheirs(context, { freshSession: true }); },
      onDetached: () => followTerminalsIfTheirs({ deviceId }),
    });
  } catch (error) {
    error.blockedReason = httpBlockedReason(error);
    throw error;
  }
}

const httpAuthCodes = new Set(["authentication", "unauthorized", "binding_mismatch", "stale_owner", "untrusted_caller", "invalid_handle"]);
const httpCompatibilityCodes = new Set(["unsupported", "incompatible_transport", "unsupported_operation", "invalid_manifest"]);
const httpRecoveryReasons = new Map([
  ["scope_ended", "http-lost"],
  ["opening_refused", "http-lost"],
  ["sign_in", "http-sign-in"],
  ["wrong_bridge", "http-wrong-bridge"],
  ["desktop_update_required", "http-desktop-update"],
  ["network_permission", "http-permission"],
  ["network_permission_denied", "http-permission-denied"],
  ["rate_limited", "http-rate-limited"],
]);
const httpBlockedReason = (error) => {
  const recoveryReason = httpRecoveryReasons.get(error?.code);
  if (recoveryReason) return recoveryReason;
  if (httpAuthCodes.has(error?.code)) return "http-auth";
  if (httpCompatibilityCodes.has(error?.code)) return "http-unsupported";
  return ["network", "network_error"].includes(error?.code) ? "http-network" : "http-failed";
};

function captureChoiceScope(deviceId) {
  const accountEpoch = App.accountEpoch;
  const pairing = devicePairing(deviceId);
  const contextIdentity = deviceContextIdentity(deviceId);
  return () => pairing !== null && App.accountEpoch === accountEpoch && devicePairing(deviceId) === pairing
    && deviceContextIdentity(deviceId) === contextIdentity;
}

async function saveTransportChoice(deviceId, { option, transport, identity, removeAddress = false }, current) {
  if (!current()) throw httpFailure("scope_ended");
  await restoreHttpConnections();
  if (!current()) throw httpFailure("scope_ended");
  const previousKey = dialSelectionKey(deviceId);
  if (option) await selectConnectionOption(deviceId, option, { removeAddress });
  else if (transport === "http") {
    if (identity?.deviceId !== deviceId) throw new Error("The HTTPS address belongs to a different device.");
    await selectHttpConnection(identity);
  } else throw new Error("Choose a connection option.");
  return previousKey;
}

function prepareTransportChange(deviceId) {
  // Add by URL may have a new, verified grant waiting to be used. Cancelling
  // the previous attempt and session closes their endpoints independently.
  retireAttemptSelection(deviceId, { retireEndpoint: false });
  retryDeviceConnection(deviceId);
  syncDeviceRecoveryPresence(App.devices);
}

/** Serialize saves for one pairing. The next save need not wait for a dial. */
export function chooseDeviceTransport(deviceId, requested = {}) {
  const current = captureChoiceScope(deviceId);
  const prior = pendingChoiceWrites.get(deviceId) || Promise.resolve();
  const saved = prior.catch(() => {}).then(() => saveTransportChoice(deviceId, requested, current));
  pendingChoiceWrites.set(deviceId, saved);
  return saved.finally(() => {
    if (pendingChoiceWrites.get(deviceId) === saved) pendingChoiceWrites.delete(deviceId);
  }).then((previousKey) => {
    if (!current()) throw httpFailure("scope_ended");
    const key = dialSelectionKey(deviceId);
    const context = contextFor(deviceId);
    if (requested.removeAddress && previousKey === key) return context;
    if (requested.option && attemptedSelections.get(deviceId) === key) {
      if (connectionAttempts.isConnecting(deviceId)) return connectDevice(deviceId, { reason: "transport-selection" });
      if (canAnswer(context)) return context;
    }
    prepareTransportChange(deviceId);
    return connectDevice(deviceId, { reason: "transport-selection" });
  });
}

/** Apply only the failure the controller committed as authoritative. */
function connectionFailed(deviceId, error) {
  // A retry refused by the existing security stop did not try a connection.
  // Keep the original refusal rather than relabeling it as an ordinary outage.
  if (existingDeviceLifecycle(deviceId)?.snapshot().securityStop) return;
  recordConnectionDiagnostic(`${deviceId}:dial`, "dial-failed", {
    reason: reasonOf(error),
    status: error?.status ?? null,
    ...dialFailureDetail(error),
  });
  closeRendezvous(deviceId);
  if (error?.securityCritical) refuseDeviceConnection(deviceId, error.message);
  else blockCurrentDevice(deviceId, reasonOf(error));
  syncHome(contextFor(deviceId));
}

/** One device's peer link opened or closed. The terminals move only when they
 *  are on that device — another device's channel carries the stream to the
 *  wrong machine, and nothing about the wire theirs rides has changed. */
function followTerminalsIfTheirs(context, options) {
  if (context.deviceId === terminalDeviceId()) followTerminalDevice(options);
}

/**
 * The terminal channel of an established connection went.
 *
 * It costs the whole connection only where it is evidence about the PATH: the
 * terminals judging that nothing carried anywhere (`LIVENESS_TIMEOUT`), or an
 * app channel that has gone with it. Anything else — a stream that wedged
 * under a loaded bridge, a chunk this browser could not reassemble — costs the
 * terminals their session and nothing more, and they take a fresh one on the
 * channel the peer is still carrying.
 */
function loseTerminalWire(deviceId, lifetime, reason) {
  // The connection has already gone — the app channel went with the path, and
  // its own handler is what said so.
  if (!lifetime.current()) return false;
  if (reason === LIVENESS_TIMEOUT) {
    askTheAppSideBeforeBelievingIt(deviceId, lifetime);
    return false;
  }
  followTerminalsIfTheirs(contextFor(deviceId), { freshSession: true });
  return false;
}

/**
 * The terminals say nothing is carrying anywhere. Check it against the channel
 * they cannot see before ending the connection over it.
 *
 * This used to escalate straight to `loseEstablishedConnection`, on the reasoning
 * that a terminal liveness timeout means the whole path is dead. The reasoning is
 * sound and the inference is not: on 2026-09-20 a phone's terminal probe timed out
 * while the app channel was carrying perfectly well on a host/host pair, and a
 * healthy direct session was closed at 49 seconds for it (task #60). The terminals
 * ride one channel and judge one channel; only the app session can speak for the
 * other.
 *
 * So the verdict is now the app session's own probe, which already asks exactly
 * the right question: it treats a frame on EITHER channel inside the proof window
 * as proof of life, and only pings when neither has carried. If it finds the path
 * dead it severs the session itself, with its own logged verdict — which is what
 * makes this the "failed probe with a logged verdict" the task asks for rather
 * than a second, quieter way to close a connection.
 *
 * Either way the terminals are re-established immediately: that is the one thing
 * that is certainly needed, and it is what the non-timeout branch already does.
 */
function askTheAppSideBeforeBelievingIt(deviceId, lifetime) {
  const context = contextFor(deviceId);
  followTerminalsIfTheirs(context, { freshSession: true });
  const session = context?.session;
  recordConnectionDiagnostic(`${deviceId}:${session?.sessionId || "session"}`, "terminal-escalation", {
    state: "asking",
  });
  void Promise.resolve(session?.probePath?.("term.liveness") ?? "no-wire").then((verdict) => {
    if (!lifetime.current()) return;
    recordConnectionDiagnostic(`${deviceId}:${session?.sessionId || "session"}`, "terminal-escalation", {
      // "kept" is the case this fix exists for: the terminals were wrong about
      // the app channel, the shells are back, and the session was never touched.
      state: verdict === "dead" ? "escalated" : "kept",
      verdict,
    });
  });
}

function loseEstablishedConnection(deviceId, lifetime, retryAfterMs = 0) {
  if (!lifetime.current()) return false;
  if (!connectionAttempts.isConnecting(deviceId)) closeRendezvous(deviceId);
  const { context, changed } = loseDeviceConnection(deviceId, lifetime);
  if (!changed) return false;
  syncHome(context);
  // Before connectOnce hands the lifetime off, its own rejection is the failed
  // fresh attempt and owns the backoff. Starting recovery here would supersede
  // that epoch and turn repeated greeting-time drops into a silent tight loop.
  if (!connectionAttempts.isConnecting(deviceId) && !context.unsupported) {
    if (retryAfterMs) {
      const epoch = deviceRecovery.beginAttempt(deviceId, { resetFailures: true });
      deviceRecovery.failed(deviceId, { epoch, retryAfterMs });
    } else {
      deviceRecovery.recoverNow(deviceId);
    }
  }
  return true;
}

/**
 * Mint the terminals a session on one machine (spec rule 5).
 *
 * It is minted through that machine's own rendezvous — the same socket its app
 * session was minted on, reopened if it had closed — and rides that machine's
 * `term` channel from then on. Nothing is held open for it: the socket closes
 * again the moment neither this mint nor a negotiation needs it.
 */
async function mintTerminalSession(deviceId) {
  const context = contextFor(deviceId);
  const selection = deviceTransportFor(deviceId);
  if (!canAnswer(context) || selection.wssOnly) throw httpFailure("scope_ended");
  const appSession = context.session;
  const peerLink = terminalPeerLink(context);
  if (appSession.transport === "http") {
    if (!peerLink) throw new Error("the terminal RTC owner has closed");
    return peerLink.mintTerminal();
  }
  if (selection.kind !== "webrtc") throw httpFailure("scope_ended");
  return mintRtcTerminalOpening(deviceId, { context, appSession, peerLink, key: dialSelectionKey(deviceId, selection) });
}

async function mintRtcTerminalOpening(deviceId, { context, appSession, peerLink, key }) {
  const assertCurrent = () => {
    if (contextFor(deviceId) !== context || context.session !== appSession || terminalPeerLink(context) !== peerLink
      || dialSelectionKey(deviceId) !== key) {
      throw new Error("terminal peer was replaced during binding");
    }
  };
  const lease = rendezvousLifecycle.forDevice(deviceId).acquire();
  try {
    const minted = await lease.rendezvous.mint({});
    assertCurrent();
    const carrier = peerLink?.bindTerminal ? await peerLink.bindTerminal(minted) : peerLink?.term || null;
    assertCurrent();
    return {
      ...minted,
      carrier,
      peerLink,
      bridgeEpoch: appSession?.bridgeEpoch,
      release: lease.release,
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}

// Handed to the terminals at the first connect rather than at module scope:
// this module and the manager import one another through the app shell, so a
// call written at the top level would run while the manager was still being
// evaluated. Nothing can follow a device before one has been connected, so
// this is early enough.
let terminalsKnowTheirMint = false;
function handTerminalsTheirMint() {
  if (terminalsKnowTheirMint) return;
  terminalsKnowTheirMint = true;
  provideTerminalSessions(mintTerminalSession);
}

// ---- blocking one device, and letting one go ---------------------------------

/**
 * This machine cannot be reached: block it, in rule 3's words for why.
 *
 * Its context keeps everything it was holding — the rows stay in the rail,
 * greyed, the scope and drafts survive — and loses only the connection: the
 * session is closed, the link dropped, the rendezvous closed. What was waiting
 * for a wire is refused in the same words the strip over its surfaces shows,
 * rather than held for a channel that is not coming.
 */
function blockDevice(deviceId, reason) {
  const attempts = connectionAttempts.forDevice(deviceId);
  if (!attempts.connecting) attempts.cancel();
  closeRendezvous(deviceId);
  blockCurrentDevice(deviceId, reason);
  const context = contextFor(deviceId);
  syncHome(context);
  if (!context.unsupported) deviceRecovery.recoverNow(deviceId);
}

/**
 * A live device's direct connection ended — the channels went and no ICE
 * restart brought them back. That is rule 3's `lost`, and the fast signal that
 * a machine is not there: the presence poll is the other, slower one.
 */
export function goOffline(deviceId) {
  const context = contextFor(deviceId);
  if (!context || context.offline) return;
  blockDevice(deviceId, "lost");
}

/**
 * The account no longer lists this machine as online (spec rule 6).
 *
 * Its bridge has gone, so it is plainly away rather than blocked: nothing here
 * failed to reach it, and there is nothing for a reader to retry until the api
 * says it is back. A machine that WAS blocked and has now gone is written over
 * for the same reason — and because a block is what keeps this layer from
 * asking for a machine again, so one that is only away is asked for the moment
 * the account calls it online.
 */
export function deviceWentAway(deviceId) {
  if (usesHttp(deviceId)) return; // relay presence does not describe this endpoint
  const context = contextFor(deviceId);
  if (!context || (context.offline && !context.blocked)) return;
  // A connect in flight owns that machine's rendezvous: standing the machine
  // down would close the socket the handshake is being made over and re-block
  // the machine that was about to answer — on a list that is up to a heartbeat
  // window out of date. The dial says how it went, and the next poll writes
  // what the account says over it.
  if (connectionAttempts.isConnecting(deviceId)) return;
  deviceRecovery.stop(deviceId, { cancel: true });
  const attempts = connectionAttempts.forDevice(deviceId);
  attempts.cancel();
  closeRendezvous(deviceId);
  markDevicePresenceAway(deviceId);
  // Home may have moved off it — and if it has not, the surfaces that follow
  // home still have to say the device they are about cannot be reached.
  syncHome(contextFor(deviceId));
}

/**
 * Let a device go for good: the account no longer has it.
 *
 * The registry forgets the machine and tells every surface standing over it,
 * but three things it is holding are this layer's: the direct connection it may
 * be riding — retiring through the registry alone would leave an
 * RTCPeerConnection open for the life of the tab — the rendezvous that finds
 * it, and the bar on a machine that was refused, which is not a bar on a
 * machine the account no longer has.
 */
export function retireDevice(deviceId) {
  forgetVoiceServices(captureSettingsAccount(), deviceId);
  attemptedSelections.delete(deviceId);
  void forgetHttpConnection(deviceId).catch(() => {});
  // A dial in flight at this machine is called off first: whatever it lands or
  // fails at is about a machine the account no longer has.
  deviceRecovery.stop(deviceId, { cancel: false });
  connectionAttempts.retire(deviceId);
  // Closed first: this machine is not lost, it is gone, and nothing is to be
  // blocked on the way out.
  rendezvousLifecycle.retire(deviceId);
  forgetRtcClientHints(deviceId);
  return retireDeviceContext(deviceId);
}

/** What to say about a machine this client has stopped dialling, or "" while
 *  every machine is merely unreachable. A stop is the one connection failure a
 *  reader can act on and the only one that never resolves itself, so the
 *  screen holding the app says it out loud. */
export { deviceSecurityStopText as securityStopText } from "./core/deviceContexts.js";

/** Let go of every bar (sign-out, teardown): they are this account's, and the
 *  next account's machines have not been refused anything. */
export function forgetSecurityStops() {
  clearDeviceSecurityStops();
}

// ---- a settings page's view of a device --------------------------------------

/**
 * The session the app is already holding for one machine, for the page about
 * that machine.
 *
 * There is no second socket to open: the relay is a rendezvous and the bridge
 * refuses everything but `rtc.*` over it, so a page that wants to ask a machine
 * anything asks over the channel that machine's context already has. What it is
 * handed is a lease — closing it lets go of the watch, never of the machine's
 * own connection — and a machine that cannot answer is refused here, in the
 * same sentence its surfaces show.
 */
export async function openDeviceSettingsSession(deviceId, { onLost = () => {} } = {}) {
  const context = contextFor(deviceId);
  if (!canAnswer(context)) throw new Error(deviceAwayText(context, deviceNameOf(App.devices, deviceId)));
  const opened = context.session;
  let stopWatching = () => {};
  stopWatching = onDeviceStateChanged(() => {
    const now = contextFor(deviceId);
    if (canAnswer(now) && now.session === opened) return;
    stopWatching();
    onLost();
  });
  return {
    deviceId,
    // The device's own caller, not this session's: a reconnect replaces the
    // transport under a page that stays mounted, and every call is refused in
    // the account's words while the machine cannot answer.
    call: (...asked) => context.rpc(...asked),
    close: () => stopWatching(),
  };
}

// ---- greeting, landing, and which device is home -----------------------------

/** Greet a device that is live and unpaused: feature-detect push invalidation,
 *  subscribe that session to it, and read everything it has once. Not awaited by
 *  its callers — a slow greeting must not hold up the app, and a surface mounted
 *  before it lands is re-timed the moment it does.
 *
 *  Adopting the session armed this device's greeting (core/deviceContexts.js);
 *  a session greeted again — a new carrier, a restored path — arms one here,
 *  since the bridge answering may have restarted as another release. The
 *  selection this one settles is what releases it. A greeting that
 *  settles nothing — the session died before it said anything — is released
 *  here instead: the feed waits on that promise, and a machine whose greeting
 *  went missing must not be left unread for ever. */
export function greetLiveBridge(context, {
  suppressFailure = true,
  isAuthoritative = () => true,
  lifetime = null,
  receivedGreeting,
} = {}) {
  if (!isAuthoritative()) return Promise.resolve(false);
  const session = context?.session;
  if (!session) return Promise.resolve(false);
  const greetingAuthority = greetingInFlight(context);
  const isCurrent = () => isAuthoritative() && greetingAuthority.current();
  const repository = context.chatRepository;
  const greeting = greetBridge(session.call, {
    receivedGreeting,
    beforeRefresh: session.transport === "http" ? () => session.allowRefresh() : undefined,
    strict: !suppressFailure,
    deviceId: session.deviceId,
    // Session identity alone is insufficient: restoration can issue another
    // greeting on this same session before the first hello answers.
    isCurrent,
    isHistoryCurrent: () => context.active(),
    acceptGreeting: (greeting) => {
      if (session.acceptGreeting?.(greeting, { isCurrent }) === false) return false;
      void context.writeOperations?.bind({ session, greeting, active: isCurrent }).catch(() => {});
      return true;
    },
    onGreeting: (greeting) => {
      repository?.configureCapabilities(greeting);
      // Recover posts as soon as the opening can take writes, including when
      // background subscription setup is still in flight.
      if (greetingAuthority.stands()) void repository?.resolveUncertainPosts().catch(() => {});
      const pairing = pairedTransportKey(session.deviceId);
      rememberRtcClientSupport(session.deviceId, pairing, greeting);
      context.uploadQuotaHint = rtcClientId(session.deviceId, pairing);
    },
    // The session first, so a gate that lets the app back in finds it there;
    // then the device's context, which is where every surface reads what this
    // machine's bridge speaks (core/deviceContexts.js).
    install: (selection) => {
      const adapter = session.installAdapter(selection, { writeOperations: context.writeOperations });
      adoptBridgeSelection(context, selection, adapter, greetingAuthority);
      if (voiceProofBrowser()) {
        void rememberVoiceProvider(session.deviceId, session.voiceOffered?.(), () => isCurrent() && context.adapter === adapter);
        const account = captureSettingsAccount();
        if (account && adapter) void refreshVoiceServices(account, session.deviceId).catch(() => {});
      }
      return adapter;
    },
  }).then((settled) => {
    if (isCurrent()) {
      // Pictures first, and synchronously: the next repaint of a timeline the
      // reader is already looking at is what asks for them again, and it can be
      // milliseconds away.
      releaseDeferredAttachments(session.deviceId, repository);
      if (greetingAuthority.stands()) void context.secretMetadataCache?.refreshTracked().catch(() => {});
      void refreshBridgeUpdateStatus(session.deviceId, session.call, isCurrent).catch(() => {});
    }
    return settled;
  }).catch((error) => {
    // Wake greeting-dependent reads only after this failed session is marked
    // unavailable; otherwise the feed can send a request between the rejected
    // hello and the outer connection attempt's cleanup.
    if (!suppressFailure && isCurrent()) {
      if (lifetime) blockDeviceConnection(session.deviceId, lifetime, reasonOf(error));
    }
    throw error;
  }).finally(() => {
      // Only this session's own: a newer one has armed a greeting of its own,
      // and what this one failed to say is no answer about that bridge.
      releaseGreeting(context, greetingAuthority);
    });
  return suppressFailure ? greeting.catch(() => false) : greeting;
}

/** Ask this device's conversations for the pictures a dead path ate (#30), and
 *  record that it happened.
 *
 *  Recorded because a figure that stays on "loading" after a reconnect has two
 *  possible causes — nothing released it, or nothing repainted after it was
 *  released — and Settings → Diagnostics is where a reader's report has to be
 *  able to tell them apart. Silent when there was nothing waiting, which is
 *  almost every reconnect. */
function releaseDeferredAttachments(deviceId, repository) {
  const released = repository?.retryDeferredAttachments();
  if (!released?.paths) return;
  recordConnectionDiagnostic(`${deviceId}:attachments`, "attachments-released", released);
}

function watchSessionClose(deviceId, link, lifetime) {
  // The app channel IS the connection: it goes, the connection goes. The
  // terminal channel is one stream on the same path, and a path that died
  // takes both channels with it — so a term channel that goes ALONE is a
  // terminal stream to re-establish, not a device to drop. The one exception
  // is the terminals' own liveness judgement that nothing is carrying
  // anywhere, which says the path is dead in so many words.
  link.app.onClose(() => loseEstablishedConnection(deviceId, lifetime));
  const terminalClosed = (reason) => loseTerminalWire(deviceId, lifetime, reason);
  if (link.onTerminalClose) link.onTerminalClose(terminalClosed);
  else link.term?.onClose(terminalClosed);
}

/** Everything a device gets the moment it is live over its channels: the
 *  registry adopts it (a reconnect keeps that device's scope, drafts and
 *  controllers and only replaces its transport), it holds its connection, the
 *  bridge is greeted over that connection, and the feed starts reading it.
 *
 *  Nothing is dispatched to the user's surfaces before both channels are open
 *  (rule 2), so this is the first moment anything is asked of the machine. */
async function landSession(session, link, releaseInitialLease, attempt, authority, onAdopt, candidate) {
  let receivedGreeting;
  if (candidate) {
    receivedGreeting = await candidate.prepare(session, link);
    if (!authority.current()) throw new Error("Connection superseded");
    candidate.commit(link);
  }
  if (!authority.current()) throw new Error(`connection attempt for ${session.deviceId} was cancelled`);
  let context = knownDeviceContext(session.deviceId);
  let lifetime;
  attempt.release(session);
  attempt.release(link);
  try {
    ({ context, lifetime } = adoptDeviceConnection(session, link, () => {
      session.peer(null);
      followTerminalsIfTheirs(context);
    }));
  } catch (error) {
    closeQuietly(session);
    link.close("the session could not be adopted");
    throw error;
  }
  onAdopt(lifetime);
  if (!lifetime.current()) throw new Error("session replaced during adoption");
  watchSessionClose(session.deviceId, link, lifetime);
  // Every later carrier change re-establishes the session on the wire it took:
  // session.hello, and a read of every mounted surface.
  let initialGreeting = true;
  const greet = () => greetLiveBridge(context, {
    receivedGreeting: initialGreeting ? receivedGreeting : undefined,
    suppressFailure: !initialGreeting,
    isAuthoritative: authority.current,
    lifetime,
  });
  session.onCarrier(greet);
  // A restart that put a failed path right may have landed on a bridge that
  // restarted under it: that process answered the offer and carries this
  // session's id and key, and holds nothing else — no greeting, so no
  // subscriptions and no pushes (#123). The channel it rides has not changed,
  // so no carrier change greets it; this does, and reads everything again.
  link.onRestored(() => {
    if (!authority.current()) return;
    session.resetSqlReads();
    void greetLiveBridge(context, {
      isAuthoritative: authority.current,
      lifetime,
    }).then(() => syncRestoredDevice(session.deviceId, session));
  });
  // Bind the app channel before releasing signaling. The carrier callback is
  // the acknowledged session.hello, so the relay cannot disappear in the gap
  // between WebRTC opening and the application session becoming usable.
  try {
    if (receivedGreeting) await greet();
    else await session.peer(link.app);
  } finally {
    initialGreeting = false;
  }
  if (!attempt.isCurrent() || !authority.current()) {
    throw new Error(`connection attempt for ${session.deviceId} was cancelled`);
  }
  // The greeting makes the app usable; native ICE may still be registering a
  // host's mDNS name. Its bounded completion keeps signaling alive meanwhile.
  void Promise.resolve(link.whenInitialSignalingComplete?.()).then(releaseInitialLease);
  // A device the feed is not polling yet — the account's first session, one a
  // late device just opened — gets its own board watcher and reads it as soon
  // as its greeting is in.
  joinFeed(context);
  syncHome(context);
  followTerminalsIfTheirs(context, { freshSession: true });
  return { context, lifetime };
}

// The device followHomeContext was last run for. Home itself is derived — the
// account list and the pick say who it is — so this is not another answer to
// that question, only the record of which one the side effects below were last
// carried out for. Signing out forgets it, so the first device of the next
// account is taken in hand however familiar its name.
let followedHomeId = null;

/** Forget which device home was last followed for (sign-out, teardown). */
export function forgetHomeFollow() {
  followedHomeId = null;
}

/** Take the home device in hand: whose link the terminals ride, whose slice the
 *  surfaces about "here" read, and who is offered the captures nobody could
 *  send. The device picker is not among them — it is a filter over the account
 *  list and says nothing about where creation goes. Home is read off the
 *  account list and the pick, so nothing here writes who it is; everything a
 *  home move touches happens here, once. */
function followHomeContext(context) {
  followedHomeId = context.deviceId;
  // The terminals ride the home device's channel unless a link names another
  // machine: home moving is one of the two things that moves them (a route
  // change is the other).
  followTerminalDevice();
  // Every surface about "here" — the composer's destinations, the toolbar, the
  // capture decision page, the agent rail — keeps the home device's slice of
  // the snapshot it was last handed. Home moving is news about all of them and
  // about no bridge, so it is told from what the devices have already said.
  deliverFeed();
  if (!context.session || context.offline) return;
  // The gate's first session, a reconnect, a new home device: this is where
  // captures taken with no device to send them to are handed over.
  flushCaptures().catch(() => {
    /* still unreachable: the queue keeps them for the next session */
  });
}

/**
 * Send new projects and captures to this machine from now on.
 *
 * The account's one control for home (Settings → Creation device), and its only
 * writer: the pick is remembered, and whoever home is now is taken in hand.
 * Nothing is opened and nothing is closed — every paired device that can answer
 * is already live, and this says only where creation goes.
 */
export function chooseCreationDevice(deviceId) {
  rememberSelectedDevice(deviceId);
  syncHome();
}

/**
 * Catch the side effects up with whoever home is now.
 *
 * Nobody holds home: the account's device list and the user's pick say who it
 * is, and this is asked whenever one of those, or the home device itself, has
 * changed. `landed` is the context whose own state just changed — a device that
 * just landed or just went — and is taken in hand again even when it was
 * already home, because what the surfaces read off it is not what it was.
 */
export function syncHome(landed = null) {
  const followed = followedHomeId;
  // Nothing at all is online, so the account names no home: the side effects
  // stay on the device they were already following and run for it again, which
  // is how the picker and the composer come to say it has gone. At boot nothing
  // has been followed yet, which is how the device the pick names keeps home
  // while it is still handshaking.
  const home = homeContext() || contextFor(followed);
  if (home && (home.deviceId !== followed || home === landed)) followHomeContext(home);
}

// ---- opening every device ----------------------------------------------------

/**
 * Open every online device that has no live session, all at once.
 *
 * `first` is for a caller that needs A device — the gate, so the app starts on
 * whichever machine answers rather than on the slowest one; `settled` is every
 * context that came up. Nothing waits on the slowest device.
 *
 * This is also how a late device joins: the presence poll calls it after every
 * refresh (rule 6), and a machine that has just come online is one nothing is
 * holding a session for.
 *
 * `retry` is a READER asking — the waiting screen's account-wide Retry — rather
 * than the poll. A block is what keeps this layer from asking for a machine
 * again (rule 3), so it is the very thing a Retry undoes: every blocked machine
 * loses its mark here and is dialled, whatever the account list says about it.
 * The list is derived from a heartbeat and is up to a heartbeat window out of
 * date (rule 6), so the machines a reader is retrying are routinely ones it
 * still calls offline — asking only the ones it calls online would clear the
 * reason off every row and dial nobody.
 */
export function openDeviceSessions({ retry = false } = {}) {
  syncDeviceRecoveryPresence(App.devices);
  const unblocked = retry ? askBlockedMachinesAgain() : [];
  if (retry) for (const deviceId of unblocked) deviceRecovery.beginAttempt(deviceId, { resetFailures: true });
  const wanted = App.devices.filter(wantsSession).map((device) => device.id);
  const attempts = dialEach([...unblocked, ...wanted]);
  const dials = attempts.length ? attempts : guessAtStaleDevices();
  return { first: handled(firstContext(dials)), settled: handled(everyContext(dials)) };
}

/** Dial each of these machines once, however many of the lists above named it. */
function dialEach(deviceIds) {
  return [...new Set(deviceIds)].map((deviceId) => connectDevice(deviceId, { reason: "presence" }));
}

/**
 * Every machine this client blocked is to be asked again, and the ids of the
 * ones whose mark was cleared.
 *
 * The mark that says not to ask is cleared before the dial, or the dial is
 * refused by the block the reader is undoing — and the ids come back because a
 * cleared machine MUST be dialled: the dial is what puts a reason back on its
 * row (the failure blocks it again, in whatever words it failed with this
 * time), so a clear with no dial leaves the row saying nothing at all.
 *
 * A machine this client has barred is not one of them: its key was not the key
 * this account pinned, dialling it again would offer the same key to the same
 * impostor, and `refused` is the standing answer rather than one attempt's.
 *
 * How long a machine has been away is not news a Retry changes, so it keeps the
 * moment it went; what it goes back to wearing is what this attempt finds out.
 */
function askBlockedMachinesAgain() {
  const cleared = [];
  for (const context of knownContexts()) {
    if (!context.blocked || existingDeviceLifecycle(context.deviceId)?.snapshot().securityStop) continue;
    retryDeviceConnection(context.deviceId);
    cleared.push(context.deviceId);
  }
  return cleared;
}

/**
 * With nothing else to try, dial the machines the account calls offline.
 *
 * The api's presence is derived from a heartbeat, so a bridge that came back
 * since the last one is listed offline for up to a minute and a half. An
 * account holding nothing would sit on that stale list while a machine was
 * answering, so each such machine is asked once, without waiting on it: it
 * either answers, or it is blocked with its reason and waits for the poll to
 * say it is back.
 *
 * Only the machines whose listing could actually be that far behind, though
 * (core/devicePolicy.js). The guess is a hedge against a window of lag, not a
 * licence to dial the whole account: a machine the api has not heard from in
 * days is off, and asking the relay for it only earns another
 * `rejected session to device`.
 */
function guessAtStaleDevices() {
  if (liveContexts().length) return []; // something is answering; the poll will hear the rest
  return App.devices.filter(worthGuessingAt).map((device) => connectDevice(device.id, { reason: "stale-guess" }));
}

/** A machine nobody has asked for, whose listing this call has a reason to
 *  doubt: it is listed online already, or it beat recently enough that the
 *  offline it is wearing may simply not have caught up. */
function worthGuessingAt(device) {
  if (deviceTransportFor(device.id).kind === "blocked" || !neverAsked(device)) return false;
  return device.status === "online" || listingCouldBeLagging(device);
}

/** A machine nothing here has asked for yet: it has never answered and has
 *  never been blocked (no context either way — a page standing on its records
 *  is not an ask), has no dial on it now, and is not barred. */
function neverAsked(device) {
  if (existingDeviceLifecycle(device.id)?.snapshot().securityStop || openedContext(device.id)) return false;
  return !connectionAttempts.isConnecting(device.id);
}

/**
 * A device for this call to open: online by the account list, with nothing
 * already working on it.
 *
 * A machine this client has already failed to reach is not also asked by the
 * presence cadence: its recovery supervisor owns the next attempt while it is
 * still online, and a reader Retry may bring that attempt forward.
 */
function wantsSession(device) {
  const context = contextFor(device.id);
  if (deviceTransportFor(device.id).kind === "blocked") return false;
  if (existingDeviceLifecycle(device.id)?.snapshot().securityStop) return false;
  if (connectionAttempts.isConnecting(device.id) || context?.blocked) return false;
  return (device.status === "online" || canTryHttp(device.id)) && !canAnswer(context);
}

/** A caller usually wants one of the two promises. Handling the other here
 *  keeps a refused device from reading as an unhandled rejection, and leaves
 *  what the caller awaits exactly as it was. */
function handled(promise) {
  promise.catch(() => {});
  return promise;
}

function firstContext(attempts) {
  if (attempts.length) return Promise.any(attempts);
  // Nothing to open: either every online device is already live — and whoever
  // asked can use one of those — or there is no device to answer at all.
  const [live] = liveContexts();
  return live ? Promise.resolve(live) : Promise.reject(new Error("No device answered."));
}

async function everyContext(attempts) {
  const results = await Promise.allSettled(attempts);
  return results.filter((result) => result.status === "fulfilled").map((result) => result.value);
}
