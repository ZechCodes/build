// Which groups the reader folded in the Inbox, remembered on this device.

import { App } from "../appState.js";
import { GROUP_NAMES } from "./inboxGroups.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";

let statusGroups;

/** Read once before the rail mounts. A click in another tab must not move
 * the headings under this reader's pointer. */
export async function prepareStatusGroups() {
  const epoch = App.accountEpoch;
  statusGroups?.dispose();
  // Each heading has its own page-exit journal entry. A late replay of
  // one click must never replace a different tab's choice on another group.
  const records = new Map();
  const saved = {};
  await Promise.all(GROUP_NAMES.map(async id => {
    const address = uiAddress({ view: "inbox", kind: "fold", sub: `status:${id}` });
    const record = watchUiState(address, () => {}, { journal: true, active: () => epoch === App.accountEpoch });
    records.set(id, record);
    saved[id] = await record.ready.catch(() => undefined);
  }));
  if (epoch === App.accountEpoch) statusGroups = createStatusGroups(saved, records);
}

function createStatusGroups(saved, records = new Map()) {
  const epoch = App.accountEpoch;
  const expanded = new Set(GROUP_NAMES.filter(id => typeof saved?.[id] === "boolean" ? saved[id] : id === "unread"));
  function toggle(id) {
    const open = !expanded.has(id);
    if (open) expanded.add(id);
    else expanded.delete(id);
    void records.get(id)?.write(open);
  }
  const dispose = () => records.forEach(record => record.dispose());
  return { epoch, expanded, toggle, dispose };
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
