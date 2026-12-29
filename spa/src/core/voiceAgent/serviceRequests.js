const MAX_RECEIPTS = 512;
const BLOCK_MS = 40;

/** Use the bridge's capture receipt to assign a response to the sound the app
 * captured for it. Only the bridge decides whether audio was lost in transit. */
export function createServiceRequests({ invalidate = () => {}, policyRevision = () => 0 } = {}) {
  const receipts = new Map();
  const unbound = {};
  let open = false;
  let held = false;
  let consumed = -Infinity;
  let olderSound;
  let generation = 0;
  let turn;

  function capture(recorded, sound) {
    if (held || !open || !recorded) return;
    const at = Math.round(recorded.at);
    receipts.set(at, sound);
    if (receipts.size <= MAX_RECEIPTS) return;
    const [oldest, sounded] = receipts.entries().next().value;
    // Keep the request's sound even when silence fills the receipt history.
    if (sounded && oldest > consumed) {
      olderSound ??= { first: oldest, last: oldest };
      olderSound.last = oldest;
    }
    receipts.delete(oldest);
  }

  function takeSound(at) {
    if (!receipts.has(at) || at <= consumed) return null;
    let sound = olderSound;
    for (const [time, sounded] of receipts) {
      if (time > at) break;
      if (time <= consumed || !sounded) continue;
      sound ??= { first: time };
      sound.last = time;
    }
    consumed = at;
    olderSound = undefined;
    return sound && { spokenSince: sound.first - BLOCK_MS, heardAt: sound.last };
  }

  function begin({ turn: number, inputAt, continues }) {
    const prior = turn?.request;
    const sound = continues ? null : takeSound(inputAt);
    if (sound) {
      generation += 1;
      if (prior) invalidate("interrupted");
    }
    const carry = continues && prior?.generation === generation;
    const request = carry ? prior : { generation, sound, revision: policyRevision() };
    turn = { number, request };
  }

  function inspect(responseId) {
    const request = turn?.request;
    if (!request || responseId !== `v1-${turn.number}`) {
      return { requestKey: unbound, error: "user_must_ask" };
    }
    const samePolicy = () => request.revision !== null && request.revision === policyRevision();
    if (!samePolicy()) return { requestKey: request, revision: null };
    const current = () => request.generation === generation && !held && samePolicy();
    return current() && request.sound
      ? { requestKey: request, current, revision: request.revision, ...request.sound }
      : { requestKey: request, error: "user_must_ask", revision: request.revision };
  }

  return {
    capture, begin, inspect,
    gate(enabled) { open = enabled; },
    hold(next) {
      held = next;
      generation += 1;
      receipts.clear();
      olderSound = undefined;
      invalidate("held");
    },
  };
}
