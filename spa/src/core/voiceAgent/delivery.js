// An answer that names what Build found may wait for its room, or for other
// calls, and the user can stop lookups or sharing a device meanwhile. So each such answer comes with
// one that names nothing, and which of them the model hears is settled last.

const named = new WeakMap();

/** `answer`, for which `nameless()` gives what to say where voice may not name
 * things. `from` are the IDs of the devices that the names came from. */
export function namedAnswer(answer, nameless, from = []) {
  named.set(answer, { nameless, from });
  return answer;
}

export const nameless = (answer) => named.get(answer)?.nameless() ?? answer;
export const namesFrom = (answer) => named.get(answer)?.from ?? [];

/** The answer that the model may hear now. `mayName(from)` is asked only if it matters. */
export const delivered = async (answer, mayName) => named.has(answer) && !await mayName(namesFrom(answer)) ? nameless(answer) : answer;
