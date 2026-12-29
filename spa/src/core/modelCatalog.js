// What harnesses one machine offers: the bridge's models.list, held on the
// context that asked for it.
//
// The catalog is a property of the bridge, not of the account — two machines on
// one account can be running different releases and offer different agents — so
// every device holds its own, and a surface that is about one machine asks that
// machine's context rather than an ambient cache. It is kept, and asked for
// again when it may have moved: the Settings page refreshes it after changing
// what it reports, the bridge says `models.changed` when an agent CLI changes
// (#203), a machine that greets again may have missed saying so, and opening
// the model picker checks, at most once a minute (#220). The bridge answers
// each ask with what it holds and looks behind it, so a picker never waits.

import { followModelArrivals } from "./modelArrivals.js";
import { dynamicCatalogAdvertised } from "./dynamicModelCatalog.js";
import { mergeCachedRecordsTogether } from "./localCache.js";
import { normalizeModelCatalog } from "./modelPicker.js";
import { createRefreshClaim } from "./modelRefreshClaim.js";
import { deviceModelsAddress, watchSettingsRecord } from "./settingsRecords.js";

/** Each device's catalog, for the `models.changed` its bridge pushes. */
const catalogsByDevice = new Map();

/** A machine's bridge says one of its agent CLIs changed what it runs (#203):
 *  its catalog is asked again, if any surface has wanted it, and the answer
 *  lands in the cache like any other. */
export function modelsChangedOn(deviceId) {
  catalogsByDevice.get(deviceId)?.changed();
}

export function retryModelCatalog(deviceId) {
  return catalogsByDevice.get(deviceId)?.retry();
}

function catalogReply(value, dynamic) {
  const { dynamic_harnesses, dynamic_harnesses_with_completeness,
    dynamic_catalog_supported, dynamic_catalog_stale, ...legacy } = value;
  return dynamic ? { ...legacy, dynamic_harnesses, dynamic_harnesses_with_completeness,
    dynamic_catalog_supported: true } : legacy;
}

/** What a bridge that cannot be asked offers: the harness's own default, and
 *  nothing to choose between. An older bridge without the RPC answers the same,
 *  which is exactly what it supports. */
export const EMPTY_CATALOG = Object.freeze(normalizeModelCatalog({ models: [], efforts: [] }));

/** What a surface offers while the machine it asked has yet to answer — no
 *  list, and no default named for it. Not the same fact as EMPTY_CATALOG: that
 *  one is an answer, and this is the wait for one. */
export const UNASKED_CATALOG = Object.freeze({ default_provider: "", providers: [] });

/**
 * The catalog half of a device context: `modelCatalog()` and
 * `refreshModelCatalog()`, closing over the context so a reconnect's new
 * transport is the one the next read goes out on.
 *
 * Every write is guarded by `context.active()`: a read can outlive the device
 * it was asked of, and its answer still belongs to whoever asked, but it must
 * not become the catalog of anything afterwards.
 *
 * The read goes out on `context.rpc`, so a machine that is away — or whose
 * bridge speaks an API major nothing here claims — refuses it the way it
 * refuses every other read, rather than being asked for a list this tab could
 * not read the answer to. A refusal reads as the empty catalog below, which is
 * what such a machine offers.
 *
 * What the machine last offered is a record like any other: a surface stood up
 * over a machine that has not answered yet (core/surfaceContext.js) is handed
 * it from disk, and the machine is asked only once it can be (`canAsk`) —
 * which, for one that could not when a surface first wanted it, is when its
 * bridge greets (`answering`). Listeners hear the answer land.
 *
 * The ask itself goes out on the verdict of the greeting of the session it is
 * sent on (`whenGreeted`), and an answer is kept only if that session and that
 * greeting still stand when it lands: a bridge this tab cannot read never has
 * its catalog written over what the disk held. An answer that no longer stands
 * is asked for again of whichever session does; a machine that went away
 * before answering is asked again when it greets.
 */
export function createModelCatalog(context, {
  canAsk = () => true,
  whenGreeted = async (dispatch) => (canAsk() ? { sent: dispatch(canAsk), stands: canAsk } : null),
} = {}) {
  let offered = null; // the record, as the machine answered it
  let held = null; // and with when its models arrived
  let asking = null;
  let again = false; // the catalog moved under the ask in flight
  let asked = false;
  let wanted = false;
  let owed = false; // the machine greeted, and has not answered since
  let signature = null;
  const listeners = new Set();
  const claimOpen = createRefreshClaim(context.deviceId);
  const hold = () => {
    const next = offered && arrivals.stamp(offered);
    const nextSignature = next && JSON.stringify(next);
    if (nextSignature === signature) return;
    signature = nextSignature;
    held = next;
    for (const listener of [...listeners]) listener(held);
  };
  const arrivals = followModelArrivals(context, hold);
  const address = deviceModelsAddress(context.deviceId);
  const record = watchSettingsRecord(address, (catalog) => {
    offered = catalog ? normalizeModelCatalog(catalog, context.deviceId) : null;
    if (offered) void arrivals.note(offered);
    hold();
  });

  const reviseDynamic = (stands, revise) => mergeCachedRecordsTogether([address], ([held]) => {
    if (!context.active() || !stands() || !held?.value?.dynamic_catalog_supported) return null;
    return [revise(held.value)];
  });

  /** models.list, answered by a session whose greeting still stands. */
  const askGreeted = async () => {
    for (;;) {
      const asking = await whenGreeted(() => {
        asked = true;
        const dynamic = dynamicCatalogAdvertised(context.adapter?.capabilities);
        const sent = dynamic ? context.rpc("models.list", { include_dynamic: true }) : context.rpc("models.list");
        return sent.then((value) => catalogReply(value, dynamic));
      });
      if (!asking) throw new Error("the machine cannot be asked for its catalog");
      const answer = await asking.sent.catch(async (error) => {
        if (asking.stands()) {
          await reviseDynamic(asking.stands, (value) => ({ ...value, dynamic_catalog_stale: true })).catch(() => {});
          if (asking.stands()) throw error;
        }
      });
      if (asking.stands()) return { answer, stands: asking.stands };
    }
  };

  const read = async () => {
    try {
      let accepted;
      do {
        let stands = () => false;
        accepted = await record.pull(async () => {
          const asking = await askGreeted();
          if (!context.active()) throw new Error("device retired during models.list");
          stands = asking.stands;
          return asking.answer;
        }, { accept: () => context.active() && stands() });
      } while (!accepted);
    } catch (error) {
      if (!canAsk()) asked = false; // nothing answered: its next greeting asks
      throw error;
    }
    owed = false;
    return held || EMPTY_CATALOG;
  };

  /** One ask for everyone who wants one now. An answer in flight when the
   *  catalog moved may be the old one, so it is asked for again after it. */
  const readLatest = async () => {
    let failure;
    do {
      again = false;
      failure = null;
      try { await read(); } catch (error) { failure = error; }
    } while (again && canAsk());
    if (failure) throw failure;
    return held || EMPTY_CATALOG;
  };

  const askOnce = (quiet = true) => {
    if (!canAsk()) return Promise.resolve(held || EMPTY_CATALOG);
    if (!asking) asking = readLatest().finally(() => { asking = null; });
    return quiet ? asking.catch(() => held || EMPTY_CATALOG) : asking;
  };

  const askAgain = () => {
    if (!wanted) return;
    if (asking) again = true;
    else void askOnce();
  };
  const catalogService = {
    changed: askAgain,
    retry() {
      wanted = true;
      if (!canAsk()) return null;
      return askOnce(false);
    },
  };
  catalogsByDevice.set(context.deviceId, catalogService);

  return {
    /** Settings can wait for the current read and display its refusal. */
    async modelCatalog({ quiet = true } = {}) {
      wanted = true;
      await Promise.all([record.read(), arrivals.read()]);
      if (quiet && held) {
        if (!asked) void askOnce();
        return held;
      }
      return askOnce(quiet);
    },

    /** Ask again, and keep the new answer: the account changed something the
     *  catalog reports, so what was held is out of date. Refuses out loud —
     *  the page that asked is the one that can say the refresh did not land. */
    refreshModelCatalog() {
      if (!canAsk()) return Promise.reject(new Error("the machine cannot be asked for its catalog"));
      if (asking) again = true;
      return askOnce(false);
    },
    /** The model picker opened over what is held: check behind it, at most
     *  once a minute. A machine that cannot be asked is asked when it greets,
     *  and one that greeted without answering is asked whatever the minute. */
    async modelPickerOpened() {
      wanted = true;
      if (!canAsk() || !(await claimOpen(owed)) || !context.active()) return;
      owed = false;
      await askOnce();
    },
    /** The machine's bridge has greeted: ask it now if any surface has wanted
     *  its catalog. One asked before may have restarted since, and what it
     *  pushed meanwhile was never heard. */
    answering(stands = canAsk) {
      const refresh = () => {
        if (!wanted || !stands()) return;
        owed = true;
        void askOnce();
      };
      if (dynamicCatalogAdvertised(context.adapter?.capabilities)) refresh();
      else void reviseDynamic(stands, (value) => catalogReply(value, false)).then((withdrawn) => {
        // A legacy read can have started before the cache withdrawal. If
        // the write overtakes its result, arrange a read after this one.
        if (withdrawn && asking) again = true;
        refresh();
      }, refresh);
    },
    onModelCatalogChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    disposeModelCatalog() {
      if (catalogsByDevice.get(context.deviceId) === catalogService) catalogsByDevice.delete(context.deviceId);
      record.dispose();
      arrivals.dispose();
      listeners.clear();
    },
  };
}
