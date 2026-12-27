const STEPS = 5;

/** Runs `onExpired` when it was not restarted for `ms` in which the page could run.
 * A page that was busy may handle its timers before the messages that came
 * meanwhile, so all that time counts as one step at most. */
export function createPageTimer(ms, onExpired) {
  let timer;
  const wait = (steps) => {
    timer = setTimeout(() => (steps > 1 ? wait(steps - 1) : onExpired()), ms / STEPS);
  };
  const stop = () => clearTimeout(timer);
  return { stop, restart() { stop(); wait(STEPS); } };
}
