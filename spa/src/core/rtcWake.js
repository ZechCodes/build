// The existing session stays authoritative until a replacement has actually
// answered. A failed guess must never block the device or change its backoff.
import { selectAdapter } from "./bridgeApi/index.js";
import { createBridgeEpoch } from "./bridgeEpoch.js";
import { requestSessionHello } from "./changeEvents.js";
import { createDeviceConnectionAttempts } from "./deviceConnectionAttempts.js";
import { canAnswer, contextFor, liveContexts, onDeviceStateChanged } from "./deviceContexts.js";
import { hasActiveUploads } from "./fileUploads.js";
import { focusInFrame, pageVisible } from "./visibility.js";

const SILENT_MS = 60_000;
const RACE_LIMIT_MS = 12_000;

function quiet(context) {
  const { deviceId, session, peerLink } = context;
  return canAnswer(context) && peerLink && !peerLink.restoring() && !peerLink.recovery.snapshot().recovering
    && !session.voiceActive?.() && !hasActiveUploads(deviceId)
    && Date.now() - session.lastPeerAt?.() >= SILENT_MS;
}

// No device adoption, subscriptions, cache writes or mutation replay during
// this hello. Only the winner publishes its answer through greetLiveBridge.
export async function checkCandidate(session, link) {
  if (link) await session.peer(link.app);
  const greeting = await requestSessionHello(session.call, true);
  if (!greeting || selectAdapter(greeting).unsupported) throw new Error("Incompatible connection candidate");
  createBridgeEpoch().acceptGreeting(greeting);
  return greeting;
}

function race(context, captureEligibility, dial, pending) {
  const { deviceId, session: old } = context;
  const eligible = captureEligibility(deviceId);
  if (pending.has(deviceId) || !eligible() || !quiet(context)) return;
  const owner = createDeviceConnectionAttempts().forDevice(deviceId);
  const controller = new AbortController();
  const current = () => contextFor(deviceId) === context && context.session === old && eligible() && quiet(context);
  const finish = () => {
    if (pending.get(deviceId) !== cancel) return false;
    pending.delete(deviceId);
    clearTimeout(timer);
    unwatch();
    return true;
  };
  const cancel = () => {
    if (!finish()) return;
    controller.abort();
    owner.cancel();
  };
  const timer = setTimeout(cancel, RACE_LIMIT_MS);
  const unwatch = onDeviceStateChanged(() => { if (!current()) cancel(); });
  pending.set(deviceId, cancel);
  // Recheck right at adoption, with no await between this guard and the swap.
  const commit = (link) => {
    if (!current() || link.app.isClosed?.() || link.recovery.snapshot().recovering || !finish()) {
      throw new Error("Wake candidate superseded");
    }
  };

  // Unlike the timeout probe, confirmCarried never cuts a busy path down.
  void old.confirmCarried(1500).then((alive) => { if (alive) cancel(); }, cancel);
  void owner.connect((attempt) => dial(deviceId, attempt, { prepare: checkCandidate, commit, signal: controller.signal }))
    .catch(cancel);
}

export function watchRtcWake(captureEligibility, dial) {
  const pending = new Map();
  let left = null;
  const cancelAll = () => { for (const cancel of pending.values()) cancel(); };
  const away = () => { left ??= Date.now(); cancelAll(); };
  const back = () => {
    if (!pageVisible() || left === null) return;
    const gap = Date.now() - left;
    left = null;
    if (gap >= SILENT_MS) for (const context of liveContexts()) race(context, captureEligibility, dial, pending);
  };
  const visible = () => pageVisible() ? back() : away();
  const events = [
    [document, "visibilitychange", visible], [document, "freeze", away], [document, "resume", back],
    [globalThis, "blur", () => { if (!focusInFrame()) away(); }], [globalThis, "focus", back],
  ];
  for (const [target, event, listener] of events) target.addEventListener?.(event, listener);
  return () => {
    for (const [target, event, listener] of events) target.removeEventListener?.(event, listener);
    cancelAll();
  };
}
