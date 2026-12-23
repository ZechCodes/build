/** One user gesture owns the microphone and one exact HTTP Opening. */
export function createVoiceProofSession({ allowed, captureAuthority, startAudio, state }) {
  let active;

  const stop = (code = "idle") => {
    const attempt = active;
    if (!attempt) return;
    active = null;
    attempt.controller.abort();
    attempt.audio?.stop();
    attempt.stream?.close();
    state(code);
  };

  const current = (attempt) => {
    if (attempt !== active) return false;
    if (allowed() && attempt.authority.current()) return true;
    stop("scope_ended");
    return false;
  };

  function start(deviceId) {
    if (active || !allowed()) return;
    const authority = captureAuthority(deviceId);
    if (!authority?.current()) { state("voice_unavailable"); return; }
    const controller = new AbortController();
    const attempt = { controller, authority };
    active = attempt;
    const finish = (code) => { if (active === attempt) stop(code); };
    const { signal } = controller;
    state("requesting_mic");
    try {
      attempt.audio = startAudio({
        signal, onFailure: finish,
        onCapture: (pcm) => current(attempt) && attempt.stream?.sendAudio(pcm) === true,
        onConsumed: (id, played) => current(attempt) && attempt.stream?.consumed(id, played) === true,
      });
      return connect(attempt).catch((error) => finish(error?.code || error?.message || "voice_failed"));
    } catch (error) {
      finish(error?.code || error?.message || "audio_unavailable");
    }
  }

  async function connect(attempt) {
    const { audio, controller: { signal }, authority } = attempt;
    await audio.ready;
    if (!current(attempt)) return;
    state("connecting_voice");
    const stream = await authority.open({
      signal,
      isCurrent: () => current(attempt),
      onAudio: (pcm, id) => current(attempt) && audio.play(pcm, id),
      onCut: () => { if (current(attempt)) audio.cut(); },
      onEnd: (code) => { if (active === attempt) stop(code || "voice_ended"); },
    });
    if (!current(attempt)) { stream.close(); return; }
    attempt.stream = stream;
    audio.startCapture();
    state("listening");
  }

  return { start, stop, running: () => Boolean(active), recheck: () => { if (active) current(active); } };
}
