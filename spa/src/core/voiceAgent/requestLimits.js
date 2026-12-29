import { deliveredLater, namedAnswer, nameless, namesFrom } from "./delivery.js";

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
const ASK_THE_USER = new Set(["ambiguous", "open_chat_changed", "open_project_changed", "task_not_in_open_project", "user_must_ask", "part_not_heard"]);

const REPEATED = Object.freeze({
  done: "This was already done for this request, so it was not done again.",
  unknown: "This was already tried for this request and its outcome is unknown, so it was not tried again.",
});

/** Case, blanks and invisible characters don't make it a different change. */
const folded = (value) => String(value ?? "").normalize("NFKC").replace(/\p{Cf}+/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();

/** What the model hears of a change that this request made before. */
export const repeated = (first) => first.status === "unknown"
  ? { status: "unknown", repeated: true, note: REPEATED.unknown }
  : namedAnswer({ status: "already_done", repeated: true, first_result: first, note: REPEATED.done },
    () => ({ status: "already_done", repeated: true, first_result: nameless(first), note: REPEATED.done }), namesFrom(first));

/** A plan with `differs` answers for itself when the first try had other content. */
const isOther = (first, { content, differs }) => Boolean(differs) && content !== first.content;

const keyOf = (parts) => JSON.stringify(parts.map(folded));

function createRequest() {
  const changes = new Map();
  /** Each task of a change, by what it is and what it becomes. */
  const pieces = new Map();
  /** Calls with the same arguments, before it is known what they come to. */
  const alike = new Map();
  const changing = new Set();
  const refusedRounds = new Set();
  const goodRounds = new Set();
  const asked = new Set();
  const effects = new Set();

  /** What was begun counts as unknown until it ends, and as nothing when
   * `statusOf` its value says that nothing was done. */
  function counted(attempt, statusOf) {
    const effect = { status: "unknown" };
    const end = (status) => { if (status) effect.status = status; else effects.delete(effect); };
    effects.add(effect);
    return attempt.then((value) => { end(statusOf(value)); return value; }, (error) => { end(); throw error; });
  }

  function start(key, run, call, { content, inPieces }) {
    const { promise: told, resolve: tell } = Promise.withResolvers();
    const running = inPieces ? run(tell) : counted(run(tell), ({ error, status }) => error ? null : status);
    const attempt = running.then((value) => {
      if (value.error) changes.delete(key);
      return value;
    }, (error) => { changes.delete(key); throw error; }).finally(() => changing.delete(attempt));
    changes.set(key, { attempt, ended: Promise.race([told, attempt]).catch(() => ({ error: "failed" })), call, content });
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
     * `call` waits for the first try, it stands or falls with that one. `run` can
     * tell how it ended before its own answer is ready. A plan `inPieces` is
     * counted by what it does with `once`. */
    async change(parts, run, call, plan = {}) {
      const key = keyOf(parts);
      for (;;) {
        const first = changes.get(key);
        if (first) {
          const other = isOther(first, plan);
          call.repeats(other ? null : first.call);
          const value = await first.ended;
          if (!value.error) return other ? plan.differs(first.content, value) : repeated(value);
          call.repeats(null);
        } else if (changes.size < REQUEST_LIMITS.changes) {
          return start(key, run, call, plan);
        } else if (changing.size) {
          await Promise.race([...changing].map((attempt) => attempt.catch(() => {})));
        } else {
          request.stopped ??= "changes";
          return { error: "request_limit" };
        }
      }
    },
    /** Do one piece of a change, unless this request already did. Whoever names
     * the same piece shares how it ended, also while it runs or when nobody
     * knows. Only one that did nothing, by `statusOf`, can be tried again. It
     * runs with what `ready` gives, and counts from then on. `call` is the one
     * that wants it done. */
    once(parts, { ready, run, statusOf }, call) {
      const key = keyOf(parts);
      if (!pieces.has(key)) {
        const attempt = ready.then((given) => counted(run(given), statusOf)).then((value) => {
          if (!statusOf(value)) pieces.delete(key);
          return value;
        });
        pieces.set(key, { attempt, call });
      }
      return request.earlier(parts, call);
    },
    /** How a piece that this request already did ended, or nothing. While `call`
     * waits for that, the piece being sent counts for it as well. */
    earlier(parts, call) {
      const first = pieces.get(keyOf(parts));
      if (first && first.call !== call) call.shares(first.call);
      return first?.attempt;
    },
    /** Whoever asks for the same in the same words may be too late to find out
     * what it was, so a piece that one of them has sent counts for all. */
    alike(parts, call) {
      const key = keyOf(parts);
      const calls = alike.get(key) ?? alike.set(key, new Set()).get(key);
      calls.add(call);
      call.shares({ wasSent: () => [...pieces.values()].some((piece) => calls.has(piece.call) && piece.call.hasSent()) });
    },
    /** Whether the model did something it was told not to, rather than what was asked. */
    refuses({ error, repeated: again }) {
      if (again) return true;
      return Boolean(error) && !NOT_REFUSED.has(error) && !firstTime(error);
    },
    succeeded(round, { status }) {
      goodRounds.add(round);
      refusedRounds.clear();
      if (status === "opened") effects.add({ status });
    },
    refused(round) { if (!goodRounds.has(round)) refusedRounds.add(round); },
    keepsBeingRefused: () => refusedRounds.size >= REQUEST_LIMITS.refusals,
    /** The status of everything done so far. A change still under way is unknown. */
    done: () => Array.from(effects, ({ status }) => status),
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
  const byRequest = new WeakMap();
  let ended = null;

  function requestFor(key) {
    if (!key) return current;
    let request = byRequest.get(key);
    if (!request) {
      request = createRequest();
      byRequest.set(key, request);
    }
    return request;
  }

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
      // That can take a while, and the user may have stopped lookups since.
      if (!request.keepsBeingRefused()) return deliveredLater(value);
      request.stopped ??= "refusals";
    }
    return stop(request, call, round);
  }

  return {
    /** Start the next request for a session that doesn't supply capture evidence. */
    begin() { current = createRequest(); },
    /** Do a call's work within its captured request, or end the turn at the limit. */
    async run(call, work, requestKey) {
      const request = requestFor(requestKey);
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
