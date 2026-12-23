// When each model first appeared in this account's catalogs, for the "New"
// badge the model picker puts beside one for its first week.
//
// The first list a machine's harness answers with is a baseline: nothing on it
// is new, however recently this browser met the machine. A model that turns up
// later is stamped with the moment it did, once: no refresh, reload or second
// machine listing it moves that stamp.
//
// The record belongs to the account, not to a machine, and lives in the local
// cache beside the catalogs it is about. Losing that cache starts a new
// baseline.

import { mergeCachedAtomically } from "./localCache.js";
import { watchSettingsRecord } from "./settingsRecords.js";

export const MODEL_ARRIVALS_ADDRESS = Object.freeze({ deviceId: "", entityId: "", kind: "model-arrivals" });

/** How long a model stays new. */
export const NEW_MODEL_MS = 7 * 24 * 60 * 60 * 1000;

/** The stamp of a model that was there when its list was first read. */
const BASELINE = 0;

/** Whether a catalog's model still wears the badge at `now`. */
export function isNewModel(model, now = Date.now()) {
  const age = now - model?.first_seen_at;
  return age >= 0 && age < NEW_MODEL_MS;
}

/** Whether a harness's list is its CLI's answer. A bridge that has not heard
 *  from the CLI yet offers a built-in list, and says so by naming the CLI
 *  without a version; what the CLI then adds to it did not just come out. */
const answered = (provider) => provider.models?.length > 0 && !(provider.cli_name && !provider.cli_version);

/** Pure: the record with what `catalog` adds to it, or null if nothing. */
export function mergeArrivals(held, deviceId, catalog, now) {
  const firstSeen = { ...held?.firstSeen };
  const baselined = { ...held?.baselined };
  let changed = false;
  for (const provider of (catalog.providers || []).filter(answered)) {
    const list = `${deviceId}/${provider.id}`;
    const stamp = baselined[list] ? now : BASELINE;
    if (!baselined[list]) changed = baselined[list] = true;
    for (const { id } of provider.models) {
      if (Object.hasOwn(firstSeen, id)) continue;
      firstSeen[id] = stamp;
      changed = true;
    }
  }
  return changed ? { firstSeen, baselined } : null;
}

const stampedModel = (model, firstSeen) => {
  const at = Object.hasOwn(firstSeen, model.id) ? firstSeen[model.id] : BASELINE;
  return at ? { ...model, first_seen_at: at } : model;
};

/** Pure: `catalog` with `first_seen_at` on each model that arrived after its
 *  baseline. */
export function withArrivals(catalog, record) {
  const firstSeen = record?.firstSeen;
  if (!firstSeen) return catalog;
  return {
    ...catalog,
    providers: catalog.providers.map((provider) => ({
      ...provider, models: (provider.models || []).map((model) => stampedModel(model, firstSeen)),
    })),
  };
}

/** One machine's part in the record. `note(catalog)` adds what it lists while
 *  the machine is still this account's; `onChange` hears every change to the
 *  record, from this tab or another. */
export function followModelArrivals(context, onChange) {
  let record = null;
  const watched = watchSettingsRecord(MODEL_ARRIVALS_ADDRESS, (next) => {
    if (JSON.stringify(next) === JSON.stringify(record)) return;
    record = next;
    onChange();
  });
  return {
    read: watched.read,
    stamp: (catalog) => withArrivals(catalog, record),
    note: (catalog) => mergeCachedAtomically(MODEL_ARRIVALS_ADDRESS, (held) =>
      (context.active() ? mergeArrivals(held, context.deviceId, catalog, Date.now()) : null)),
    dispose: watched.dispose,
  };
}
