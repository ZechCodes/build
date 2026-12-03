import { App } from "../appState.js";
import { captureDeviceGreeting } from "./deviceContexts.js";
import { createTaskSecretDraftService } from "./taskSecretDrafts.js";
import { authenticatedAccountId } from "./accountIdentity.js";

/** Mount over a canonical cached task/project. readForm includes deviceId and
 * returns null when the mounting form is replaced, closed or abandoned. */
export function taskSecretDraftFor(context, { readForm, cachedSupport }) {
  const accountEpoch = App.accountEpoch;
  const currentIdentity = () => {
    const form = readForm();
    if (!context.active() || App.accountEpoch !== accountEpoch || form?.deviceId !== context.deviceId) return null;
    return { ...form, accountId: authenticatedAccountId() };
  };
  const identity = currentIdentity();
  if (!identity?.accountId) return null;
  return createTaskSecretDraftService({
    identity, currentIdentity, cachedSupport,
    greeting: () => captureDeviceGreeting(context, { allowLegacy: true }),
    deviceTransportPublicKey: () => App.devices.find(device => device.id === context.deviceId)?.transport_public_key_b64,
    call: context.rpc,
    metadata: context.secretMetadataCache,
  });
}
