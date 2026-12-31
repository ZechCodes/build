// Account allowances are issuer data, independent of each bridge's agent limits.
import { fetchAccountUsage } from "../api.js";
import { captureSettingsAccount } from "./settingsAccount.js";
import { mergeCachedAtomically, readCached, takeCachedCount } from "./localCache.js";
import { watchSettingsRecord } from "./settingsRecords.js";

const POLL_MS = 5 * 60_000;
export const usageAddress = (accountId) => ({ deviceId: "", entityId: accountId, kind: "account-usage" });
let pending;

export function watchAccountUsage(paint) {
  const account = captureSettingsAccount();
  if (!account) return () => {};
  return watchSettingsRecord(usageAddress(account.id), value => paint(account.current() ? value : undefined)).dispose;
}

async function pull({ id, current }) {
  const address = usageAddress(id);
  // Number requests before fetching, so a slower tab cannot overwrite a newer
  // reading or restore one withdrawn by a newer response.
  const order = await takeCachedCount({ ...address, kind: "account-usage-order" });
  if (!order || !current()) return;
  let next;
  try {
    const usage = await fetchAccountUsage();
    next = usage ? { usage } : { unsupported: true };
  } catch {
    // A missing measurement in a successful reply is different from a failed
    // refresh. Only a failed refresh retains the last known measurement.
  }
  await mergeCachedAtomically(address, previous => {
    if (!current() || previous?.order > order) return null;
    if (next) return { order, ...next };
    return { ...previous, order, unavailable: true };
  });
}

export function refreshAccountUsage() {
  if (pending?.account.current()) return pending.request;
  const account = captureSettingsAccount();
  if (!account) return;
  const request = pull(account).catch(() => {}).finally(() => {
    if (pending?.request === request) pending = null;
  });
  pending = { account, request };
  return request;
}

/** Opening another settings category only needs to discover support. */
export async function discoverAccountUsage() {
  const account = captureSettingsAccount();
  if (!account) return;
  const cached = await readCached(usageAddress(account.id));
  if (account.current() && (!cached || Date.now() - cached.at >= POLL_MS)) await refreshAccountUsage();
}

export function keepAccountUsageFresh() {
  const refresh = () => {
    if (!document.hidden) void refreshAccountUsage();
  };
  refresh();
  const timer = setInterval(refresh, POLL_MS);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  };
}
