// The saved draft of the inbox's create modal, one slot shared by every tab.
//
// Typing saves the newest edit, as any draft does. Clearing the slot or putting
// a draft back is different: a tab that is behind would erase what another tab
// has saved since. Those two compare the stored draft with the ones this modal's
// form has held, in the transaction that changes it, and leave any other.

import { updateUiState, watchUiState } from "./localUiState.js";
import { emptyAgentDraft, isBlankAgentDraft } from "./inboxCreateModel.js";

/** Whether `record` holds something a reader would lose: a draft, or a create
 *  whose outcome is still open. */
export const holdsAgentDraft = (record) =>
  Boolean(record && (record.recovered || record.workspaceRequest || !isBlankAgentDraft(record.agent)));

/** One revision of one draft: its creation id and everything in its form. */
const revisionOf = ({ creationId = "", agent }) =>
  JSON.stringify([creationId, ...Object.entries(emptyAgentDraft()).map(([field, blank]) => agent?.[field] || blank)]);

/** The slot at `address`, for the modal editing `record`. */
export function openDraftSlot(address, record) {
  // The slot is read once, at mount. Later readbacks are this modal's own
  // writes, and adopting them would swap out the draft the form is editing.
  const saved = watchUiState(address, () => {}, { debounceMs: 180 });
  const known = new Set();
  let paused = false;
  let unsaved = false;

  /** The form holds `draft`, so this modal may replace it. A draft that was
   *  only read is still another tab's. */
  const know = (draft) => {
    known.add(revisionOf(draft));
    return draft;
  };
  const mayReplace = (stored) => !holdsAgentDraft(stored) || known.has(revisionOf(stored));

  /** Put the record back in the slot, unless another draft is there or
   *  `accepts` refuses what is. Answers whether it is back. */
  async function putBack(accepts = () => true) {
    const draft = know(structuredClone(record));
    let isBack = false;
    await updateUiState(address, (stored) => {
      isBack = mayReplace(stored) && accepts(stored);
      return isBack ? draft : stored;
    });
    return isBack;
  }

  return {
    ready: saved.ready,

    /** The form has taken up the draft now in the record. */
    adopt() { know(record); },

    /** Save the record soon. While paused, only remember that it changed. */
    save() {
      if (paused) unsaved = true;
      else saved.schedule(know(structuredClone(record)));
    },

    /** Stop saving, and drop an edit that is still waiting to be saved: it
     *  must not land on top of what happens next. */
    async pause() {
      paused = true;
      unsaved = await saved.cancel() || unsaved;
    },

    /** Save again. `restore` first puts back what the pause kept unsaved. */
    async resume({ restore = false } = {}) {
      const isBehind = unsaved;
      paused = false;
      unsaved = false;
      if (restore && isBehind) await putBack().catch(() => {});
    },

    /** Clear this modal's draft, keeping the project. Answers the draft that
     *  was left alone because it is not this modal's, or null. It stays not
     *  this modal's until the form adopts it. */
    async clear() {
      const { projectKey } = know(record);
      let other = null;
      await updateUiState(address, (stored) => {
        other = mayReplace(stored) ? null : stored;
        return other || { projectKey };
      }).catch(() => {});
      return other;
    },

    putBack,
    dispose: saved.dispose,
  };
}
