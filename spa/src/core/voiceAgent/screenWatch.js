/** Opening something is answered at once. The feed can change many times a second. */
const FEED_WAIT_MS = 1_000;

const NOTHING = "null";

/** Tells the model what is open whenever that changes. Until what was opened
 * has been read there is nothing to tell, so what was open before is withdrawn
 * first and never passes for what is open now. Returns a check to make when the
 * user says something new. */
export function watchScreen({ context, signal, read, show, watchSettings }) {
  let told = NOTHING;
  let toldPlace;
  let reading = false;
  let again = false;
  let feedTimer;

  function tell(facts) {
    const next = JSON.stringify(facts);
    if (signal.aborted || next === told) return;
    told = next;
    toldPlace = context.place();
    show(facts);
  }

  async function check() {
    again = true;
    if (reading) return;
    reading = true;
    while (again && !signal.aborted) {
      again = false;
      const place = context.place();
      const facts = await read().catch(() => null);
      if (context.place() === place) tell(facts);
      else again = true;
    }
    reading = false;
  }

  const changed = {
    moved() { if (context.place() !== toldPlace) tell(null); void check(); },
    feed() { feedTimer ??= setTimeout(() => { feedTimer = undefined; void check(); }, FEED_WAIT_MS); },
  };
  const stops = [context.watch((change) => changed[change]()), watchSettings(() => { void check(); })];
  signal.addEventListener("abort", () => {
    clearTimeout(feedTimer);
    stops.forEach((stop) => stop());
  }, { once: true });
  void check();
  return () => { void check(); };
}
