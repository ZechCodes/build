import { startVoiceAudio } from "./audio.js";
import { announcementText } from "./announcement.js";
import { createServiceRequests } from "./serviceRequests.js";

function requireCurrent(signal, current) {
  signal.throwIfAborted();
  if (!current()) throw new Error("scope_ended");
}

/** The browser controls mic and playback before payloads reach the carrier. */
export function connectVoiceSession({
  authority, signal, canSend, canPlay, onFailure, onMicLevel, onPlaybackLevel, onHeard, onOpening,
  takeover, voiceMode, schema, startingMap, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed,
  onRequestInvalidated, policyRevision, stopWhenHidden, startAudio = startVoiceAudio,
}) {
  requireCurrent(signal, () => authority?.current());
  let stream;
  let closed = false;
  const current = () => !closed && !signal.aborted && authority.current();
  let audio;
  let audioStopped = false;
  let requests;
  let voiced = false;
  function stopAudio() {
    if (!audio || audioStopped) return;
    audioStopped = true;
    audio.stop();
  }
  const openAudio = () => startAudio({
    signal, onMicLevel, onPlaybackLevel, onHeard: heard, onOpening, onFailure, stopWhenHidden, targetedCuts: authority.usesServiceV1,
    onBargeIn: (turn) => {
      if (!current() || !canPlay()) return;
      if (authority.usesServiceV1) stream?.interrupt(turn);
      else stream?.interrupt();
    },
    onCapture: sendCapture,
    // Closed for the bridge, so that it doesn't count that time as lost sound.
    onHeld: (held) => (held ? closeInput() : openInput()),
    onConsumed: (id, played, samples) => stream?.consumed(id, played, samples) ?? false,
  });

  function heard() {
    if (requests) voiced = true;
    else onHeard?.();
  }

  function sendCapture(pcm, generationCurrent, recorded) {
    const talking = voiced;
    voiced = false;
    const allowed = () => current() && canSend() && generationCurrent();
    if (!allowed()) return null;
    requests?.capture(recorded, talking);
    const sent = stream ? stream.sendAudio(pcm, allowed, recorded) : false;
    if (requests && sent === true && talking) onHeard?.();
    return sent;
  }

  async function open() {
    if (authority.prepare) {
      await authority.prepare();
      requireCurrent(signal, current);
    }
    if (authority.serviceOptions) requests = createServiceRequests({ invalidate: onRequestInvalidated, policyRevision });
    audio = openAudio();
    const optional = voiceOptions();
    const [tools, map] = await Promise.all([...optional, audio.ready]);
    requireCurrent(signal, current);
    const opened = await authority.open({
      signal, takeover, voiceMode, tools, startingMap: map, readStartingMap: requests ? startingMap : undefined,
      onToolCall: dispatchTool, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, isCurrent: current,
      onVoiceTurn: requests?.begin, onInputLoss: onSpeechMissed,
      onAudio: (pcm, id, span) => current() && canPlay()
        ? audio.play(pcm, id, span) : (stream?.consumed(id, false, 0) ?? false),
      onCut: (turn, all) => {
        audio.cut(authority.usesServiceV1 && !all ? turn : undefined);
        return audio.heardPrefix(turn);
      },
      onEnd: onFailure,
    }, stopAudio);
    if (!current()) { opened.close(); stopAudio(); return; }
    stream = opened;
  }

  function voiceOptions() {
    if (requests) return [schema(), undefined];
    return authority.usesServiceV1 ? [undefined, undefined] : [schema(), startingMap()];
  }

  function dispatchTool(call) {
    if (!requests) return onToolCall?.(call);
    return onToolCall?.({ ...call, requestEvidence: () => requests.inspect(call.responseId) });
  }

  function openInput() {
    const opened = stream?.setInputGate(true, audio.openingDelay());
    if (opened) requests?.gate(true);
    return opened;
  }

  function closeInput() {
    requests?.gate(false);
    return stream?.setInputGate(false);
  }

  function capture(enabled) {
    if (enabled) {
      if (openInput()) audio.setCapture(true);
    } else {
      audio?.setCapture(false);
      closeInput();
    }
  }

  return {
    ready: open().catch((error) => { stopAudio(); throw error; }), capture,
    chime: (enabled) => audio?.chime(enabled),
    hold: (held) => {
      requests?.hold(held);
      return authority.usesServiceV1 ? stream?.setHold(held, audio?.renderedTurn?.()) : stream?.setHold(held);
    },
    announce: (text) => current() && canPlay() && stream?.announce(requests ? announcementText(text) : text) === true,
    answer: (id) => current() && stream?.answer(id) === true,
    endTurn: (callId) => stream?.endTurn(callId),
    setTalking: (talking) => stream?.setTalking(talking),
    close: (reason) => {
      if (closed) return;
      try {
        if (reason) stream?.close(reason);
      } finally {
        closed = true;
        stopAudio();
        if (!reason) stream?.close();
      }
    },
  };
}
