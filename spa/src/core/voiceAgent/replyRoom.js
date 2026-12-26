// The model takes only so much in answer to all the calls of one reply together,
// and drops the turn when they are longer. It uses none of them until it has
// them all, so a long lookup can wait here until the others are known.
import { ANSWER_BYTES, bytesAsRead } from "./listAnswers.js";

const MOST_CALLS = 8;
/** More than what marks one answer off from the next takes. */
const BETWEEN = 32;
/** One answer has nothing to be marked off from. */
const ROOM = ANSWER_BYTES + BETWEEN;
/** What every call of the fullest reply can have. */
const SHORT = ANSWER_BYTES / MOST_CALLS - BETWEEN;
/** The model makes all the calls of a reply at once, so after this no more come. */
const LAST_CALL_MS = 150;

const taken = (bytes) => bytes + BETWEEN;
/** An answer that goes with every request of the user's can't wait to see whether
 * more calls come. Up to here it leaves three of them a short answer each. */
export const AT_ONCE = ROOM - 3 * taken(SHORT) - BETWEEN;
const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);

/** Short answers are given whole, and long ones share what those leave. */
function shares(sizes, room) {
  const limits = new Map();
  let left = room;
  [...sizes].sort(([, one], [, other]) => one - other).forEach(([call, size], at) => {
    const limit = Math.max(0, Math.min(size, Math.floor(left / (sizes.size - at)) - BETWEEN));
    limits.set(call, limit);
    left -= taken(limit);
  });
  return limits;
}

function createReply() {
  /** The calls without an answer yet, and what is kept free for each. */
  const open = new Map();
  /** The lookups that wait to hear how long they may be. */
  const waiting = new Map();
  const away = new Set();
  let answered = 0;
  let timer = null;

  const free = () => ROOM - answered - sum([...open].filter(([call]) => !waiting.has(call)).map(([, size]) => taken(size)));

  function share() {
    const unknown = [...open.keys()].some((call) => !waiting.has(call) && !away.has(call) && !call.sized);
    if (timer || unknown || !waiting.size) return;
    const limits = shares(new Map([...waiting].map(([call, { size }]) => [call, size])), free());
    for (const [call, { resolve }] of [...waiting]) {
      keep(call, limits.get(call));
      resolve(limits.get(call));
    }
  }

  function keep(call, size) {
    call.sized = true;
    waiting.delete(call);
    open.set(call, size);
  }

  return {
    idle: () => !open.size,
    open() {
      const call = {};
      open.set(call, SHORT);
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; share(); }, LAST_CALL_MS);
      return {
        /** The answer `packed` makes for the bytes this call may have. One no
         * longer than `atOnce` waits only for room, never for calls to come. */
        async fit(packed, atOnce = SHORT) {
          const whole = packed(ANSWER_BYTES);
          const size = bytesAsRead(whole);
          if (size <= atOnce && size <= free() + SHORT) {
            keep(call, size);
            share();
            return whole;
          }
          const limit = await new Promise((resolve) => { waiting.set(call, { size, resolve }); share(); });
          return size <= limit ? whole : packed(limit);
        },
        /** The user can take their time, so nothing waits for what `show` asks them. */
        async away(show) {
          away.add(call);
          share();
          try { return await show(); }
          finally { away.delete(call); }
        },
        close(answer) {
          open.delete(call);
          waiting.delete(call);
          answered += taken(bytesAsRead(answer ?? null));
          share();
        },
      };
    },
  };
}

/** The room of each reply that still has calls to answer. */
export function createReplyRooms() {
  const replies = new Map();
  return {
    open(id) {
      if (!replies.has(id)) {
        for (const [other, reply] of replies) if (reply.idle()) replies.delete(other);
        replies.set(id, createReply());
      }
      return replies.get(id).open();
    },
  };
}
