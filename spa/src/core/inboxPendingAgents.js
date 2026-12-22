// The agent draft a create modal opens on, and holds while its create runs.
//
// Pressing Create moves the draft out of the form's record into the ledger
// (core/inboxAgentLedger.js), saved before anything is sent. The entry holds
// everything needed to finish that create after a reload: the draft, its
// creation id and, for a new workspace, the exact request and its operation id.
// A newer draft never shares a record with it.

import { updateUiState } from "./localUiState.js";
import { isBlankAgentDraft } from "./inboxCreateModel.js";
import { claimCreate, claimedCreates } from "./inboxCreateClaims.js";
import { claimAgentCreate, closeAgentCreate, forgetReturnedCreate, readAgentLedger, releaseAgentCreate } from "./inboxAgentLedger.js";

/** Creates this page is still waiting on. They are not lost, so a modal opened
 *  meanwhile must not offer to finish them. */
const inFlight = new Set();

const REFUSALS = Object.freeze({
  running: "Another tab is already creating this agent.",
  closed: "This agent was already created or started over, so nothing was sent. Start over to make a new one.",
  moved: "This agent may already exist where it was first sent, so nothing was sent. Choose that place again, or start over to make a new one.",
  stale: "This create has changed in another tab, so nothing was sent. Close this form and open it again to continue, or start over.",
  unsaved: "Build couldn’t save this create, so nothing was sent. Try again.",
});

/** Whether `record` holds something a reader would lose: a draft, or a create
 *  whose outcome is still open. */
export const holdsAgentDraft = (record) =>
  Boolean(record && (record.recovered || record.workspaceRequest || !isBlankAgentDraft(record.agent)));

/** A saved draft, with what the ledger knows of its create. */
function knownDraft(draft, { creates, closed }) {
  if (closed[draft.creationId]) {
    const { projectKey, creationId, agent } = draft;
    return isBlankAgentDraft(agent) ? { projectKey } : { projectKey, creationId, agent, closed: true };
  }
  const { workspaceRequest, destination } = creates[draft.creationId] || {};
  return { ...draft, ...(workspaceRequest && { workspaceRequest }), ...(destination && { destination }) };
}

/** An unfinished create as the draft that continues it. */
function recoveredDraft({ senders: _senders, heldAt: _heldAt, ...entry }) {
  return { ...entry, recovered: true };
}

/**
 * The record a create modal opens on: the saved draft when it holds one,
 * otherwise the latest create that an earlier page never saw finish. A create
 * this page or another tab is still running is left to it. `lists`
 * says whether a project can be chosen here.
 */
export async function openingAgentRecord(saved, lists) {
  const claimed = await claimedCreates();
  const isRunning = (creationId) => inFlight.has(creationId) || claimed.has(creationId);
  const ledger = await readAgentLedger();
  const draft = isRunning(saved?.creationId) ? { projectKey: saved.projectKey } : saved;
  if (holdsAgentDraft(draft)) return knownDraft(draft, ledger);
  const [latest] = Object.values(ledger.creates)
    .filter((entry) => !isRunning(entry.creationId) && lists(entry.projectKey))
    .sort((left, right) => right.heldAt - left.heldAt);
  return latest ? recoveredDraft(latest) : draft;
}

/**
 * Holds one modal's draft while its create runs.
 *
 * `claim` takes the create for this press, or throws before anything is sent.
 * It then empties the form's record, so a modal opened meanwhile starts blank
 * under its own creation id. `settle` fixes the destination once a new
 * workspace gives it one, and throws if another tab chose first. `giveBack`
 * returns the draft to the form's record unless something newer is there.
 * `finish` closes the create for every tab.
 */
export function pendingAgentHold({ record, address, save }) {
  let held = false;
  let release = null;
  let sender = "";
  let emptied = Promise.resolve();

  function letGo() {
    release?.();
    release = null;
  }

  function refused(reason) {
    if (reason === "closed") record.closed = true;
    else if (reason !== "unsaved" && reason !== "running") record.recovered = true;
    return new Error(REFUSALS[reason]);
  }

  /** Save `changes` to the create as this press's claim, then keep them. */
  async function take(changes) {
    const reason = await claimAgentCreate({ ...record, ...changes }, {
      sender,
      destination: changes.destination,
      operationId: record.workspaceRequest?.operationId,
      wasSent: Boolean(record.workspaceRequest || record.destination),
    });
    if (reason) throw refused(reason);
    Object.assign(record, changes);
  }

  async function claimForPress(changes) {
    release ||= await claimCreate(record.creationId).catch(() => null);
    if (!release) throw refused("running");
    sender = globalThis.crypto.randomUUID();
    await take(changes);
  }

  async function returnDraft(certain) {
    const draft = structuredClone(record);
    const released = releaseAgentCreate(draft, { sender, certain });
    await emptied;
    await released;
    let returned = false;
    await updateUiState(address, (current) => {
      returned = record.creationId === draft.creationId && Boolean(current)
        && (current.creationId === draft.creationId || !holdsAgentDraft(current));
      return returned ? draft : current;
    });
    // A retry has taken the entry over again.
    if (held) return;
    inFlight.delete(draft.creationId);
    if (returned) await forgetReturnedCreate(draft.creationId);
    if (!held) letGo();
  }

  return {
    isHeld: () => held,
    async claim(changes) {
      held = true;
      try {
        await claimForPress(changes);
      } catch (error) {
        held = false;
        letGo();
        throw error;
      }
      inFlight.add(record.creationId);
      emptied = save({ now: true, value: { projectKey: record.projectKey } }).catch(() => {});
    },
    settle: take,
    /** `certain` says the device made no agent for this press. */
    giveBack({ certain }) {
      if (!held) return;
      held = false;
      if (certain) delete record.destination;
      void returnDraft(certain).catch(() => {});
    },
    async finish() {
      if (!await closeAgentCreate(record.creationId)) return;
      inFlight.delete(record.creationId);
      letGo();
    },
  };
}
