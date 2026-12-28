/** The bridge refuses a longer result, bridge/src/voice/tools.rs, and the model
 * takes no more for all the results of one reply together, replyRoom.js. */
export const ANSWER_BYTES = 4096;
/** What every call of a reply has room for, however many there are. */
export const SHORT_BYTES = 300;

const encoder = new TextEncoder();
/** The bridge writes each `<` as \u003c, so that no name forges a model marker. */
const asTheModelReads = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
/** How long a value is for the model. */
export const bytesAsRead = (value) => encoder.encode(asTheModelReads(value)).length;

/** An answer that shares the model's room with no other. */
export const onItsOwn = (packed) => packed(ANSWER_BYTES);

/** The answer `wrap` makes of the most rows, in order, that fit in it. */
export function mostThatFit(rows, wrap, limit = ANSWER_BYTES) {
  const whole = wrap(rows);
  if (bytesAsRead(whole) <= limit) return whole;
  let fits = 0;
  let tooMany = rows.length;
  while (tooMany - fits > 1) {
    const middle = Math.floor((fits + tooMany) / 2);
    if (bytesAsRead(wrap(rows.slice(0, middle))) <= limit) fits = middle;
    else tooMany = middle;
  }
  return wrap(rows.slice(0, fits));
}

const moreAfter = (left, next) => `${left} more not shown. Ask again with offset ${next}.`;

/** As much of a list as one answer holds, always with how many there are and a
 * plain word about anything left out. */
export function packedList(rows, { at = 0, notes = [], limit } = {}) {
  const total = rows.length;
  return mostThatFit(rows.slice(at), (shown) => {
    const next = at + shown.length;
    const left = Math.max(0, total - next);
    const pastEnd = total > 0 && at >= total;
    const note = [left && moreAfter(left, next), pastEnd && `There are only ${total}.`, ...notes].filter(Boolean).join(" ");
    return { status: "looked_up", total, rows: shown, ...(left && { next_offset: next }), ...(note && { note }) };
  }, limit);
}

/** A list that found nothing, with as many of the `closest` names as fit. They
 * stay out of `rows` and `total`, because none is what was asked for. */
export const withClosest = (list, closest, limit) =>
  mostThatFit(closest, (shown) => ({ ...list, ...(shown.length && { closest: shown }) }), limit);

/** For an answer without offsets, which holds everything when it has all the room. */
export const leftOut = (left) => left > 0 && { note: `${left} more not shown. Ask for this again on its own to get them.` };

/** A refusal with the names to offer, as many as fit. */
export function packedChoices({ error, hint }, choices, limit) {
  return mostThatFit(choices, (shown) => {
    const left = choices.length - shown.length;
    return { error, hint: left ? `${hint} ${left} more match and are not shown.` : hint, choices: shown };
  }, limit);
}
