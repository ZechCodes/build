import { createIgnoredSpeech } from "./ignoredSpeech.js";
import { createRequestLimits } from "./requestLimits.js";
import { createSpeechClock } from "./speechClock.js";
import { createToolDispatch } from "./toolDispatch.js";

const OFF = Object.freeze({
  connection: "off", mic: "released", opening: false, playback: "idle", hold: false, pressed: false,
  inputLevel: 0, outputLevel: 0, canTakeOver: false, error: null, ignored: false,
});
const DEFAULT_INTENT = Object.freeze({
  enabled: false, canStart: false, mode: "open", muted: false, shortcut: null, destination: null,
});
const PRESS_TIMEOUT = 60_000;
const micErrors = { mic_denied: "denied", mic_lost: "lost", mic_silent: "lost" };
/** The user made a sound voice listens to. An answer from them can only be to
 * something voice was given before then. */
const heardUser = (opening) => Object.assign(opening, { unheard: false, heardAt: performance.now() });
const safeLevel = (value) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

export function createVoiceController({ connect } = {}) {
  let snapshot = Object.freeze({ ...OFF, ...DEFAULT_INTENT });
  let providerDeviceId = null;
  let attempt;
  let takeover;
  let press;
  let pressTimer;
  let requireUnmute = false;
  let toolRegistration = {};
  const listeners = new Set();
  const publish = (patch, apply = () => {}) => {
    const changed = Object.entries(patch).some(([key, value]) => snapshot[key] !== value);
    if (changed) snapshot = Object.freeze({ ...snapshot, ...patch });
    const next = snapshot;
    apply();
    if (changed && snapshot === next) {
      for (const listener of listeners) listener(snapshot);
    }
  };

  const canSend = ({ connection, muted, mode } = snapshot) => connection === "live" && !muted
    && (mode === "ptt" ? Boolean(press) : !requireUnmute);

  function updateInput(patch = {}) {
    const next = { ...snapshot, ...patch };
    const live = next.connection === "live";
    const enabled = canSend(next);
    publish({ ...patch, ...(live ? { mic: enabled ? "ready" : "muted" } : {}),
      ...(!enabled ? { inputLevel: 0 } : {}), pressed: Boolean(press) }, () => attempt?.session?.capture(enabled));
  }

  function clearPress() {
    if (press) attempt?.session?.setTalking(false);
    press = null;
    clearTimeout(pressTimer);
  }

  function release(owner) {
    if (!press || (owner !== undefined && owner !== press)) return;
    clearPress();
    updateInput();
    attempt?.ignored.talkEnded();
  }

  // Letting go in Hold to talk closes the microphone after every sentence, so that has no sound.
  const openMic = () => snapshot.connection === "live" && snapshot.mode === "open" && snapshot.mic === "ready";

  /** In Push to talk there is no open microphone, but muting still stops the next press. */
  const mutesSomething = () => openMic() || snapshot.connection === "live" && snapshot.mode === "ptt" && !snapshot.muted;

  function endAttempt({ session, ignored, tools, lifetime }, wentOff, reason) {
    if (!reason) session?.capture(false);
    if (wentOff) session?.chime(false);
    ignored.forget();
    tools.cancelAll("cancelled");
    if (reason) {
      try { session?.close(reason); } finally { lifetime.abort(); }
      return;
    }
    lifetime.abort();
    session?.close();
  }

  function retireAttempt(failed, reason) {
    const ended = attempt;
    const wentOff = failed && openMic();
    attempt = null;
    clearPress();
    if (ended) endAttempt(ended, wentOff, reason);
  }

  function finish(error = null, configuration = {}, reason) {
    retireAttempt(Boolean(error), reason);
    const details = failureDetails(error);
    takeover = details.takeover ?? null;
    if (error) requireUnmute = true;
    publish(error ? { ...OFF, ...configuration, connection: "failed", error: details.code,
      mic: micErrors[details.code] ?? "released", canTakeOver: Boolean(takeover) } : { ...OFF, ...configuration });
  }

  function setMuted(muted) {
    if (typeof muted !== "boolean") return;
    if (!muted) requireUnmute = false;
    clearPress();
    attempt?.ignored.forget();
    const sounds = muted ? mutesSomething() : !openMic();
    updateInput({ muted });
    if (sounds && (muted || openMic())) attempt?.session?.chime(!muted);
  }

  function setMode(mode) {
    if (!["open", "ptt"].includes(mode) || mode === snapshot.mode) return;
    const active = attempt;
    clearPress();
    active?.ignored.forget();
    active?.session?.capture(false);
    if (active === attempt) updateInput({ mode });
  }

  function setShortcut(shortcut) {
    if (shortcut === snapshot.shortcut) return;
    release();
    publish({ shortcut });
  }

  function beginPress(owner) {
    if (!owner || press || snapshot.connection !== "live" || snapshot.mode !== "ptt" || snapshot.muted) return false;
    press = owner;
    pressTimer = setTimeout(() => release(owner), PRESS_TIMEOUT);
    heardUser(attempt);
    attempt.speech.pressed();
    attempt.ignored.talk();
    attempt.limits.begin();
    attempt.session.setTalking(true);
    updateInput();
    if (press !== owner) return false;
    attempt.session.chime(true);
    return true;
  }

  function setHold(hold) {
    if (snapshot.connection !== "live" || typeof hold !== "boolean" || hold === snapshot.hold) return;
    const active = attempt;
    active.ignored.forget();
    publish(hold ? { hold, playback: "idle", outputLevel: 0 } : { hold }, () => {
      if (hold) active.tools.cancelAll("held");
      active.session.hold(hold);
    });
  }

  const canAnnounce = () => snapshot.connection === "live" && !snapshot.hold && !press && !attempt.tools.busy()
    && !attempt.ignored.unsettled();

  /** Ask the model to say one line. False means nothing was sent. */
  function announce(text) {
    if (!canAnnounce() || attempt.session.announce(text) !== true) return false;
    attempt.unheard = true;
    return true;
  }

  /** The user wants the speech voice just passed over to be answered. */
  function answerIgnored() {
    if (!snapshot.ignored) return;
    heardUser(attempt);
    if (attempt.ignored.accept()) attempt.limits.begin();
  }

  function configure({ enabled = snapshot.enabled, providerDeviceId: device = providerDeviceId,
    canStart = enabled && Boolean(device), destination = snapshot.destination } = {}) {
    const changedDevice = device !== providerDeviceId;
    providerDeviceId = device;
    const patch = { enabled, canStart, destination };
    if (!enabled) requireUnmute = false;
    if (!enabled || changedDevice) finish(null, patch);
    else publish(patch);
  }

  function makeAttempt() {
    const lifetime = new AbortController();
    const current = () => attempt?.lifetime === lifetime;
    const isLive = () => current() && snapshot.connection === "live";
    const registration = toolRegistration;
    const opening = { lifetime, current, registration, speech: createSpeechClock(), heardAt: -Infinity };
    opening.ignored = createIgnoredSpeech({
      answer: (id) => current() && opening.session?.answer(id) === true,
      onOffer: (ignored) => { if (current()) publish({ ignored }); },
    });
    opening.tools = createToolDispatch({ ...registration, signal: lifetime.signal, onApproved: () => { opening.unheard = false; },
      isLive, isHeld: () => snapshot.hold, isRegistered: () => registration === toolRegistration });
    // Ending the turn leaves the session, the microphone and Mute as they are.
    opening.limits = createRequestLimits({ onStop: (call, stopped) => {
      if (!isLive()) return;
      opening.speech.stopped();
      opening.session.endTurn(call.id);
      if (!call.unprompted) registration.onStopped?.(stopped);
    } });
    return opening;
  }

  const mayStart = (replace) => !attempt && snapshot.enabled && snapshot.canStart && (!replace || takeover);

  function start({ takeover: replace = false, destination = null } = {}) {
    if (!mayStart(replace)) return;
    if (destination !== snapshot.destination) { finish("destination_changed"); return; }
    const existing = replace ? takeover : null;
    takeover = null;
    const opening = makeAttempt();
    attempt = opening;
    publish({ ...OFF, connection: "opening", mic: "requesting" });
    if (opening.current()) return openSession(opening, existing);
  }

  async function openSession(opening, existing) {
    try {
      const session = connect({ ...callbacks(opening), providerDeviceId, takeover: existing, voiceMode: snapshot.mode,
        signal: opening.lifetime.signal, destination: snapshot.destination });
      if (!opening.current()) { session.close(); return; }
      opening.session = session;
      await session.ready;
      if (!opening.current()) return;
      updateInput({ connection: "live" });
    } catch (error) {
      if (opening.current()) finish(error ?? "voice_failed");
    }
  }

  function callbacks(opening) {
    const { current, tools, speech, limits, ignored, registration } = opening;
    return {
      canSend: () => current() && canSend(),
      canPlay: () => current() && snapshot.connection === "live" && !snapshot.hold,
      onMicLevel: (level) => { if (current() && canSend()) publish({ inputLevel: safeLevel(level) }); },
      onOpening: (opening) => { if (current()) publish({ opening }); },
      onPlaybackLevel: (level) => {
        if (!current() || snapshot.hold) return;
        const outputLevel = safeLevel(level);
        if (outputLevel) { speech.replied(); ignored.withdrawOffer(); }
        publish({ outputLevel, playback: outputLevel ? "playing" : "idle" });
      },
      onFailure: (error) => { if (current()) finish(error ?? "voice_failed"); },
      schema: tools.schema, startingMap: tools.startingMap, onToolRetired: tools.retire,
      onRequestInvalidated: (reason) => tools.cancelAll(reason),
      onResultsTooLong: () => { if (current() && !opening.unheard) registration.onResultsTooLong?.(); },
      // Until the user is heard or approves a question after an update, nobody may have asked for the call.
      onHeard: () => {
        if (!current() || !canSend()) return;
        heardUser(opening);
        if (speech.heard()) limits.begin();
      },
      onIgnored: (speech) => {
        if (!current() || snapshot.hold) return;
        const offer = canSend() && snapshot.playback !== "playing" && !tools.busy();
        ignored.ignored(speech, { mode: snapshot.mode, offer });
      },
      onSpeechResumed: () => ignored.withdrawOffer(),
      onSpeechMissed: () => { if (current()) registration.onSpeechMissed?.(); },
      onToolCall: (call) => {
        const evidence = call.requestEvidence?.();
        const heard = { spokenSince: evidence?.spokenSince ?? speech.began(), heardAt: evidence?.heardAt ?? opening.heardAt,
          ...(opening.unheard && { unheard: true }) };
        speech.replied();
        ignored.withdrawOffer();
        const dispatch = (request) => tools.dispatch({ ...call, ...heard, ...requestMarks(evidence), request });
        return limits.run(call, dispatch, evidence?.requestKey);
      },
    };
  }

  /** `onStopped` hears that a request reached a limit, and what it had done.
   * `onResultsTooLong` hears that the model dropped one for the length of its answers.
   * `onSpeechMissed` hears that the model may have missed something the user said. */
  function setToolCallHandler(handler, { tools, startingMap, onStopped, onResultsTooLong, onSpeechMissed } = {}) {
    const registration = { handler, tools, startingMap, onStopped, onResultsTooLong, onSpeechMissed };
    attempt?.tools.cancelAll("cancelled");
    toolRegistration = registration;
    return () => {
      if (toolRegistration === registration) setToolCallHandler(null);
    };
  }

  function reset() {
    providerDeviceId = null;
    toolRegistration = {};
    requireUnmute = false;
    finish(null, DEFAULT_INTENT);
  }

  return {
    configure, start, reset,
    stop: ({ deliberate } = {}) => finish(null, {}, deliberate === true ? "stop" : undefined),
    revokeLogging: () => finish(null, {}, "revoke"),
    interrupt: (code) => { if (attempt) finish(code); },
    state: () => snapshot, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    setMuted, setMode, setHold, setShortcut, press: beginPress, release, canAnnounce, announce, answerIgnored,
    setToolCallHandler,
  };
}

function requestMarks(evidence) {
  if (!evidence) return {};
  const request = { requestPolicyRevision: evidence.revision };
  if (evidence.error === "user_must_ask") return { ...request, unprompted: true };
  return { ...request, requestCurrent: evidence.current };
}

function failureDetails(error) {
  if (typeof error === "string") return { code: error };
  if (!error) return { code: null };
  const code = error.code || error.message || "voice_failed";
  return { code, takeover: code === "takeover_available" ? error.takeover : null };
}

// The application installs its browser adapter once. Settings and views share this instance.
let connectSession;
export const voiceController = createVoiceController({ connect: (options) => connectSession(options) });
export function installVoiceSession(connect) {
  connectSession = connect;
  return () => {
    if (connectSession !== connect) return;
    voiceController.stop();
    connectSession = null;
  };
}
