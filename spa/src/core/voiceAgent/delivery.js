// An answer that names what Build found may wait for its room, or for other
// calls, and the user can stop lookups or sharing a device meanwhile. So each such answer comes with
// one that names nothing, and which of them the model hears is settled last.

const named = new WeakMap();
const undelivered = new WeakMap();

const NOT_SHARED = "That was not done. The reason is left out, because it is about a device that voice may not use any more.";

/** `answer`, for which `nameless()` gives what to say where voice may not name
 * things. `from` are the IDs of the devices that the names came from. */
export function namedAnswer(answer, nameless, from = []) {
  named.set(answer, { nameless, from });
  return answer;
}

export const isNamed = (answer) => named.has(answer);
export const nameless = (answer) => named.get(answer)?.nameless() ?? answer;
export const namesFrom = (answer) => named.get(answer)?.from ?? [];

/** A refusal's reason can name an agent, a project or a device, and so can the
 * answer that a repeat is told of. */
function withoutPlaces({ project: _project, first_result: first, ...answer }) {
  return { ...answer, ...(answer.error && answer.hint && { hint: NOT_SHARED }), ...(first && { first_result: withoutPlaces(first) }) };
}

/** The answer that the model may hear now. `mayLookUp()` and `isShared(from)` are
 * asked only if it matters. */
export async function delivered(answer, rules) {
  const told = await allowedNow(answer, rules);
  undelivered.set(told, () => delivered(answer, rules));
  return told;
}

async function allowedNow(answer, { mayLookUp, isShared }) {
  if (!isNamed(answer)) return answer;
  if (!await isShared(namesFrom(answer))) return withoutPlaces(nameless(answer));
  return await mayLookUp() ? answer : nameless(answer);
}

/** The same for an answer that has waited since. */
export const deliveredLater = (told) => undelivered.get(told)?.() ?? told;
