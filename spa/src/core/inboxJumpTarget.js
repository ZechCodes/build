// Which entry the grouped Inbox's jump button leads to (#541). No DOM.
//
// An entry is `{ top, bottom, mark }`, and the view `{ top, bottom }`, all in
// the scroller's own coordinates. `mark` is the middle of the entry's bubble:
// while that is in view, the reader can see that the entry wants them.

function edgeOf(entry, view) {
  if (entry.mark < view.top) return "above";
  return entry.mark > view.bottom ? "below" : null;
}

/** How far the list scrolls to show the whole entry. */
const DISTANCE = Object.freeze({
  above: (entry, view) => view.top - entry.top,
  below: (entry, view) => entry.bottom - view.bottom,
});

const isCloser = (one, other) => !other || one.distance < other.distance
  || (one.distance === other.distance && one.edge === "below" && other.edge === "above");

/** The closest entry out of view and the edge it is past, or null. Below wins a tie. */
export function closestOutOfView(entries, view) {
  let closest = null;
  for (const entry of entries) {
    const edge = edgeOf(entry, view);
    if (!edge) continue;
    const found = { entry, edge, distance: DISTANCE[edge](entry, view) };
    if (isCloser(found, closest)) closest = found;
  }
  return closest;
}

/** Where to scroll so that the entry stands `room` inside the edge it was past. */
export function landingTop({ entry, edge }, view, room) {
  const top = edge === "above" ? entry.top - room : entry.bottom + room - (view.bottom - view.top);
  return Math.max(0, top);
}
