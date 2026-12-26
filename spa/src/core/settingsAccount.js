// The account a setting kept in this browser belongs to, held from when a page
// or a composer opened until that account is no longer the one signed in.
import { App } from "../appState.js";
import { authenticatedAccountId } from "./accountIdentity.js";

export function captureSettingsAccount() {
  const id = authenticatedAccountId();
  if (!id) return null;
  const epoch = App.accountEpoch;
  return { id, current: () => App.accountEpoch === epoch && authenticatedAccountId() === id };
}
