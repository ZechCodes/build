// What this browser knows about each agent create, by creation id.
//
// Every tab decides from this one record. A claim reads the create's state and
// writes its destination in a single transaction, so two tabs cannot both pick
// one, whether or not the browser has locks. The bridge answers a repeated
// creation id with the agent it made only within one conversation's roster, so
// a create that may have reached one destination is never sent to another.
//
// `creates` holds the unfinished ones. An entry's `senders` are the presses that
// may have asked its `destination` for the agent; the destination stays fixed
// until each is known to have failed. `closed` names the finished and the
// started-over ones: a tab left open on one must not send it again. All that is
// kept of those is the creation id and the time it closed. They have no expiry,
// since a tab can stay open for any length of time, and leave with the account
// reset or the browser's own clearing of site data.

import { readUiRecord } from "./localUiStore.js";
import { uiAddress, updateUiState } from "./localUiState.js";

const ADDRESS = uiAddress({ view: "inbox-create", kind: "pending", sub: "agents" });

const ledgerOf = (value) => ({ creates: value?.creates || {}, closed: value?.closed || {} });

const without = (creates, creationId) => {
  const { [creationId]: _removed, ...rest } = creates;
  return rest;
};

const withEntry = (ledger, entry) => ({ ...ledger, creates: { ...ledger.creates, [entry.creationId]: entry } });

const entryOf = (record, { destination = "", senders = [] }) =>
  structuredClone({ ...record, destination, senders, heldAt: Date.now() });

/** Change the ledger in one transaction. Answers whether it was saved. */
const change = (update) => updateUiState(ADDRESS, (value) => update(ledgerOf(value))).catch(() => false);

export const readAgentLedger = async () => ledgerOf((await readUiRecord(ADDRESS).catch(() => null))?.value);

/** Whether a form that knows `operationId` is behind what is saved. */
const isStale = (entry, { operationId, wasSent }) =>
  (entry ? entry.workspaceRequest?.operationId !== operationId : wasSent);

/** Why a claim is refused, or "" when it may go ahead. */
function claimRefusal({ creates, closed }, record, claim) {
  if (closed[record.creationId]) return "closed";
  const entry = creates[record.creationId];
  if (entry?.destination) return entry.destination === claim.destination ? "" : "moved";
  return isStale(entry, claim) ? "stale" : "";
}

/**
 * Take the create in `record` for one press, and fix its destination when that
 * is known. Answers "" once that is saved, or why nothing may be sent:
 * "closed", "moved", "stale" or "unsaved".
 *
 * `operationId` is the workspace request the form knew of, and `wasSent` says
 * the form knew of an earlier press.
 */
export async function claimAgentCreate(record, { sender, ...claim }) {
  let refusal = "";
  const saved = await change((ledger) => {
    refusal = claimRefusal(ledger, record, claim);
    if (refusal) return ledger;
    const senders = ledger.creates[record.creationId]?.senders || [];
    return withEntry(ledger, entryOf(record, {
      destination: claim.destination,
      senders: claim.destination ? [...new Set([...senders, sender])] : [],
    }));
  });
  return saved ? refusal : "unsaved";
}

/** A press has failed. When that is `certain`, its hold on the destination
 *  ends; otherwise the agent may exist there and it stays. */
export const releaseAgentCreate = (record, { sender, certain }) => change((ledger) => {
  const entry = ledger.creates[record.creationId];
  if (!entry) return ledger;
  const senders = certain ? entry.senders.filter((held) => held !== sender) : entry.senders;
  if (senders.some((held) => held !== sender)) return withEntry(ledger, { ...entry, senders });
  return withEntry(ledger, entryOf(record, { senders, destination: senders.length ? entry.destination : "" }));
});

/** Drop an entry whose draft is back in the form, unless it has anything open. */
export const forgetReturnedCreate = (creationId) => change((ledger) => {
  const entry = ledger.creates[creationId];
  if (!entry || entry.destination || entry.workspaceRequest) return ledger;
  return { ...ledger, creates: without(ledger.creates, creationId) };
});

/** The create is finished or was started over: nothing may send it again. */
export const closeAgentCreate = (creationId) => change(({ creates, closed }) => ({
  creates: without(creates, creationId),
  closed: { ...closed, [creationId]: Date.now() },
}));
