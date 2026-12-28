import { startVoiceAudio } from "./audio.js";

function requireCurrent(signal, authority) {
  signal.throwIfAborted();
  if (!authority?.current()) throw new Error("scope_ended");
}

/** The browser controls mic and playback before payloads reach the carrier. */
export function connectVoiceSession({
  authority, signal, canSend, canPlay, onFailure, onMicLevel, onPlaybackLevel, onHeard, onOpening,
  takeover, schema, startingMap, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, stopWhenHidden, startAudio = startVoiceAudio,
}) {
  requireCurrent(signal, authority);
  let stream;
  let closed = false;
  const current = () => !closed && !signal.aborted && authority.current();
  const audio = startAudio({
    signal, onMicLevel, onPlaybackLevel, onHeard, onOpening, onFailure, stopWhenHidden,
    onBargeIn: () => { if (current() && canPlay()) stream?.interrupt(); },
    onCapture: (pcm, generationCurrent, recorded) => {
      const allowed = () => current() && canSend() && generationCurrent();
      return !allowed() || stream?.sendAudio(pcm, allowed, recorded) === true;
    },
    onConsumed: (id, played, samples) => stream?.consumed(id, played, samples) ?? false,
  });

  async function open() {
    const prepared = Promise.all([schema(), startingMap()]);
    await audio.ready;
    const [tools, map] = await prepared;
    requireCurrent(signal, authority);
    const opened = await authority.open({
      signal, takeover, tools, startingMap: map, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, isCurrent: current,
      onAudio: (pcm, id, span) => current() && canPlay()
        ? audio.play(pcm, id, span) : (stream?.consumed(id, false, 0) ?? false),
      onCut: (turn) => { audio.cut(); return audio.heardPrefix(turn); },
      onEnd: onFailure,
    });
    if (!current()) { opened.close(); return; }
    stream = opened;
  }

  function capture(enabled) {
    if (enabled) {
      if (stream?.setInputGate(true, audio.openingDelay())) audio.setCapture(true);
    } else {
      audio.setCapture(false);
      stream?.setInputGate(false);
    }
  }

  return {
    ready: open(), capture,
    chime: (enabled) => audio.chime(enabled),
    hold: (held) => stream?.setHold(held),
    announce: (text) => current() && canPlay() && stream?.announce(text) === true,
    answer: (id) => current() && stream?.answer(id) === true,
    endTurn: (callId) => stream?.endTurn(callId),
    setTalking: (talking) => stream?.setTalking(talking),
    close: () => {
      closed = true;
      audio.stop();
      stream?.close();
    },
  };
}
