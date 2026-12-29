const BLOCK_MS = 40;
const GAP_MS = 160;
const QUIET_MS = 500;
const SPEECH_MS = 200;
const AFTER_LOSS_MS = 1000;
const FINISH_MS = 160;
const MAX_TAIL_MS = 1500;
const MAX_RECEIPTS = 512;

/** Request evidence comes from the page's capture graph and the bridge's
 * receipt for those blocks. Service speech events never enter this state. */
export function createServiceRequests({ now = () => performance.now(), invalidate = () => {}, policyRevision = () => 0 } = {}) {
  const receipts = new Set();
  const unboundRequest = {};
  let requestKey = unboundRequest;
  let open = false;
  let held = false;
  let last = null;
  let quiet = null;
  let speech = null;
  let loss = null;
  let generation = 0;
  let turn;
  let confirmed;

  function clear(reason) {
    generation += 1;
    confirmed = null;
    receipts.clear();
    quiet = null;
    speech = null;
    invalidate(reason);
  }

  function missed(at) {
    clear("part_not_heard");
    loss = Math.max(loss ?? 0, at ?? now());
    last = null;
  }

  function capture(recorded, sent, voiced) {
    if (held || !open || !recorded) return;
    const at = Math.round(recorded.at);
    if (sent !== true || recorded.missed || (last !== null && at - last > GAP_MS)) missed(at);
    if (sent !== true) return;
    last = at;
    receipts.add(at);
    if (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.values().next().value);
    observeSpeech(at, voiced);
  }

  function observeSpeech(at, voiced) {
    if (!voiced) {
      quiet ??= at - BLOCK_MS;
      return;
    }
    if (!speech || at - speech.through >= QUIET_MS) {
      const clean = loss === null || at >= loss + AFTER_LOSS_MS && quiet !== null && at - quiet >= QUIET_MS;
      speech = { first: at, through: at, clean };
    }
    speech.through = at;
    quiet = null;
  }

  function complete({ inputAt, inputClosed }) {
    if (!speech?.clean || !receipts.has(inputAt)) return false;
    const end = inputAt - speech.through;
    return speech.through - speech.first >= SPEECH_MS && end >= (inputClosed ? 0 : FINISH_MS) && end <= MAX_TAIL_MS;
  }

  function begin(boundary) {
    const { turn: number, inputAt, continues } = boundary;
    const fresh = complete(boundary);
    const carried = continues && continuesRequest();
    const evidence = fresh || carried;
    if (fresh && confirmed?.speech !== speech) {
      generation += 1;
      if (confirmed) invalidate("interrupted");
      confirmed = { speech, generation, revision: policyRevision() };
      // Only independently captured speech starts a new v1 request budget.
      requestKey = {};
      loss = null;
    }
    turn = { number, generation, requestKey, evidence, received: receipts.has(inputAt), lost: loss !== null, sealed: boundary.inputClosed,
      revision: evidence ? confirmed.revision : policyRevision() };
  }

  function continuesRequest() {
    return confirmed?.speech === speech && confirmed?.generation === generation;
  }

  function inspect(responseId, unheard) {
    const pinned = turn;
    const samePolicy = () => pinned?.revision !== null && pinned?.revision === policyRevision();
    const current = () => pinned?.generation === generation && !held && coverageCurrent(pinned) && samePolicy();
    if (pinned && responseId === `v1-${pinned.number}`) {
      return { requestKey: pinned.requestKey, ...boundRequest(pinned, current, samePolicy, unheard) };
    }
    return { requestKey: unboundRequest, error: loss !== null || pinned?.lost ? "part_not_heard" : "user_must_ask" };
  }

  function boundRequest(pinned, current, samePolicy, unheard) {
    if (!samePolicy()) return { revision: null };
    if (current() && allows(pinned, unheard)) return { current, revision: pinned.revision };
    return { revision: pinned.revision, error: loss !== null || pinned.lost ? "part_not_heard" : "user_must_ask" };
  }

  function coverageCurrent(pinned) {
    return pinned.sealed || !open || last !== null && now() - last <= GAP_MS;
  }

  return {
    capture, begin, inspect, missed,
    gate(enabled) {
      if (enabled && !open) {
        last = null;
        quiet = null;
      }
      open = enabled;
    },
    hold(next) {
      held = next;
      clear("held");
      last = null;
    },
  };
}

const allows = (turn, unheard) => turn.evidence || unheard && turn.received && !turn.lost;
