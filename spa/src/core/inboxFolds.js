// Which projects the reader folded in the Inbox, remembered on this device.

import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";

const ADDRESS = uiAddress({ view: "inbox", kind: "fold", sub: "projects" });
const foldsIn = (record) => new Map(record?.entries || []);

/** Follow the folds: `paint` hears every change, and `write` keeps a new map. */
export function followInboxFolds(paint) {
  const record = watchUiState(ADDRESS, (saved) => paint(foldsIn(saved)));
  return { write: (folds) => record.write({ entries: [...folds] }), dispose: () => record.dispose() };
}

/** Forget one project's fold, so it stands open if it ever comes back. */
export const forgetInboxFold = (projectKey) => updateUiState(ADDRESS, (saved) => {
  const folds = foldsIn(saved);
  folds.delete(projectKey);
  return { ...saved, entries: [...folds] };
});
