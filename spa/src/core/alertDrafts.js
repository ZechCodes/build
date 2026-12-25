// Half-written answers (#425), kept on this browser until they are sent.
//
// One record per device, { [alertId]: draft }, so moving between alerts, pages
// and tabs never loses one. A draft also carries what the panel must still say
// about its alert: that an answer or a clear did not go through
// (core/alertUnsent.js), and that someone else settled it first.
//
//   { optionIds, text, unsent?: { verb, at }, retry?: { operationId, sent, edited?, spoken? }, settled? }
//
// `at` tells one failure from the next. `retry` is a try whose outcome was never
// heard. `edited` says the words have changed since, and `spoken` that they were
// said to the voice agent.

import { createDeviceRecordMirror } from "./deviceRecordMirror.js";
import { uiAddress, updateUiState } from "./localUiState.js";
import { readUiRecord, subscribeUiRecords } from "./localUiStore.js";

const draftsAddress = (deviceId) => uiAddress({ deviceId, view: "alerts", kind: "alert-answers" });
const NO_DRAFTS = Object.freeze({});
const EMPTY_DRAFT = Object.freeze({ optionIds: [], text: "" });

const mirror = createDeviceRecordMirror({
  read: async (deviceId) => (await readUiRecord(draftsAddress(deviceId)))?.value,
  subscribe: (deviceId, listener) => subscribeUiRecords(draftsAddress(deviceId), listener),
  empty: NO_DRAFTS,
});

export const alertDraft = (deviceId, alertId) => mirror.get(deviceId)[alertId] || EMPTY_DRAFT;
export const alertDrafts = (deviceId) => mirror.get(deviceId);
export const loadAlertDrafts = mirror.load;
export const onAlertDraftsChanged = mirror.onChange;

const without = (drafts, alertId) => {
  const next = { ...drafts };
  delete next[alertId];
  return next;
};

function change(deviceId, alertId, rewrite) {
  const apply = (drafts = NO_DRAFTS) => {
    const next = rewrite(drafts[alertId] || EMPTY_DRAFT);
    return next ? { ...drafts, [alertId]: next } : without(drafts, alertId);
  };
  return mirror.edit(deviceId, apply(mirror.get(deviceId)), () => updateUiState(draftsAddress(deviceId), apply));
}

/** An edit clears what was said about the last try. */
export const editAlertDraft = (deviceId, alertId, { optionIds, text }) =>
  change(deviceId, alertId, ({ retry }) => ({ optionIds, text, ...(retry ? { retry: { ...retry, edited: true } } : {}) }));

/** Lay `facts` over the draft, keeping the words. */
export const noteOnAlertDraft = (deviceId, alertId, facts) =>
  change(deviceId, alertId, (draft) => ({ ...draft, ...facts }));

export const dropAlertDraft = (deviceId, alertId) => change(deviceId, alertId, () => null);
