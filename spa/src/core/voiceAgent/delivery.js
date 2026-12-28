// An answer that names what Build found may wait for its room, or for other
// calls, and the user can stop lookups meanwhile. So each such answer comes with
// one that names nothing, and which of them the model hears is settled last.

const withoutNames = new WeakMap();

/** `answer`, for which `nameless()` gives what to say where voice may not name things. */
export function namedAnswer(answer, nameless) {
  withoutNames.set(answer, nameless);
  return answer;
}

export const nameless = (answer) => withoutNames.get(answer)?.() ?? answer;

/** The answer that the model may hear now. `mayName` is asked only if it matters. */
export const delivered = async (answer, mayName) => withoutNames.has(answer) && !await mayName() ? nameless(answer) : answer;
