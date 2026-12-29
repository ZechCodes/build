import { startVoiceAudio } from "./audio.js";

function requireCurrent(signal, current) {
  signal.throwIfAborted();
  if (!current()) throw new Error("scope_ended");
}

/** The browser controls mic and playback before payloads reach the carrier. */
export function connectVoiceSession({
  authority, signal, canSend, canPlay, onFailure, onMicLevel, onPlaybackLevel, onHeard, onOpening,
  takeover, schema, startingMap, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, stopWhenHidden, startAudio = startVoiceAudio,
}) {
  requireCurrent(signal, () => authority?.current());
  let stream;
  let closed = false;
  const current = () => !closed && !signal.aborted && authority.current();
  let audio;
  let audioStopped = false;
  function stopAudio() {
    if (!audio || audioStopped) return;
    audioStopped = true;
    audio.stop();
  }
  const openAudio = () => startAudio({
    signal, onMicLevel, onPlaybackLevel, onHeard, onOpening, onFailure, stopWhenHidden, targetedCuts: authority.speechOnly,
    onBargeIn: (turn) => {
      if (!current() || !canPlay()) return;
      if (authority.speechOnly) stream?.interrupt(turn);
      else stream?.interrupt();
    },
    onCapture: (pcm, generationCurrent, recorded) => {
      const allowed = () => current() && canSend() && generationCurrent();
      if (!allowed()) return null;
      return stream ? stream.sendAudio(pcm, allowed, recorded) : false;
    },
    // Closed for the bridge, so that it doesn't count that time as lost sound.
    onHeld: (held) => (held ? stream?.setInputGate(false) : openInput()),
    onConsumed: (id, played, samples) => stream?.consumed(id, played, samples) ?? false,
  });

  async function open() {
    if (authority.prepare) {
      await authority.prepare();
      requireCurrent(signal, current);
    }
    audio = openAudio();
    const optional = authority.speechOnly ? [undefined, undefined] : [schema(), startingMap()];
    const [tools, map] = await Promise.all([...optional, audio.ready]);
    requireCurrent(signal, current);
    const opened = await authority.open({
      signal, takeover, tools, startingMap: map, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, isCurrent: current,
      onAudio: (pcm, id, span) => current() && canPlay()
        ? audio.play(pcm, id, span) : (stream?.consumed(id, false, 0) ?? false),
      onCut: (turn, all) => {
        audio.cut(authority.speechOnly && !all ? turn : undefined);
        return audio.heardPrefix(turn);
      },
      onEnd: onFailure,
    }, stopAudio);
    if (!current()) { opened.close(); stopAudio(); return; }
    stream = opened;
  }

  const openInput = () => stream?.setInputGate(true, audio.openingDelay());

  function capture(enabled) {
    if (enabled) {
      if (openInput()) audio.setCapture(true);
    } else {
      audio?.setCapture(false);
      stream?.setInputGate(false);
    }
  }

  return {
    ready: open().catch((error) => { stopAudio(); throw error; }), capture,
    chime: (enabled) => audio?.chime(enabled),
    hold: (held) => authority.speechOnly ? stream?.setHold(held, audio?.renderedTurn?.()) : stream?.setHold(held),
    announce: (text) => current() && canPlay() && stream?.announce(text) === true,
    answer: (id) => current() && stream?.answer(id) === true,
    endTurn: (callId) => stream?.endTurn(callId),
    setTalking: (talking) => stream?.setTalking(talking),
    close: () => {
      closed = true;
      stopAudio();
      stream?.close();
    },
  };
}
