// Where the create modal's agent drafts are saved: the slot every tab opens on,
// and a shelf for the edits that must not go there.
//
// Two tabs can have one draft open. When both change it, the slot keeps what
// was saved first, and the other tab's edit goes on the shelf under its form's
// id. A saved draft carries a stamp, so this can be decided inside the
// transaction that writes it, and again when a reload replays the write:
//
//   form  the form that wrote it
//   edit  that form's edit count, so a replayed write is not saved twice
//   base  the revision the form started from, or last had in the slot
//   from  the shelf entry the form was opened on, if any

import { readUiRecord } from "./localUiStore.js";
import { uiAddress, updateUiState } from "./localUiState.js";
import { emptyAgentDraft, isBlankAgentDraft } from "./inboxCreateModel.js";

export const SHELF_ADDRESS = uiAddress({ view: "inbox-create", kind: "draft", sub: "agent-shelf" });

/** Whether `record` holds something a reader would lose: a draft, or a create
 *  whose outcome is still open. */
export const holdsAgentDraft = (record) =>
  Boolean(record && (record.recovered || record.workspaceRequest || !isBlankAgentDraft(record.agent)));

/** One revision of one draft: its creation id and everything in its form. */
export const revisionOf = ({ creationId = "", agent } = {}) =>
  JSON.stringify([creationId, ...Object.entries(emptyAgentDraft()).map(([field, blank]) => agent?.[field] || blank)]);

export function withoutStamp(saved) {
  if (!saved) return saved;
  const { stamp: _stamp, ...draft } = saved;
  return draft;
}

/** Whether `draft` may take the place of `stored`: there is nothing to lose
 *  there, the same form wrote it, or it is the draft this one was edited from. */
export const mayReplace = (stored, { stamp, ...draft }) => !holdsAgentDraft(stored)
  || stored.stamp?.form === stamp.form
  || [stamp.base, revisionOf(draft)].includes(revisionOf(stored));

const isAlreadySaved = (stored, { stamp }) => stored?.stamp?.form === stamp.form && stored.stamp.edit > stamp.edit;

/** `draft` as it goes into the slot. A form that has changed nothing leaves the
 *  draft to the form that wrote it. */
function placedOver(stored, draft) {
  if (isAlreadySaved(stored, draft)) return stored;
  const isUnchanged = holdsAgentDraft(stored) && revisionOf(stored) === revisionOf(draft);
  return { ...draft, stamp: isUnchanged && stored.stamp || draft.stamp };
}

export async function readShelf() {
  const record = await readUiRecord(SHELF_ADDRESS).catch(() => null);
  return record?.value?.drafts || {};
}

const changeShelf = (update) => updateUiState(SHELF_ADDRESS, (value) => ({ drafts: update({ ...value?.drafts }) }));

/** Whether the shelf still holds the entry `form` as it was at `revision`. */
const isAt = (drafts, { form, revision } = {}) => Boolean(drafts[form]) && revisionOf(drafts[form]) === revision;

/** Take a form's edit off the shelf, with the entry it was opened on. */
export async function takeOffShelf({ form, from }) {
  const isOurs = (drafts) => Boolean(drafts[form]) || isAt(drafts, from);
  if (!isOurs(await readShelf())) return;
  await changeShelf((drafts) => {
    delete drafts[form];
    if (isAt(drafts, from)) delete drafts[from.form];
    return drafts;
  });
}

const putOnShelf = (draft) => changeShelf((drafts) => {
  const { form, from } = draft.stamp;
  if (isAt(drafts, from)) delete drafts[from.form];
  if (!isAlreadySaved(drafts[form], draft)) drafts[form] = { ...draft, shelvedAt: Date.now() };
  return drafts;
});

/** Whether `draft`, refused by the slot, would be lost without a shelf entry of
 *  its own. An edit would. So would a draft back where it started, once this
 *  form's edit has taken the place of the entry it was opened on. */
function needsShelf(drafts, draft) {
  const { form, base, from } = draft.stamp;
  if (!holdsAgentDraft(draft)) return false;
  return revisionOf(draft) !== base || Boolean(from && drafts[form] && !isAt(drafts, from));
}

/** Drop the shelf entry `form` unless it has changed since `revision`. */
export const discardShelved = (entry) => changeShelf((drafts) => {
  if (isAt(drafts, entry)) delete drafts[entry.form];
  return drafts;
});

const PLACES = Object.freeze({ slot: "slot", shelf: "shelf", none: "" });

/**
 * Save a stamped draft: in the slot when it may replace what is there,
 * otherwise on the shelf if it would be lost. Answers which, or "" when
 * it was saved in neither. `accepts` can refuse what the slot holds, and then
 * nothing is saved.
 */
export async function saveDraft(address, draft, { active, accepts = () => true } = {}) {
  let isAccepted = false;
  let isPlaced = false;
  const committed = await updateUiState(address, (stored) => {
    isAccepted = accepts(stored);
    isPlaced = isAccepted && mayReplace(stored, draft);
    return isPlaced ? placedOver(stored, draft) : stored;
  }, active);
  if (!committed || !isAccepted) return PLACES.none;
  if (isPlaced) {
    await takeOffShelf(draft.stamp);
    return PLACES.slot;
  }
  if (needsShelf(await readShelf(), draft)) {
    return await putOnShelf(draft) ? PLACES.shelf : PLACES.none;
  }
  // Blank, or still saved where it started: only this form's own entry is out
  // of date.
  await takeOffShelf({ form: draft.stamp.form });
  return PLACES.none;
}
