// Which groups the reader folded in the Inbox, remembered on this device.

import { App } from "../appState.js";
import { GROUP_NAMES } from "./inboxGroups.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { readUiRecord } from "./localUiStore.js";

const STATUS = uiAddress({ view: "inbox", kind: "fold", sub: "status" });
let statusGroups;

/** Read once before the rail mounts. A click in another tab must not move
 * the headings under this reader's pointer. */
export async function prepareStatusGroups() {
  const epoch = App.accountEpoch;
  const saved = (await readUiRecord(STATUS).catch(() => undefined))?.value;
  if (epoch === App.accountEpoch) statusGroups = createStatusGroups(saved);
}

function createStatusGroups(saved) {
  const epoch = App.accountEpoch;
  const expanded = new Set(GROUP_NAMES.filter(id => typeof saved?.[id] === "boolean" ? saved[id] : id === "unread"));
  function toggle(id) {
    const open = !expanded.has(id);
    if (open) expanded.add(id);
    else expanded.delete(id);
    // Merge just this heading so concurrent choices on other headings survive.
    void updateUiState(STATUS, previous => ({ ...previous, [id]: open }), () => epoch === App.accountEpoch);
  }
  return { epoch, expanded, toggle };
}

export const inboxStatusGroups = () => statusGroups && statusGroups.epoch === App.accountEpoch ? statusGroups : createStatusGroups();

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
