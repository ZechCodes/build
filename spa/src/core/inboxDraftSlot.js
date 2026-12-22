// The saved draft of the inbox's create modal, one slot shared by every tab.
//
// A tab whose form is behind the slot must not put its own text over what
// another tab has saved since: not by typing, not when a reload replays a
// write, and not by clearing the slot or putting a draft back. Every one of
// those goes through core/inboxDraftStore.js, which compares the two drafts in
// the transaction that writes and sets this form's edit aside instead.

import { readUiRecord } from "./localUiStore.js";
import { updateUiState, watchUiState } from "./localUiState.js";
import {
  discardShelved, holdsAgentDraft, mayReplace, readShelf, revisionOf, saveDraft, takeOffShelf, withoutStamp,
} from "./inboxDraftStore.js";

const SAVE_DELAY_MS = 180;

/** Saved drafts a form is not showing, each listed once. */
function draftsBeside(mine, slot, shelf) {
  const { form, from } = mine.stamp;
  const inSlot = slot && !mayReplace(slot, mine) ? [{ draft: withoutStamp(slot), revision: revisionOf(slot) }] : [];
  const onShelf = Object.entries(shelf)
    .filter(([id]) => id !== form)
    .sort(([, left], [, right]) => right.shelvedAt - left.shelvedAt)
    .map(([id, { shelvedAt: _shelvedAt, ...entry }]) => {
      const revision = revisionOf(entry);
      return { draft: withoutStamp(entry), revision, shelved: { form: id, revision } };
    })
    .filter(({ shelved }) => shelved.form !== from?.form || shelved.revision !== from.revision);
  const seen = new Set([revisionOf(mine)]);
  return [...inSlot, ...onShelf].filter(({ revision }) => !seen.has(revision) && seen.add(revision));
}

/** The slot at `address`, for the modal editing `record`. */
export function openDraftSlot(address, record) {
  let form;
  let edits = 0;
  let paused = false;
  let unsaved = false;

  /** The record is a form of its own from here, edited from what it now holds. */
  function adopt(from) {
    form = { id: globalThis.crypto.randomUUID(), base: revisionOf(record), from };
  }
  adopt();

  const stamped = () => ({ ...structuredClone(record), stamp: { form: form.id, edit: edits, base: form.base, from: form.from } });
  const nextEdit = () => {
    edits += 1;
    return stamped();
  };

  /** What this form's next edit starts from, once `draft` is saved in a place.
   *  An edit on the shelf has replaced the entry the form was opened on, so
   *  that entry is no longer there to go back to. */
  const startsFrom = {
    slot: (draft) => ({ base: revisionOf(draft), from: undefined }),
    shelf: () => (form.from ? { base: "", from: undefined } : {}),
  };

  /** Save a stamped draft, by where this form starts from now. */
  async function save(draft, options) {
    const isCurrent = () => draft.stamp.form === form.id;
    const { base, from } = form;
    const place = await saveDraft(address, isCurrent() ? { ...draft, stamp: { ...draft.stamp, base, from } } : draft, options);
    if (place && isCurrent()) Object.assign(form, startsFrom[place](draft));
    return place;
  }

  // The slot is read once, at mount. Later readbacks are never adopted: that
  // would swap out the draft the form is editing.
  const saved = watchUiState(address, () => {}, {
    debounceMs: SAVE_DELAY_MS,
    store: {
      write: (_address, draft, { active }) => save(draft, { active }),
      // An entry journaled before drafts were stamped has an unknown start.
      replay: (_address, draft, { active, source }) =>
        save({ ...draft, stamp: draft.stamp || { form: source, edit: 0, base: "" } }, { active }),
    },
  });

  return {
    ready: saved.ready.then(withoutStamp),

    /** The form has taken up the draft now in the record. `from` names the
     *  shelf entry it came from, if it did. */
    adopt,

    /** Save the record soon. While paused, only remember that it changed. */
    save() {
      if (paused) unsaved = true;
      else saved.schedule(nextEdit());
    },

    /** Save an edit that is still waiting, now. */
    flush: saved.flush,

    /** Stop saving, and drop an edit that is still waiting to be saved: it
     *  must not land on top of what happens next. */
    async pause() {
      paused = true;
      unsaved = await saved.cancel() || unsaved;
    },

    /** Save again. `restore` first saves what the pause kept unsaved. */
    async resume({ restore = false } = {}) {
      const isBehind = unsaved;
      paused = false;
      unsaved = false;
      if (restore && isBehind) await saved.write(nextEdit()).catch(() => {});
    },

    /** Clear this modal's draft, keeping the project. Answers the draft that
     *  was left alone because it is not this modal's, or null. */
    async clear() {
      const mine = stamped();
      let other = null;
      await updateUiState(address, (stored) => {
        other = mayReplace(stored, mine) ? null : stored;
        return other || { projectKey: mine.projectKey };
      }).catch(() => {});
      await takeOffShelf(mine.stamp).catch(() => {});
      return withoutStamp(other);
    },

    /** Save the record at once, unless `accepts` refuses what the slot holds.
     *  Answers whether it was saved. */
    putBack: async (accepts) => Boolean(await save(nextEdit(), { accepts })),

    /** The saved drafts this form is not showing. */
    async others() {
      const [slot, shelf] = await Promise.all([readUiRecord(address).catch(() => null), readShelf()]);
      return draftsBeside(stamped(), slot?.value, shelf);
    },

    /** Drop one of `others`, unless it has changed since it was listed. */
    discard({ revision, shelved }) {
      if (shelved) return discardShelved(shelved);
      return updateUiState(address, (stored) => (holdsAgentDraft(stored) && revisionOf(stored) === revision
        ? { projectKey: stored.projectKey } : stored));
    },

    dispose: saved.dispose,
  };
}
