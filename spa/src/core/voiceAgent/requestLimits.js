/** What voice may do for one request, which lasts from the user speaking or
 * pressing to talk until they next do. A model can repeat itself without end, so
 * the app stops it.
 *
 * refusals: rounds of refused calls in a row. Each refusal says what was wrong,
 * so this is the first try and two corrections.
 * changes: enough to dictate a list of tasks at once.
 * calls: every change after two lookups of its own. */
export const REQUEST_LIMITS = Object.freeze({ refusals: 3, changes: 10, calls: 30 });

/** The user answered, or the call was cut short. The model did nothing wrong. */
const NOT_REFUSED = new Set(["declined", "held", "cancelled", "interrupted", "no_room"]);
/** The user has to settle these. Asking them once is right; calling again is not. */
const ASK_THE_USER = new Set(["ambiguous", "open_chat_changed", "open_project_changed", "user_must_ask", "part_not_heard"]);

const REPEATED = Object.freeze({
  done: "This was already done for this request, so it was not done again.",
  unknown: "This was already tried for this request and its outcome is unknown, so it was not tried again.",
});

/** Case, blanks and invisible characters don't make it a different change. */
const folded = (value) => String(value ?? "").normalize("NFKC").replace(/\p{Cf}+/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();

const repeated = (first) => first.status === "unknown"
  ? { status: "unknown", repeated: true, note: REPEATED.unknown }
  : { status: "already_done", repeated: true, first_result: first, note: REPEATED.done };

/** A plan with `differs` answers for itself when the first try had other content. */
const isOther = (first, { content, differs }) => Boolean(differs) && content !== first.content;

function createRequest() {
  const changes = new Map();
  const changing = new Set();
  const refusedRounds = new Set();
  const goodRounds = new Set();
  const asked = new Set();
  const outcomes = [];

  function start(key, run, call, content) {
    const attempt = run().then((value) => {
      if (value.error) changes.delete(key);
      else outcomes.push(value.status);
      return value;
    }, (error) => { changes.delete(key); throw error; }).finally(() => changing.delete(attempt));
    changes.set(key, { attempt, call, content });
    changing.add(attempt);
    return attempt;
  }

  function firstTime(code) {
    if (!ASK_THE_USER.has(code) || asked.has(code)) return false;
    asked.add(code);
    return true;
  }

  const request = {
    calls: 0, running: new Set(), stopped: null,
    /** Make a change unless this request already made it. `parts` are the tool,
     * what it acts on and its content. A try that failed can be made again. While
     * `call` waits for the first try, it stands or falls with that one. */
    async change(parts, run, call, plan = {}) {
      const key = JSON.stringify(parts.map(folded));
      for (;;) {
        const first = changes.get(key);
        if (first) {
          const other = isOther(first, plan);
          call.repeats(other ? null : first.call);
          const value = await first.attempt.catch(() => ({ error: "failed" }));
          if (!value.error) return other ? plan.differs(first.content, value) : repeated(value);
          call.repeats(null);
        } else if (changes.size < REQUEST_LIMITS.changes) {
          return start(key, run, call, plan.content);
        } else if (changing.size) {
          await Promise.race([...changing].map((attempt) => attempt.catch(() => {})));
        } else {
          request.stopped ??= "changes";
          return { error: "request_limit" };
        }
      }
    },
    /** Whether the model did something it was told not to, rather than what was asked. */
    refuses({ error, repeated: again }) {
      if (again) return true;
      return Boolean(error) && !NOT_REFUSED.has(error) && !firstTime(error);
    },
    succeeded(round, { status }) {
      goodRounds.add(round);
      refusedRounds.clear();
      if (status === "opened") outcomes.push(status);
    },
    refused(round) { if (!goodRounds.has(round)) refusedRounds.add(round); },
    keepsBeingRefused: () => refusedRounds.size >= REQUEST_LIMITS.refusals,
    /** The status of everything done so far. A change still under way is unknown. */
    done: () => [...outcomes, ...Array.from(changing, () => "unknown")],
  };
  return request;
}

async function othersFinish({ running }) {
  while (running.size) await Promise.allSettled([...running]);
}

/** Counts what each request does. `onStop(call, { limit, done })` ends the turn
 * the call belongs to. */
export function createRequestLimits({ onStop }) {
  let current = createRequest();
  let ended = null;

  /** No answer, because the model carries on from any answer. Other calls of the
   * turn finish first, so nothing is cut off halfway. */
  async function stop(request, call, round) {
    await othersFinish(request);
    if (ended !== round) {
      ended = round;
      onStop(call, { limit: request.stopped, done: request.done() });
    }
  }

  async function settle(request, call, round, value) {
    if (!request.refuses(value)) {
      if (!value.error) request.succeeded(round, value);
      return value;
    }
    request.refused(round);
    if (!request.stopped) {
      if (!request.keepsBeingRefused()) return value;
      await othersFinish(request);
      if (!request.keepsBeingRefused()) return value;
      request.stopped ??= "refusals";
    }
    return stop(request, call, round);
  }

  return {
    /** The user spoke, pressed to talk or pressed Answer. Nothing else starts a new request. */
    begin() { current = createRequest(); },
    /** Do a call's work, or return undefined when the turn ends instead. */
    async run(call, work) {
      const request = current;
      const round = call.responseId ?? call.id;
      if (request.calls >= REQUEST_LIMITS.calls) request.stopped ??= "calls";
      if (request.stopped) return stop(request, call, round);
      request.calls += 1;
      const working = (async () => work(request))().finally(() => request.running.delete(working));
      request.running.add(working);
      return settle(request, call, round, await working);
    },
  };
}
