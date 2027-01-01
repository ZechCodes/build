import { openCarrier, peerFrames } from "./carrier.js";
import { accessRefused, createTurnRenewal, readIceLogin, requireTurnLogin } from "./turnRenewal.js";
import { selectedTransportPair, TURN } from "./transportPath.js";
import { candidateTypeOf, createRelayHold, directPairStatus, hasLocalHostCandidate, offerHasHostCandidate } from "./iceCandidates.js";
import { recordConnectionDiagnostic } from "./connectionDiagnostics.js";
import { createDirectPairMonitor } from "./directPairMonitor.js";
import { browserCandidateDiagnostic, browserRtcErrorName, candidateDiagnostic, directPairNoTryReason, remoteCandidateOutcome, safeCandidateReason } from "./rtcDiagnostics.js";
import { acceptPeerAnswer, createPeerOffer, DTLS_JSON_PROTOCOL } from "./peerBinding.js";
import { createPeerIceQueue, isIceEndMarker } from "./peerIceQueue.js";
import { CHANNELS, VOICE_CHANNEL, createRoleBindings, terminalCredentials } from "./peerChannelBindings.js";
import { ASSET_CHANNEL } from "./rtcAssetWire.js";

const OPEN_TIMEOUT_MS = 15000;
const HELD_ICE_PUSH = Symbol("held ICE completion lease");

const blockedBy = (reason, message) => Object.assign(new Error(message), { blockedReason: reason });
const safeState = (state) => (["new", "connecting", "connected", "disconnected", "failed", "closed"].includes(state) ? state : "unknown");
const safeIceState = (state) => (["new", "checking", "connected", "completed", "disconnected", "failed", "closed"].includes(state) ? state : "unknown");
const candidateCounts = () => ({ host: 0, srflx: 0, prflx: 0, relay: 0, unknown: 0 });
const countedCandidateType = (candidate) => {
  const type = candidateTypeOf(candidate);
  return ["host", "srflx", "prflx", "relay"].includes(type) ? type : "unknown";
};
const nativeGatheringHasNoHosts = (round) => round.completed && round.gathered.host === 0 && !round.embeddedHost;
const browserOffersNoHosts = (round, stats) => nativeGatheringHasNoHosts(round) && !hasLocalHostCandidate(stats);

function createRecoveryStatus() {
  const listeners = new Set();
  let state = { epoch: 0, recovering: false };
  const transition = (recovering) => {
    state = { epoch: state.epoch + 1, recovering };
    for (const listener of [...listeners]) listener(state);
  };
  return {
    snapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin: () => transition(true),
    end: () => transition(false),
    clear: () => listeners.clear(),
  };
}

/** What a failed restart is recorded as: the two causes worth telling apart
 *  in a report, and everything else. */
const restartFailure = (error) =>
  (["timeout", "not-carried"].includes(error?.blockedReason) ? error.blockedReason : "failed");

// Check after the asynchronous ICE fetch, before allocating any native peer.
// After opening, cancellation belongs to the caller holding the link.
function watchOpening(signal) {
  signal?.throwIfAborted();
  return (close) => {
    const cancel = () => close("cancelled opening");
    signal?.addEventListener("abort", cancel);
    return () => signal?.removeEventListener("abort", cancel);
  };
}

/**
 * `confirmCarried` answers whether the session is carried over this link once a
 * restart says `connected` (#123) — the session's own ping, since only an
 * answer that crossed the channels proves they reach the process holding it.
 */
export async function openPeerLink({ signal, fetchIceServers, onPush, onConnected = () => {}, onFailed = () => {},
  confirmCarried, clientId, binding, openingSignal,
  RTCPeerConnectionImpl = globalThis.RTCPeerConnection, openTimeoutMs = OPEN_TIMEOUT_MS, diagnosticId = "peer" }) {
  const diagnostic = (event, detail = {}) => recordConnectionDiagnostic(diagnosticId, event, detail);
  const initialLogin = await withinDeadline(openTimeoutMs, () => readIceLogin(fetchIceServers));
  const { iceServers } = initialLogin;
  const sessionHandle = initialLogin.id;
  const renewal = createTurnRenewal((expiresAt, current) => renewTurn(expiresAt, current));
  const stopOnAbort = watchOpening(openingSignal);
  const selection = createPeerSelection(binding);
  const peer = new RTCPeerConnectionImpl({ iceServers });
  let voice = null;
  let assets = null;
  const createChannel = ([label, id]) => peer.createDataChannel(label, { negotiated: true, id, ordered: true });
  const channels = CHANNELS.map(createChannel);
  // One clock for both channels: they are one path, and a frame on either is
  // proof it is up. What reads it is the terminal session's liveness probe,
  // which must not judge a quiet channel beside a busy one as a dead peer.
  const frames = peerFrames();
  const carriers = channels.map((channel) => openCarrier({ channel, frames }));
  const { appBinder, termBinder } = createRoleBindings(binding, carriers, channels);
  const recovery = createRecoveryStatus();
  // How this connection ended up carrying — straight to the machine, or
  // through a TURN relay. Sampled when it lands and again after every ICE
  // restart, because a restart is where a path that was direct becomes a
  // relayed one. Null until the first sample answers.
  let transportPath = null;
  /** Told when the path this connection is carrying on CHANGES — which happens
   *  when it first lands, and again if a restart or the direct-pair attempt
   *  re-nominates. A subscription rather than a callback parameter, so nothing
   *  above has to be handed down into the link to hear about it. */
  const pathListeners = new Set();
  /** Told when a failed path has been put right and carries again (#123). The
   *  restart may have landed on a NEW bridge process — one that answered the
   *  offer and carries, and holds nothing of this session — so whoever owns
   *  the session greets it again. */
  const restoredListeners = new Set();
  /** This connection's stats, or null when the peer cannot be asked. Two readings
   *  are taken off them — which path is carrying, and whether a direct pair is
   *  worth trying — and neither may throw at its caller. */
  const peerStats = async () => {
    try {
      return await peer.getStats?.();
    } catch {
      return null;
    }
  };
  const sampleTransportPath = async (recordUnchanged = true, strict) => {
    try {
      const generation = negotiationGeneration;
      const pair = selectedTransportPair(await peerStats(), strict);
      if (torn || !pair || generation !== negotiationGeneration) return;
      const { path } = pair;
      const moved = path !== transportPath;
      transportPath = path;
      // Recorded on every landing, changed or not: "the restart came back on
      // relay again" is worth having in the timeline. Announced only on a
      // change, because that is what a surface has to redraw for.
      if (recordUnchanged || moved) diagnostic("carrying", { path });
      if (moved) for (const listener of [...pathListeners]) listener(path);
      return pair;
    } catch {
      /* a peer that cannot be asked says nothing, and the reader is told
         nothing rather than told wrong */
    }
  };
  const renewalPair = () => sampleTransportPath(false, true);
  let torn = false;
  let tornBecause = "closed by the client";
  let fatalError = null;
  let cancelWait = () => {};
  let stopWatching = () => {};
  /** Whether a negotiation is running. One at a time: two `createOffer` calls
   *  over one peer would race each other's local description, and the failure
   *  watcher and the direct-pair attempt can both want one. */
  let renegotiating = false;
  let negotiationGeneration = 0;
  const answerDiagnostic = () => {
    const generation = negotiationGeneration;
    return (state, error) => diagnostic("answer", {
      state, generation, ...(state === "error" ? { error: browserRtcErrorName(error) } : {}),
    });
  };
  let renegotiationDeadline = 0;
  let cancelSignaling = () => {};
  let initialSignalingComplete = Promise.resolve();
  let currentSignalingComplete = initialSignalingComplete;
  const newLocalCandidates = () => ({
    generation: negotiationGeneration, active: true, controller: new AbortController(), deadlineTimer: null, ufrags: new Set(), gathered: candidateCounts(), delivered: candidateCounts(), failed: candidateCounts(), pending: new Set(),
    completed: false, embeddedHost: false,
  });
  let localCandidates = newLocalCandidates();
  const rememberLocalOffer = (sdp) => {
    localCandidates.embeddedHost ||= offerHasHostCandidate(sdp);
    localCandidates.ufrags = iceUfrags(sdp);
  };
  const reportLocalCandidates = async (phase, round = localCandidates) => {
    const stats = nativeGatheringHasNoHosts(round) ? await peerStats() : null;
    const absence = browserOffersNoHosts(round, stats) ? { reason: "browser-no-host-candidates" } : {};
    diagnostic("local-candidates", {
      generation: round.generation, phase,
      gathered: { ...round.gathered }, delivered: { ...round.delivered }, failed: { ...round.failed }, ...absence,
    });
  };
  /** Whether a failed path is being put right in place: the restart the
   *  failure watcher runs, and the carry check after it. Not the optional
   *  direct-pair attempt, whose path works throughout. What the ring reads to
   *  say the machine is being reconnected to (#123), announced through
   *  `recovery`'s transitions. */
  let restoring = false;
  /** A caller that cannot ask its session is taken at ICE's word, as before. */
  const carried = async () => (confirmCarried ? confirmCarried() : true);
  // One optional restart per peer link. Preserve LAN resolution for this ICE
  // generation regardless of event ordering; consult it only on a steady TURN
  // path. Gathering and nomination can precede the browser's connected event.
  let upgradeAsked = false;
  let mdnsResolvedInGeneration = false;
  let mdnsUnresolvedInGeneration = false;
  let sweepEligibleInGeneration = false;
  let bridgeGeneration = null;
  let bridgeCandidateReason = null;
  let lastNoTryReason = null;
  const clearBridgeGenerationEvidence = () => {
    mdnsResolvedInGeneration = false;
    mdnsUnresolvedInGeneration = false;
    sweepEligibleInGeneration = false;
    bridgeGeneration = null;
    bridgeCandidateReason = null;
    lastNoTryReason = null;
  };
  const belongsToBridgeGeneration = (detail) => {
    if (bridgeGeneration === null) return true;
    return [detail.generation, detail.sweep?.generation].every((generation) => generation === undefined || generation === bridgeGeneration);
  };
  const bridgeUpgradeReason = () => {
    if (mdnsResolvedInGeneration) return "mdns-resolved";
    return sweepEligibleInGeneration && mdnsUnresolvedInGeneration ? "conntrack-sweep" : null;
  };
  const observed = [];
  const observe = (target, type, listener) => {
    target.addEventListener(type, listener);
    observed.push(() => target.removeEventListener(type, listener));
  };
  const attemptFailure = (error) => fatalError || error;
  const ensureActive = () => {
    if (fatalError) throw fatalError;
    if (torn) throw blockedBy("failed", "the peer connection closed");
  };
  // Relay candidates are held behind the direct ones at BOTH doors (task #31).
  // One hold per direction, because the two check lists are different lists: ours
  // is built from the candidates the bridge sends us, and the bridge's from the
  // ones we send it. Holding only our own outgoing candidates would tidy the
  // bridge's race and leave the browser's — and the browser is the offerer, so
  // the browser is the controlling agent, and nomination is the browser's.
  const holdInbound = createRelayHold({
    deliver: async (held) => {
      const lease = held?.[HELD_ICE_PUSH];
      const round = lease?.round || localCandidates;
      const candidate = lease ? lease.value.candidate : held;
      const detail = { ...browserCandidateDiagnostic(candidate), generation: round.generation };
      try {
        if (torn || !round.active) return;
        await iceWork(() => peer.addIceCandidate(candidate), round.controller.signal);
        diagnostic("remote-candidate", { ...detail, outcome: "accepted" });
      } catch (error) {
        if (!round.active) return;
        diagnostic("remote-candidate", { ...detail, outcome: remoteCandidateOutcome(error), error: browserRtcErrorName(error) });
        diagnostic("candidate-failed", { direction: "remote" });
      } finally { lease?.release(); }
    },
  });
  const outboundCandidatesDelivered = async (round = localCandidates) => {
    while (round.active && round.pending.size) await Promise.all([...round.pending]);
  };
  const holdOutbound = createRelayHold({
    deliver: (held) => {
      const { lease, round, value: gathered } = unpackIceLease(held, localCandidates);
      if (torn || !round.active) { lease?.release(); return; }
      if (lease && gathered === null && !selection.isClear()) { lease.release(); return; }
      const candidate = wireCandidate(gathered, round.ufrags, sessionHandle);
      const type = countedCandidateType(gathered);
      const delivery = iceWork(() => signal("rtc.ice", { candidate, ...roundControls(round) }, { signal: round.controller.signal }), round.controller.signal).then(() => {
        if (round.active) round.delivered[type] += 1;
      }).catch((error) => {
        if (!round.active) return;
        round.failed[type] += 1;
        const reason = safeCandidateReason(error?.details?.reason);
        diagnostic("candidate-failed", { direction: "local", ...(reason ? { reason } : {}) });
      }).finally(() => {
        lease?.release();
        round.pending.delete(delivery);
        if (round.active && peer.iceGatheringState === "complete") reportLocalCandidates("candidate-delivered", round);
      });
      round.pending.add(delivery);
    },
  });
  const roundControls = (round) => round.controls || selection.controls();
  const heldLease = (value, release) => ({ type: candidateTypeOf(candidateForHold(value)), [HELD_ICE_PUSH]: { value, release, round: localCandidates } });
  const failIce = (error) => {
    fatalError = error;
    tearDown("the ICE candidate queue overflowed");
  };
  const selectedIceValue = (value, original) => selection.isClear() ? value : original;
  const outboundIce = boundedIce(binding, (value, release, original) => holdOutbound.offer(heldLease(selectedIceValue(value, original), release)),
    (original) => selection.isClear() || original !== null);
  const inboundIce = boundedIce(binding, (value, release, original) => holdInbound.offer(heldLease(selectedIceValue(value, original), release)), (push) => selection.acceptsIce(push));
  const releaseIce = () => {
    localCandidates.controls = selection.controls();
    outboundIce?.open();
    inboundIce?.open();
  };
  const receiveIce = (push) => {
    if (binding && !localCandidates.active) return;
    if (!binding) return holdInbound.offer(push.candidate);
    if (!selection.mayAcceptIce(push)) return;
    try {
      if (!selection.ready() || selection.acceptsIce(push)) inboundIce.offer(push);
    } catch (error) { failIce(error); }
  };
  const receiveCandidateDiagnostic = (push) => {
    const detail = candidateDiagnostic(push);
    if (!detail) return;
    diagnostic("candidate-diagnostics", detail);
    // Ordered on the bound channel before this ICE generation's candidates.
    // It clears any old resolver result queued while recovery was starting.
    if (detail.phase === "generation") {
      clearBridgeGenerationEvidence();
      bridgeGeneration = detail.generation ?? null;
      return;
    }
    if (!belongsToBridgeGeneration(detail)) return;
    bridgeCandidateReason = detail.reason;
    mdnsUnresolvedInGeneration = detail.candidates.mdns_pending > 0 || detail.candidates.mdns_unresolved > 0;
    // The aggregate tracks eligible unresolved ports through completed or
    // expired send windows. A later skipped port cannot erase another port's
    // evidence; resolution and direct selection retire it in the driver.
    if (detail.sweep) sweepEligibleInGeneration = detail.sweep.eligible_unresolved > 0;
    // A newly resolved LAN address warrants fresh browser nomination even
    // when the old browser checklist cannot show that pair as succeeded.
    if (detail.phase === "mdns-resolved" && detail.candidates.mdns_resolved > 0) mdnsResolvedInGeneration = true;
  };
  const pushHandlers = new Map([
    ["rtc.ice", receiveIce],
    ["rtc.diagnostics", receiveCandidateDiagnostic],
  ]);
  const unsubscribe = onPush((push) => {
    if (torn) return;
    pushHandlers.get(push.type)?.(push);
  });
  const queueOutgoingCandidate = (candidate) => {
    try {
      if (outboundIce) outboundIce.offer(candidate);
      else if (candidate) holdOutbound.offer(candidate);
    } catch (error) { failIce(error); }
  };
  const outgoingForRound = (round) => (event) => {
    if (torn || round !== localCandidates || !round.active) return;
    if (binding && !candidateMatchesRound(event.candidate, round.ufrags)) return;
    if (isIceEndMarker(event.candidate)) {
      round.completed = true;
      void reportLocalCandidates("gathering-complete", round);
      queueOutgoingCandidate(event.candidate);
      return;
    }
    round.gathered[countedCandidateType(event.candidate)] += 1;
    diagnostic("local-candidate", { ...browserCandidateDiagnostic(event.candidate), generation: round.generation });
    queueOutgoingCandidate(event.candidate);
  };
  let outgoingCandidate = outgoingForRound(localCandidates);
  peer.addEventListener("icecandidate", outgoingCandidate);
  const watchNewCandidateRound = () => {
    peer.removeEventListener("icecandidate", outgoingCandidate);
    outgoingCandidate = outgoingForRound(localCandidates);
    peer.addEventListener("icecandidate", outgoingCandidate);
  };
  /** What ICE says about this path, for everything riding it to read. The
   *  browser runs consent checks of its own (RFC 7675) and takes the state off
   *  `connected` when they stop being answered, so this is a better answer to
   *  "is the path there" than any silence an application can measure. */
  const readIceState = () => {
    frames.connected = ["connected", "completed"].includes(peer.iceConnectionState)
      || peer.connectionState === "connected";
  };
  observe(peer, "connectionstatechange", () => {
    readIceState();
    diagnostic("state", { state: safeState(peer.connectionState) });
  });
  observe(peer, "iceconnectionstatechange", () => {
    readIceState();
    diagnostic("ice-state", { state: safeIceState(peer.iceConnectionState) });
  });
  observe(peer, "icegatheringstatechange", () => {
    const state = ["new", "gathering", "complete"].includes(peer.iceGatheringState) ? peer.iceGatheringState : "unknown";
    diagnostic("gathering-state", { state, generation: negotiationGeneration });
  });
  for (const channel of channels) {
    observe(channel, "close", () => diagnostic("channel", { channel: channel.label, state: "closed" }));
    observe(channel, "error", () => diagnostic("channel", { channel: channel.label, state: "error" }));
  }
  /** Take the connection down, saying why.
   *
   *  The reason is not decoration: a peer that closed with nothing said is a
   *  reconnect nobody can account for afterwards, and that is exactly the
   *  state a browser re-minting its session every six seconds leaves its
   *  reader in. Every caller names one. */
  const tearDown = (reason = "closed by the client") => {
    if (torn) return;
    torn = true;
    tornBecause = reason;
    stopCandidateRound(localCandidates);
    cancelSignaling();
    cancelWait();
    stopWatching();
    directPairMonitor.close();
    renewal.clear();
    recovery.clear();
    pathListeners.clear();
    restoredListeners.clear();
    holdInbound.close();
    holdOutbound.close();
    inboundIce?.close();
    outboundIce?.close();
    appBinder.close();
    termBinder.close();
    unsubscribe();
    for (const stopObserving of observed.splice(0)) stopObserving();
    peer.removeEventListener("icecandidate", outgoingCandidate);
    frames.connected = false;
    for (const carrier of carriers) carrier.close();
    voice?.close();
    peer.close();
    diagnostic("closed", { reason: tornBecause });
    signal("rtc.close", selection.controls()).catch(() => {});
  };

  /** After TURN has been steady for 20 s, keep watching for direct evidence.
   *  A succeeded alternative pair warrants one re-nomination attempt. Late
   *  mDNS resolution also warrants fresh browser checks and nomination. An
   *  eligible unresolved host sweep warrants a fresh generation too: browser
   *  host pairs that exhausted their checks cannot be revived in place.
   *  With neither evidence, the working TURN path is left alone. */
  // One optional upgrade attempt for this peer link's entire lifetime.
  // Recovery reuses the peer and does not renew that budget.
  const mayMonitorDirectPair = () => !torn && !renegotiating && transportPath === TURN;
  const mayTryDirectPair = () => !upgradeAsked && mayMonitorDirectPair();
  const directPairIsWorthTrying = async () => {
    if (!mayTryDirectPair()) return null;
    const generation = negotiationGeneration;
    const stats = await peerStats();
    const status = directPairStatus(stats);
    // Recovery may have started while getStats was pending. It owns this
    // negotiation; a stale checklist must not create a concurrent offer.
    if (!mayTryDirectPair() || generation !== negotiationGeneration) return null;
    if (status.worthTrying) return status.reason;
    const noBrowserHosts = browserOffersNoHosts(localCandidates, stats);
    const discoveryReason = noBrowserHosts ? null : bridgeUpgradeReason();
    if (discoveryReason) return discoveryReason;
    const reason = noBrowserHosts ? "browser-no-host-candidates" : directPairNoTryReason(status.reason, bridgeCandidateReason);
    if (reason !== lastNoTryReason) diagnostic("direct-pair", { state: "none-to-try", reason });
    lastNoTryReason = reason;
    return null;
  };

  /** What the second run at the race landed on. */
  const reportDirectPair = () =>
    diagnostic("direct-pair", {
      state: transportPath === TURN ? "stayed-relayed" : "renominated",
      path: transportPath,
    });

  /** The attempt did not land. The session stays on relay, which is the whole
   *  point of it being optional — unless the restart left the path itself
   *  broken, because sitting on a dead peer is worse than reconnecting. */
  const directPairFailed = (error) => {
    const pending = error?.blockedReason === "timeout" && frames.connected && peer.iceGatheringState === "gathering";
    diagnostic("direct-pair", {
      state: pending ? "pending" : "failed", reason: error?.blockedReason === "timeout" ? "timeout" : "failed", path: transportPath,
    });
    if (!torn && ["failed", "disconnected"].includes(peer.connectionState)) {
      tearDown("the direct-pair attempt left the path failed");
    }
  };

  /** Let go of what the attempt took, whichever way it went. `onConnected` is
   *  the rendezvous lease `renegotiate` acquired: a lease held after a failed
   *  attempt would keep a relay socket open for the life of the session, which
   *  rule 1 does not allow. */
  const directPairFinished = async () => {
    if (!torn) {
      holdInbound.stopHolding();
      holdOutbound.stopHolding();
      try {
        await withinDeadline(Math.max(1, renegotiationDeadline - Date.now()), () => outboundCandidatesDelivered(),
          (cancel) => (cancelWait = cancel));
      } catch { /* the existing restart deadline also bounds lease cleanup */ }
    }
    renegotiating = false;
    if (torn) return;
    recovery.end();
    await onConnected();
  };

  const handleDirectFailure = async (error) => {
    if (sessionHandle && accessRefused(error)) tearDown("RTC access ended");
    else if (error?.turnWithheld) await renewalFailed(error, Infinity);
    else directPairFailed(error);
  };

  const attemptDirectPair = async () => {
    const reason = await directPairIsWorthTrying();
    if (!reason || !mayTryDirectPair()) return;
    upgradeAsked = true;
    renegotiating = true;
    diagnostic("direct-pair", { state: "trying", reason });
    recovery.begin();
    try {
      const previous = sessionHandle ? await renewalPair() : null;
      if (sessionHandle && previous?.path !== TURN) return;
      await renegotiate("direct-pair", previous);
      readIceState();
      await sampleTransportPath();
      reportDirectPair();
    } catch (error) {
      await handleDirectFailure(error);
    } finally {
      await directPairFinished();
    }
  };

  const monitorDirectPair = async () => {
    if (!upgradeAsked) return attemptDirectPair();
    // An ICE restart may preserve the old connected path while new checks run.
    // Continue reading nomination after the attempt, without issuing another.
    await sampleTransportPath(false);
    if (!torn && transportPath !== TURN) reportDirectPair();
  };
  const directPairMonitor = createDirectPairMonitor({
    check: monitorDirectPair, canCheck: mayMonitorDirectPair, hasAttempted: () => upgradeAsked,
  });

  // Keep signaling while native gathering finishes, independently of app
  // readiness. A late mDNS host candidate otherwise queues behind a closed
  // rendezvous and the bridge can only report that it received no hosts.
  const expirePendingIce = (round) => {
    if (!binding || round !== localCandidates || torn) return;
    const pending = inboundIce.hasPending() || outboundIce.hasPending() || round.pending.size > 0;
    stopCandidateRound(round);
    inboundIce.reset();
    outboundIce.reset();
    holdInbound.reset();
    holdOutbound.reset();
    round.pending.clear();
    if (pending && !round.renewing) {
      fatalError = blockedBy("timeout", "pending ICE setup expired");
      tearDown("pending ICE setup expired");
    }
  };
  const armCandidateDeadline = (round, deadline) => {
    if (binding) round.deadlineTimer = setTimeout(() => expirePendingIce(round), Math.max(1, deadline - Date.now()));
  };
  const finishSignaling = async (deadline) => {
    let cancelGathering = () => {};
    let cancelDeadline = () => {};
    const cancel = () => { cancelGathering(); cancelDeadline(); };
    cancelSignaling = cancel;
    const round = localCandidates;
    try {
      await withinDeadline(Math.max(1, deadline - Date.now()), async () => {
        await gatheringComplete(peer, (cancel) => (cancelGathering = cancel), ensureActive);
        await holdOutbound.whenReleased();
        await outboundCandidatesDelivered(round);
      }, (cancel) => (cancelDeadline = cancel));
      reportLocalCandidates("signaling-complete", round);
    } catch (error) {
      if (error?.blockedReason === "timeout") expirePendingIce(round);
      reportLocalCandidates(error?.blockedReason === "timeout" ? "timeout" : "cancelled", round);
    } finally {
      cancelGathering();
      if (cancelSignaling === cancel) cancelSignaling = () => {};
    }
  };

  const stopOpeningWatch = stopOnAbort(tearDown);
  try {
    diagnostic("negotiating", { phase: "initial" });
    const initialDeadline = Date.now() + openTimeoutMs;
    armCandidateDeadline(localCandidates, initialDeadline);
    await withinDeadline(openTimeoutMs, async (remaining) => {
      await offer(peer, signal, initialLogin, {}, ensureActive, clientId, rememberLocalOffer, answerDiagnostic(), selection, { signal: localCandidates.controller.signal });
      ensureActive();
      releaseIce();
      appBinder.select(selection.current());
      termBinder.select(selection.current());
      initialSignalingComplete = finishSignaling(initialDeadline);
      currentSignalingComplete = initialSignalingComplete;
      await Promise.all([
        usable(peer, channels, remaining(), diagnostic, (cancel) => (cancelWait = cancel), ensureActive, true),
        appBinder.bound(),
      ]);
    }, (cancel) => (cancelWait = cancel));
    readIceState();
    // The race this hold was protecting is decided: a relay candidate arriving
    // now cannot displace what is already nominated, so there is nothing left to
    // buy by delaying it — and a session that later needs TURN to survive an ICE
    // restart wants every candidate it can get.
    holdInbound.stopHolding();
    holdOutbound.stopHolding();
    diagnostic("connected", { phase: "initial" });
    await sampleTransportPath();
  } catch (error) {
    tearDown(`the connection never opened: ${error?.blockedReason || "failed"}`);
    throw attemptFailure(error);
  } finally {
    stopOpeningWatch();
  }

  const refreshLogin = async (phase, previousPair, check) => {
    await onFailed(); // reattach the sealed signaling carrier
    check();
    diagnostic("restarting", { phase });
    const login = await readIceLogin(fetchIceServers, sessionHandle, localCandidates.controller.signal);
    check();
    if (sessionHandle !== login.id) throw new Error("Changing the RTC session requires a new opening");
    if (sessionHandle && phase !== "restart") requireTurnLogin(login);
    if (previousPair) {
      // An optional upgrade may have landed while the mint was in flight.
      const latest = await renewalPair();
      check();
      if (latest?.path !== TURN || latest.id !== previousPair.id) return null;
      localCandidates.rotating = true;
    }
    return login;
  };

  /**
   * Put this connection through an ICE restart: a fresh set of servers, a fresh
   * gather, a fresh set of checks, over a rendezvous the caller reopens for it.
   *
   * Shared by network recovery, the optional attempt at a direct path and
   * scheduled TURN renewal. The caller decides what a failure costs.
   */
  const renegotiate = async (phase, previousPair = null, expiresAt = Infinity) => {
    cancelSignaling();
    negotiationGeneration += 1;
    selection.begin();
    stopCandidateRound(localCandidates);
    outboundIce?.reset();
    inboundIce?.reset();
    localCandidates = newLocalCandidates();
    localCandidates.renewing = phase === "renewal";
    watchNewCandidateRound();
    renegotiationDeadline = Math.min(Date.now() + openTimeoutMs, expiresAt);
    armCandidateDeadline(localCandidates, renegotiationDeadline);
    let cancelActivity = () => {};
    let negotiationActive = true;
    const ensureNegotiationActive = () => {
      ensureActive();
      if (!negotiationActive) throw blockedBy("failed", "the ICE negotiation ended");
    };
    holdInbound.reset();
    holdOutbound.reset();
    if (phase !== "direct-pair") {
      holdInbound.stopHolding();
      holdOutbound.stopHolding();
    }
    clearBridgeGenerationEvidence();
    try {
      await withinDeadline(Math.max(1, renegotiationDeadline - Date.now()), async (remaining) => {
        const login = await refreshLogin(phase, previousPair, ensureNegotiationActive);
        ensureNegotiationActive();
        if (!login) return;
        peer.setConfiguration?.({ ...peer.getConfiguration?.(), iceServers: login.iceServers });
        await offer(peer, signal, login, { iceRestart: true }, ensureNegotiationActive, clientId, rememberLocalOffer, answerDiagnostic(), selection, { signal: localCandidates.controller.signal });
        ensureNegotiationActive();
        releaseIce();
        if (phase === "direct-pair") {
          await gatheringComplete(peer, (cancel) => (cancelActivity = cancel), ensureNegotiationActive);
          ensureNegotiationActive();
          await Promise.all([holdInbound.whenReleased(), holdOutbound.whenReleased()]);
          ensureNegotiationActive();
          await outboundCandidatesDelivered();
          ensureNegotiationActive();
        } else {
          currentSignalingComplete = finishSignaling(renegotiationDeadline);
        }
        await usable(peer, channels, remaining(), diagnostic, (cancel) => (cancelActivity = cancel), ensureNegotiationActive);
        ensureNegotiationActive();
        if (previousPair) {
          await confirmRotation(previousPair, ensureNegotiationActive, (cancel) => (cancelActivity = cancel));
          ensureNegotiationActive();
          diagnostic("connected", { phase });
        }
        renewal.install(login);
      }, (cancel) => (cancelWait = () => { cancelActivity(); cancel(); }));
    } catch (error) {
      expirePendingIce(localCandidates);
      throw error;
    } finally {
      negotiationActive = false;
      cancelActivity();
    }
  };

  // During an ICE restart the browser can stay connected on the old pair.
  // Wait for a new nomination before asking whether the channels carry.
  const confirmRotation = async (previous, check, registerCancel) => {
    for (;;) {
      const selected = await renewalPair();
      check();
      if (selected && replacedRelayPair(previous, selected)) break;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 200);
        registerCancel(() => { clearTimeout(timer); resolve(); });
      });
      check();
    }
    if (!(await carried())) throw blockedBy("not-carried", "the renewed route did not carry");
  };

  const renewalFailed = async (error, expiresAt) => {
    if (torn) return;
    if (accessRefused(error)) return tearDown("RTC access ended");
    const latest = await renewalPair();
    if (latest?.path === TURN && (localCandidates.rotating || error?.turnWithheld || Date.now() >= expiresAt)) {
      return tearDown("TURN renewal did not land");
    }
    diagnostic("turn-renewal", { state: "deferred" });
    return error?.retryAt;
  };

  // This is maintenance of a working session, not a recovery. Publishing
  // recovery or greeting again would retire voice and reset subscriptions.
  const renewTurn = async (expiresAt, current) => {
    if (renegotiating) return;
    const previous = await renewalPair();
    if (!current() || renegotiating || !previous) return;
    // ICE can move a direct path onto a gathered relay without a restart.
    // Keep sampling locally, with no mint or signaling on the direct path.
    if (previous.path !== TURN) return Date.now() + 60000;
    if (Date.now() >= expiresAt) return tearDown("TURN login expired");
    renegotiating = true;
    try {
      await renegotiate("renewal", previous, expiresAt);
    } catch (error) {
      return await renewalFailed(error, expiresAt);
    } finally {
      await onConnected(currentSignalingComplete);
      renegotiating = false;
      directPairMonitor.start();
      if (!torn && ["failed", "disconnected"].includes(peer.connectionState)) void restorePath();
    }
  };

  const restorePath = async () => {
    if (renegotiating) return; // one negotiation at a time; see `attemptDirectPair`
    renegotiating = true;
    restoring = true;
    recovery.begin();
    try {
      await renegotiate("restart");
      if (torn) return;
      // `connected` here is ICE's and DTLS's word. After the bridge restarts,
      // the NEW process answers this offer and the channels still read `open`
      // from the association the old one took with it, so nothing crosses
      // them — and each restart would "land" again, six seconds apart, for
      // ever, with the session never reported lost (#123). Still recovering
      // while this is asked, so the path probe leaves the verdict to it.
      if (!(await carried())) throw blockedBy("not-carried", "the restarted path does not carry this session");
      if (torn) return;
      // The failure watcher is latched for the whole of this restart, carry
      // check included, so a path that failed again while it was asked was
      // heard by nobody. Reported as landed, it would sit failed until the
      // app's own probe severed it (#130).
      if (["failed", "disconnected"].includes(peer.connectionState)) {
        throw blockedBy("failed", "the restarted path failed again before it was confirmed");
      }
      readIceState();
      diagnostic("connected", { phase: "restart" });
      await sampleTransportPath();
      restoring = false;
      recovery.end();
      await onConnected(currentSignalingComplete);
      for (const listener of [...restoredListeners]) listener();
    } catch (error) {
      restoring = false;
      diagnostic("restart-failed", { reason: restartFailure(error) });
      tearDown("the ICE restart did not land");
    } finally {
      restoring = false;
      renegotiating = false;
      directPairMonitor.start();
    }
  };
  stopWatching = watchForFailure(peer, diagnostic, restorePath);
  renewal.install(initialLogin);
  directPairMonitor.start();
  const [rawApp, rawTerm] = carriers;
  const applicationCarrier = () => selection.isClear() ? appBinder.bound() : rawApp;
  const app = await applicationCarrier();
  app.assetChannel = () => {
    ensureActive();
    return assets ??= createChannel(ASSET_CHANNEL);
  };
  return {
    app,
    get term() { return selection.isClear() ? termBinder.carrier() : rawTerm; },
    onTerminalClose: (listener) => rawTerm.onClose(listener),
    bindTerminal: async (minted) => {
      ensureActive();
      if (!selection.isClear()) return rawTerm;
      const credentials = terminalCredentials(minted, binding);
      return termBinder.begin(credentials, { type: "channel_bind_begin_v1", session_id: credentials.sessionId, peer_token: selection.controls().peer_token });
    },
    /** The voice channel, made the first time it is asked for. It is nothing
     *  this link judges itself by: not awaited, not watched, not reported. */
    voiceChannel() {
      ensureActive();
      return voice ??= createChannel(VOICE_CHANNEL);
    },
    whenInitialSignalingComplete: () => initialSignalingComplete,
    recovery,
    restoring: () => restoring,
    transportPath: () => transportPath,
    /** Hear when this connection starts carrying a different way. Returns the
     *  unsubscribe, which is the only way off. */
    onPathChanged(fn) {
      pathListeners.add(fn);
      return () => pathListeners.delete(fn);
    },
    /** Hear when a failed path carries again after its restart. Returns the
     *  unsubscribe. Not told after the optional direct-pair attempt: that runs
     *  on a path that never failed, so the process behind it cannot have
     *  changed. */
    onRestored(fn) {
      restoredListeners.add(fn);
      return () => restoredListeners.delete(fn);
    },
    close: tearDown,
  };
}

function replacedRelayPair(previous, next) {
  if (previous.id === next.id) return false;
  if (next.localRelay && next.localRelay === previous.localRelay) return false;
  if (next.remoteRelay && next.remoteRelay === previous.remoteRelay) return false;
  return true;
}

const reportLocalOffer = (peer, local, remember) => remember?.(peer.localDescription?.sdp || local.sdp);

async function offer(peer, signal, login, options, ensureActive, clientId, rememberLocalOffer, diagnostic, selection, signalOptions) {
  const local = await peer.createOffer(options);
  ensureActive();
  rememberLocalOffer?.(local.sdp);
  const advertised = selection.advertise(local.sdp);
  await peer.setLocalDescription(local);
  ensureActive();
  reportLocalOffer(peer, local, rememberLocalOffer);
  const hint = clientId?.();
  const session = login.id ? { rtc_session_id: login.id } : {};
  const answer = await signal("rtc.offer", {
    sdp: local.sdp, ice_servers: login.iceServers, ...session, ...advertised, ...(hint ? { client_id: hint } : {}),
  }, signalOptions);
  ensureActive();
  diagnostic("received");
  await selection.accept(local.sdp, advertised, answer, ensureActive);
  ensureActive();
  try {
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    diagnostic("applied");
  } catch (error) {
    diagnostic("error", error);
    throw error;
  }
  ensureActive();
  reportLocalOffer(peer, local, rememberLocalOffer);
}

/** ICE can stay connected on the old nominated pair during a restart. New
 *  candidates must finish gathering and signaling before its lease is closed. */
function gatheringComplete(peer, registerCancel, ensureActive) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      peer.removeEventListener("icegatheringstatechange", changed);
      peer.removeEventListener("icecandidate", candidate);
      answer();
    };
    const changed = () => {
      try { ensureActive(); } catch (error) { settle(() => reject(error)); return; }
      if (peer.iceGatheringState === "complete") settle(resolve);
    };
    const candidate = (event) => { if (!event.candidate) settle(resolve); };
    registerCancel(() => settle(() => reject(blockedBy("failed", "the peer connection closed"))));
    peer.addEventListener("icegatheringstatechange", changed);
    peer.addEventListener("icecandidate", candidate);
    changed();
  });
}

function usable(peer, channels, timeoutMs, diagnostic, registerCancel, ensureActive, failFast = false) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      peer.removeEventListener("connectionstatechange", changed);
      for (const channel of channels) { channel.removeEventListener("open", changed); channel.removeEventListener("close", changed); }
      answer();
    };
    const changed = () => {
      try { ensureActive(); } catch (error) { settle(() => reject(error)); return; }
      diagnostic("state", { state: safeState(peer.connectionState) });
      if (peer.connectionState === "closed" || (failFast && peer.connectionState === "failed")) settle(() => reject(blockedBy("failed", `the peer connection ${peer.connectionState} before it became usable`)));
      else if (peer.connectionState === "connected" && channels.every(({ readyState }) => readyState === "open")) settle(resolve);
    };
    const deadline = setTimeout(() => settle(() => reject(blockedBy("timeout", "the peer connection did not become usable"))), timeoutMs);
    registerCancel(() => settle(() => reject(blockedBy("failed", "the peer connection closed"))));
    peer.addEventListener("connectionstatechange", changed);
    for (const channel of channels) { channel.addEventListener("open", changed); channel.addEventListener("close", changed); }
    changed();
  });
}

function watchForFailure(peer, diagnostic, onFailed) {
  let restarting = false;
  const changed = async () => {
    diagnostic("state", { state: safeState(peer.connectionState) });
    if (!["failed", "disconnected"].includes(peer.connectionState) || restarting) return;
    restarting = true;
    await onFailed();
    restarting = false;
  };
  peer.addEventListener("connectionstatechange", changed);
  return () => peer.removeEventListener("connectionstatechange", changed);
}

async function withinDeadline(timeoutMs, work, registerCancel = () => {}) {
  const started = Date.now();
  let timer;
  const remaining = () => Math.max(1, timeoutMs - (Date.now() - started));
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(blockedBy("timeout", "the peer connection did not open before its negotiation timed out")), timeoutMs); });
  const cancelled = new Promise((_, reject) => registerCancel(() => reject(blockedBy("failed", "the peer connection closed"))));
  try { return await Promise.race([work(remaining), timeout, cancelled]); }
  finally { clearTimeout(timer); }
}

/** One selection belongs to one native allocation. Restarts retain the first
 * authenticated transcript and can never switch codecs or certificates. */
function createPeerSelection(binding) {
  let selected = null;
  let remoteUfrags = new Set();
  let generation = allocatePeerNegotiation(binding, 0);
  let nonce;
  let ready = false;
  return {
    begin() { generation = allocatePeerNegotiation(binding, generation); ready = false; },
    advertise(sdp) {
      if (!binding) return {};
      const advertised = createPeerOffer({ sdp, negotiation: generation, ...(nonce ? { peerNonce: nonce } : {}) });
      nonce = advertised.peer_nonce;
      return Object.freeze({ ...advertised, ...(selected?.transcript ? { peer_token: selected.transcript.peer_token } : {}) });
    },
    async accept(offerSdp, advertised, answer, ensureActive) {
      const next = binding ? await acceptPeerAnswer({ offerSdp, offer: advertised, answer, previous: selected }) : null;
      ensureActive();
      selected = next;
      remoteUfrags = iceUfrags(answer.sdp || "");
      ready = true;
    },
    current: () => selected,
    ready: () => ready,
    isClear: () => selected?.protocol === DTLS_JSON_PROTOCOL,
    controls: () => selected?.transcript ? { peer_token: selected.transcript.peer_token, negotiation: generation } : {},
    mayAcceptIce: (push) => selected?.transcript
      ? push.peer_token === selected.transcript.peer_token && push.negotiation === generation
      : push.negotiation === undefined || push.negotiation === generation,
    acceptsIce: (push) => (!selected?.transcript || (push.peer_token === selected.transcript.peer_token && push.negotiation === generation))
      && (!remoteUfrags.size || candidateMatchesRound(push.candidate, remoteUfrags)),
  };
}

function allocatePeerNegotiation(binding, previous) {
  return binding?.allocateNegotiation ? binding.allocateNegotiation() : previous + 1;
}

function boundedIce(binding, deliver, accept) {
  return binding ? createPeerIceQueue({ deliver, accept }) : null;
}

function iceUfrags(sdp) {
  return new Set([...sdp.matchAll(/^a=ice-ufrag:(\S+)/gm)].map((match) => match[1]));
}

function wireCandidate(gathered, ufrags, sessionHandle) {
  const candidate = gathered?.toJSON ? gathered.toJSON() : gathered;
  if (!sessionHandle || !candidate || candidate.usernameFragment || ufrags.size !== 1) return candidate;
  return { ...candidate, usernameFragment: [...ufrags][0] };
}

function candidateMatchesRound(candidate, ufrags) {
  if (!candidate) return true;
  const fragment = candidate.usernameFragment || candidate.candidate?.match(/(?:^|\s)ufrag\s+(\S+)/)?.[1];
  return !fragment || ufrags.has(fragment);
}

function candidateForHold(value) {
  return value?.type === "rtc.ice" ? value.candidate : value;
}

function stopCandidateRound(round) {
  round.active = false;
  clearTimeout(round.deadlineTimer);
  round.controller.abort(new Error("the ICE candidate round ended"));
  round.pending.clear();
}

function iceWork(operation, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      Promise.resolve(operation()).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    } catch (error) { signal.removeEventListener("abort", abort); reject(error); }
  });
}

function unpackIceLease(held, currentRound) {
  const lease = held?.[HELD_ICE_PUSH];
  return { lease, round: lease?.round || currentRound, value: lease ? lease.value : held };
}
