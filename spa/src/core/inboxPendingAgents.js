// Agent creates that have been sent and not yet answered.
//
// Pressing Create moves the draft out of the form's record into an entry here,
// saved before anything is sent. The entry holds everything needed to finish
// that create after a reload: the draft, its creation id and, for a new
// workspace, the exact request and its operation id. A newer draft never shares
// a record with it, and success removes only its own entry.

import { readUiRecord } from "./localUiStore.js";
import { uiAddress, updateUiState } from "./localUiState.js";
import { isBlankAgentDraft } from "./inboxCreateModel.js";
import { claimCreate, claimedCreates } from "./inboxCreateClaims.js";

const PENDING_ADDRESS = uiAddress({ view: "inbox-create", kind: "pending", sub: "agents" });

/** Creates this page is still waiting on. They are not lost, so a modal opened
 *  meanwhile must not offer to finish them. */
const inFlight = new Set();

const createsOf = (value) => value?.creates || {};

const withoutCreate = (value, creationId) => {
  const { [creationId]: _removed, ...creates } = createsOf(value);
  return { creates };
};

const withCreate = (value, entry) => ({ creates: { ...createsOf(value), [entry.creationId]: entry } });

const entryOf = (record) => structuredClone({ ...record, heldAt: Date.now() });

/** Whether `record` holds something a reader would lose: a draft, or a create
 *  whose outcome is still open. */
export const holdsAgentDraft = (record) =>
  Boolean(record && (record.recovered || record.workspaceRequest || !isBlankAgentDraft(record.agent)));

/** Answers whether the entry was saved. */
const saveEntry = (record) => {
  const entry = entryOf(record);
  return updateUiState(PENDING_ADDRESS, (value) => withCreate(value, entry)).catch(() => false);
};

/** Bring an entry up to date. One that an account reset removed stays gone. */
const refreshEntry = (record) => {
  const entry = entryOf(record);
  return updateUiState(PENDING_ADDRESS, (value) =>
    (createsOf(value)[entry.creationId] ? withCreate(value, entry) : { creates: createsOf(value) })).catch(() => false);
};

export const forgetPendingAgent = (creationId) =>
  updateUiState(PENDING_ADDRESS, (value) => withoutCreate(value, creationId)).catch(() => false);

/**
 * The record a create modal opens on: the saved draft when it holds one,
 * otherwise the latest create that an earlier page never saw finish. A create
 * this page or another tab is still running is left to it. `lists`
 * says whether a project can be chosen here.
 */
export async function openingAgentRecord(saved, lists) {
  const claimed = await claimedCreates();
  const isRunning = (creationId) => inFlight.has(creationId) || claimed.has(creationId);
  const creates = createsOf((await readUiRecord(PENDING_ADDRESS).catch(() => null))?.value);
  const draft = isRunning(saved?.creationId) ? { projectKey: saved.projectKey } : saved;
  if (holdsAgentDraft(draft)) {
    const { workspaceRequest } = creates[draft.creationId] || {};
    return { ...(workspaceRequest && { workspaceRequest }), ...draft };
  }
  const [latest] = Object.values(creates)
    .filter((entry) => !isRunning(entry.creationId) && lists(entry.projectKey))
    .sort((left, right) => right.heldAt - left.heldAt);
  return latest ? { ...latest, recovered: true } : draft;
}

/**
 * Holds one modal's draft while its create runs.
 *
 * `claim` takes the create for this form and refuses while another tab has it.
 * `begin` saves the entry, then empties the form's record, so a modal opened
 * meanwhile starts blank under its own creation id. `giveBack` returns the
 * draft to the form's record unless something newer is there. The entry stays
 * when it was not returned, or while its workspace request is unresolved.
 * `finish` drops the entry.
 */
export function pendingAgentHold({ record, address, save }) {
  let held = false;
  let release = null;
  let emptied = Promise.resolve();

  function letGo() {
    release?.();
    release = null;
  }

  async function returnDraft() {
    const draft = structuredClone(record);
    const refreshed = refreshEntry(draft);
    await emptied;
    await refreshed;
    let returned = false;
    await updateUiState(address, (current) => {
      returned = record.creationId === draft.creationId && Boolean(current)
        && (current.creationId === draft.creationId || !holdsAgentDraft(current));
      return returned ? draft : current;
    });
    // A retry has taken the entry over again.
    if (held) return;
    inFlight.delete(draft.creationId);
    if (returned && !draft.workspaceRequest) await forgetPendingAgent(draft.creationId);
    if (!held) letGo();
  }

  return {
    isHeld: () => held,
    async claim() {
      held = true;
      release ||= await claimCreate(record.creationId).catch(() => null);
      if (release) return;
      held = false;
      throw new Error("Another tab is already creating this agent.");
    },
    /** Answers whether the entry was saved. */
    async begin() {
      inFlight.add(record.creationId);
      const saved = await saveEntry(record);
      emptied = save({ now: true, value: { projectKey: record.projectKey } }).catch(() => {});
      return saved;
    },
    update: () => refreshEntry(record),
    giveBack() {
      if (!held) return;
      held = false;
      void returnDraft().catch(() => {});
    },
    async finish() {
      if (!await forgetPendingAgent(record.creationId)) return;
      inFlight.delete(record.creationId);
      letGo();
    },
  };
}
