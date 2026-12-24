// Speaks one short summary of new work while voice is running, at a moment when
// nobody is talking, and shows the same words on the page.
import { notifyUpdate } from "../notify.js";
import { createUpdateLedger, updateSummary } from "./updateModel.js";
import { followWorkUpdates } from "./updateSources.js";

const CHECK_MS = 250;
const GATHER_MS = 3000;
const QUIET_MS = 1500;
const BETWEEN_MS = 15_000;
// The level at which the microphone counts as someone talking (audio.js).
const TALKING_LEVEL = 0.045;
// Plain facts after a fixed instruction. Anything phrased as if to the user is
// answered by the model instead of read out.
const READ_ALOUD = "Read this sentence aloud exactly as written: ";

/** `voice` is the voice controller and `choices` reads which kinds are on. */
export function mountSpokenUpdates({ voice, choices, follow = followWorkUpdates }) {
  let watch = null;
  let dismissShown = () => {};

  const isQuiet = () => {
    const { playback, inputLevel } = voice.state();
    return voice.canAnnounce() && playback !== "playing" && inputLevel <= TALKING_LEVEL;
  };

  function speak(updates) {
    const { text, detail } = updateSummary(updates);
    voice.announce(READ_ALOUD + text);
    dismissShown();
    dismissShown = notifyUpdate(text, detail);
  }

  function startWatch() {
    const ledger = createUpdateLedger(Date.now());
    const stopSources = follow(ledger);
    let noisyAt = Date.now();
    let waitingSince = null;
    let spokenAt = -Infinity;

    function listen() { if (!isQuiet()) noisyAt = Date.now(); }

    function check() {
      listen();
      if (!ledger.waiting()) { waitingSince = null; return; }
      const now = Date.now();
      waitingSince ??= now;
      if (now - waitingSince < GATHER_MS || now - noisyAt < QUIET_MS || now - spokenAt < BETWEEN_MS) return;
      waitingSince = null;
      const updates = ledger.take(choices());
      if (!updates.length) return;
      spokenAt = now;
      speak(updates);
    }

    const timer = setInterval(check, CHECK_MS);
    return { listen, stop() { clearInterval(timer); stopSources(); } };
  }

  function onVoiceState({ connection }) {
    if (connection !== "live") { watch?.stop(); watch = null; return; }
    watch ??= startWatch();
    watch.listen();
  }

  const unsubscribe = voice.subscribe(onVoiceState);
  onVoiceState(voice.state());
  return () => { unsubscribe(); watch?.stop(); watch = null; dismissShown(); };
}
