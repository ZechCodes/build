import { uiAddress, updateUiState } from "../localUiState.js";
import { readUiRecord, subscribeUiRecords } from "../localUiStore.js";

// This is the original experimental switch. Provider and permission settings
// will supply a richer account record when the Voice agent settings page lands.
const addressFor = (accountId) => uiAddress({ view: "account", entityId: accountId, kind: "voice-proof" });
const listeners = new Map();

export function watchLegacyVoiceFlag(accountId, listener, current) {
  const address = addressFor(accountId);
  const group = listeners.get(accountId) ?? new Set();
  listeners.set(accountId, group);
  let revision = 0;
  let disposed = false;
  const invalidate = () => { revision += 1; listener(false); };
  group.add(invalidate);
  const read = async () => {
    const reading = ++revision;
    const record = await readUiRecord(address);
    if (!disposed && reading === revision && current()) listener(record?.value?.enabled === true);
  };
  const unsubscribe = subscribeUiRecords(address, () => void read());
  void read();
  return () => {
    disposed = true;
    group.delete(invalidate);
    if (!group.size) listeners.delete(accountId);
    unsubscribe();
  };
}

export function saveLegacyVoiceFlag(accountId, enabled, current) {
  if (!current()) return Promise.resolve(false);
  if (!enabled) listeners.get(accountId)?.forEach((invalidate) => invalidate());
  return updateUiState(addressFor(accountId), () => ({ enabled }), current);
}
