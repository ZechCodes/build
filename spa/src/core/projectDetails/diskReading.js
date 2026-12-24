// What a browser keeps of a project's measured disk usage.
//
// The bridge holds its last measurement in memory. After it restarts it has
// none, or measures a project whose drive is away and has no size to show.
// The last dated size this browser saw stands until a new one replaces it.

const placesById = (places) => new Map((places || []).map((place) => [place.id, place]));

/** A place that could not be sized this time keeps the size seen before. */
function withKeptSize(place, before) {
  if (place.bytes !== null || typeof before?.bytes !== "number") return place;
  return { ...place, bytes: before.bytes, measured_at: before.measured_at };
}

function withKeptSizes(places, before) {
  const held = placesById(before);
  return (places || []).map((place) => withKeptSize(place, held.get(place.id)));
}

function mergeMeasurement(before, measured) {
  if (!measured) return before || null;
  const items = withKeptSizes(measured.items, before?.items);
  const kept = items.reduce((sum, item, index) => sum + (item.bytes || 0) - (measured.items[index].bytes || 0), 0);
  return {
    ...measured,
    items,
    shared: withKeptSizes(measured.shared, before?.shared),
    total_bytes: measured.total_bytes + kept,
    partial: measured.partial || kept > 0,
  };
}

/** The record after one `project.disk` answer. */
export const mergeDiskReading = (held, answer) => ({
  state: answer.state,
  measurement: mergeMeasurement(held?.measurement, answer.measurement),
});
