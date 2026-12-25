// What voice was given, in one session, of the requests waiting on the user.
// An answer goes only to a request the user can have heard, and a list read out
// in pages stays the same list throughout.
const requestKey = ({ target, requestId, text }) =>
  JSON.stringify([target.deviceId, target.projectId, target.taskId, requestId, text]);

export function createRequestMemory() {
  const given = new Map();
  let listing;
  return {
    /** Voice was given the first of `rows`, as `shown`. A request cut short was
     * not given, and rows that are not requests are passed over. */
    give(rows, shown) {
      const now = performance.now();
      const whole = rows.slice(0, shown.length).filter(({ requestId }, index) => requestId && !shown[index].request_cut);
      for (const key of whole.map(requestKey)) {
        if (!given.has(key)) given.set(key, now);
      }
    },
    /** Whether the user spoke, at `spokeAt`, after voice was given this very
     * request. One found and answered in the same breath was never heard. */
    heard: (row, spokeAt) => given.get(requestKey(row)) < spokeAt,
    /** The list voice is part-way through, while `scope` still lets it see the same things. */
    listing: (scope) => listing?.scope === scope ? listing : null,
    keepListing: (next) => { listing = next; },
  };
}
