// The bridge runs one large call at a time per session: a call whose body may
// pass 1 MiB (an attachment, a file write, an upload chunk). A second one that
// arrives meanwhile waits a few seconds there, spending its timeout, and is
// then refused with a retryable `overloaded`. So a session sends its large
// calls one at a time, in the order they were asked for. A call waiting its
// turn here has sent nothing, and its timeout has not started.
//
// Another session's large call can still get one refused. The bridge refuses
// before it reads the body, so nothing ran, and the call is sent again after a
// growing pause while it keeps its turn. No resend starts later than
// RETRY_BUDGET_MS after the first refusal, however late a pause wakes: from
// then the refusal stands. A resend that starts inside the budget still has
// the call's whole timeout. No other failure is sent again: a call that timed
// out or lost its connection may have run.
const LARGE_BODY_BYTES = 1024 * 1024;
const RETRY_FIRST_MS = 500;
const RETRY_CAP_MS = 4000;
const RETRY_BUDGET_MS = 30_000;
const RETRY_JITTER = 0.2;

const isLargeCall = (route) => route.requestMaxBytes > LARGE_BODY_BYTES;
const refusedForRoom = (error) => error?.bridgeRefusal === true && error.retryable === true && error.error_code === "overloaded";
const retryPause = (attempt) => Math.round(
  Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** (attempt - 1)) * (1 + RETRY_JITTER * (Math.random() * 2 - 1)),
);

// `waitFor(promise, signal)` settles with the promise, or rejects once the
// caller cancels or the session ends. `pause(ms, signal)` waits that long and
// rejects the same way. The lane itself is `(route, signal, send) => reply`.
export function createLargeCallLane({ waitFor, pause }) {
  let last = Promise.resolve();

  const sendUntilAdmitted = async (send, signal) => {
    let giveUpAt = Infinity;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await send();
      } catch (error) {
        if (!refusedForRoom(error)) throw error;
        giveUpAt = Math.min(giveUpAt, performance.now() + RETRY_BUDGET_MS);
        const delay = retryPause(attempt);
        if (performance.now() + delay > giveUpAt) throw error;
        await pause(delay, signal);
        // A throttled or busy tab wakes a timer late, so the clock is read again.
        if (performance.now() > giveUpAt) throw error;
      }
    }
  };

  return (route, signal, send) => {
    if (!isLargeCall(route)) return send();
    const ahead = last;
    let leave;
    last = new Promise((resolve) => { leave = resolve; });
    // A call that gives up before its turn fails at once, and hands the turn on
    // only when it would have come.
    return waitFor(ahead, signal)
      .then(() => sendUntilAdmitted(send, signal))
      .finally(() => { ahead.then(leave); });
  };
}
