// Asks for a reading while a view showing it is open: at once, again as soon
// as a device that could not be asked can be, and then every `everyMs`.

const TICK_MS = 2000;
const AFTER_REFUSAL_MS = 15_000;

/** `ask()` resolves to `{ answered, error }`. `soon()` says that the reading
 *  is changing and should be read again on the next tick. */
export function keepFresh(ask, { everyMs = 60_000, soon = () => false } = {}) {
  let disposed = false;
  let asking = false;
  let askAgain = false;
  let nextAt = 0;
  const run = async () => {
    asking = true;
    const { answered, error } = await ask();
    asking = false;
    if (error) nextAt = Date.now() + AFTER_REFUSAL_MS;
    else if (answered) nextAt = Date.now() + everyMs;
    if (!askAgain) return;
    askAgain = false;
    nextAt = 0;
    tick();
  };
  function tick() {
    if (disposed || asking || document.visibilityState === "hidden") return;
    if (Date.now() >= nextAt || soon()) void run();
  }
  tick();
  const timer = setInterval(tick, TICK_MS);
  document.addEventListener("visibilitychange", tick);
  return {
    /** Ask now, or once the request that is out has ended: what is wanted may
     *  have changed since it left. */
    now() {
      askAgain = asking;
      nextAt = 0;
      tick();
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    },
  };
}
