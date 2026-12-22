// Which machines the inbox shows.
//
// The rail, the projects face and the toolbar's project menu are lists of the
// whole account's work; the picker narrows them to chosen machines when the
// account has grown too wide to read. It narrows nothing else: a surface open on
// a machine the filter hides stays open, and no route is touched — the filter is
// about what is listed, not about where you are standing.
//
// So it is one function from a snapshot to a snapshot whose "all devices" case
// is the identity, applied where each list painter stores what it was handed.
// No painter asks whether a filter is set.

import { App } from "../app.js";
import { FEED_COLLECTIONS } from "./feedMerge.js";
import { accepts } from "./inboxFilters.js";
import { deliverFeed } from "./taskFeed.js";
import { uiAddress, watchUiState } from "./localUiState.js";

let filterRecord = null;

/** The machines a saved choice names. Records from before #234 name one. */
const savedDeviceIds = (saved) => saved?.deviceIds ?? [saved?.deviceId].filter(Boolean);

export function resetDeviceFilterCache() {
  filterRecord?.dispose({ flushPending: false });
  filterRecord = null;
}
export function mountDeviceFilterCache() {
  if (filterRecord) return filterRecord.ready;
  filterRecord = watchUiState(uiAddress({ view: "inbox", kind: "filter", sub: "device" }), (saved) => {
    App.deviceFilter = savedDeviceIds(saved);
    deliverFeed();
  });
  return filterRecord.ready;
}

/**
 * The chosen machines' rows out of the merge, or the merge itself when the
 * filter names no machine.
 *
 * Every collection the snapshot carries is filtered the same way — each row was
 * stamped with the device that answered for it — so a collection added to the
 * feed later is narrowed without this being touched. Which fields those are is
 * asked of the one place that reads the wire (core/feedMerge.js): anything else
 * the snapshot carries is about no device and is handed on whole.
 */
export function filterByDevice(snapshot, deviceFilter) {
  if (!deviceFilter?.length || !snapshot) return snapshot;
  const shown = { ...snapshot };
  for (const field of FEED_COLLECTIONS) {
    const rows = snapshot[field];
    if (Array.isArray(rows)) shown[field] = onlyDeviceRows(rows, deviceFilter);
  }
  if (snapshot.devices) shown.devices = onlyDevices(snapshot.devices, deviceFilter);
  return shown;
}

/** The chosen machines' rows out of a list, or the list itself when the filter names
 *  no machine. Every collection of a snapshot is narrowed with this, and so are
 *  the rows the client holds outside one — a capture sent a moment ago, which
 *  no device's board carries yet — so a held row and a stored one answer the
 *  picker the same way. */
export const onlyDeviceRows = (rows, deviceFilter) =>
  deviceFilter?.length ? rows.filter((row) => accepts(deviceFilter, row.deviceId)) : rows;

/** The `devices` map narrowed the same way: a surface that reads one machine's
 *  slice out of a filtered snapshot must not find a hidden machine's. */
const onlyDevices = (devices, deviceFilter) =>
  Object.fromEntries(Object.entries(devices).filter(([deviceId]) => accepts(deviceFilter, deviceId)));

/**
 * Remember which machines the inbox shows, and repaint the lists.
 *
 * The pick is this browser's, not the account's, and nothing about any bridge
 * has changed — so the three lists are handed the merge they already have,
 * through the subscription each of them already paints from.
 */
export function rememberDeviceFilter(deviceIds) {
  mountDeviceFilterCache();
  return filterRecord.write({ deviceIds: [...deviceIds] });
}
