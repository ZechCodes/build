// A change that voice stops waiting for after Build has sent it. It may still
// go through, so it is not a failure: nobody knows yet (#2000).

/** What the model hears of it. Every call of a reply has room for this. */
export const LATE_CHANGE = Object.freeze({
  status: "unknown",
  hint: "Build stopped waiting for the result. It may have gone through. Say so, and check before trying again.",
});

/** How long a model that withdrew a change waits to hear whether it was made. */
const OUTCOME_MS = 1_500;

const isMade = (result) => Boolean(result?.status) && !result.error && result.status !== "unknown";

/** What to say of a change that was sent before its call was cut short. The
 * model that withdrew it wants to know whether it was made, so its own result
 * is worth a short wait. `result` never rejects. */
export async function howItEnded(reason, result) {
  if (reason !== "interrupted") return LATE_CHANGE;
  const { promise: tooLate, resolve: giveUp } = Promise.withResolvers();
  const timer = setTimeout(giveUp, OUTCOME_MS);
  const outcome = await Promise.race([result, tooLate]);
  clearTimeout(timer);
  return isMade(outcome) ? outcome : LATE_CHANGE;
}

/** `commit` for the step that sends a change. A step that throws sent nothing. */
export const sending = (lifetime, commit) => (effect) => commit(() => {
  const result = effect();
  lifetime.sent();
  return result;
});

/** Holding or talking over voice is the user's own doing, so the page waits for
 * the result. Otherwise nobody would know that anything is still open. */
const SAID_AT_ONCE = new Set(["expired", "cancelled"]);

/** Has the page say that a change may have been made as soon as its call is cut
 * short. The function returned ends that, and gives what takes the words back
 * if they were said. */
export function watchLateChange({ signal, wasSent }, say) {
  let takeBack = null;
  const cutShort = () => {
    if (wasSent() && SAID_AT_ONCE.has(signal.reason)) takeBack = say();
  };
  signal.addEventListener("abort", cutShort, { once: true });
  return () => {
    signal.removeEventListener("abort", cutShort);
    return takeBack;
  };
}
