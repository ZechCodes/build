// Rendering remembers the latest greeting; dispatch still requires the live
// adapter's current answer.
import { mergeCachedAtomically, readCached } from "./localCache.js";
import { taskSecretsAvailable } from "./taskSecretSupport.js";

export const secretSupportAddress = (deviceId) => ({ deviceId, entityId: "", kind: "secret-support" });

export function rememberSecretSupport(deviceId, capabilities, current = () => true) {
  if (!deviceId) return Promise.resolve(false);
  const attachments = capabilities?.secrets?.attachments === true
    && capabilities.secrets.sealedUpload === true && capabilities.secrets.metadataEvents === true;
  return mergeCachedAtomically(secretSupportAddress(deviceId), (held) =>
    current() && held?.attachments !== attachments ? { ...held, attachments } : null);
}

export function rememberTaskSecretSupport(deviceId, capabilities, current = () => true) {
  const taskAttachments = taskSecretsAvailable(capabilities);
  const taskBodyAttachments = taskSecretsAvailable(capabilities, "body");
  return mergeCachedAtomically(secretSupportAddress(deviceId), (held) =>
    current() && (held?.taskAttachments !== taskAttachments || held?.taskBodyAttachments !== taskBodyAttachments)
      ? { ...held, taskAttachments, taskBodyAttachments } : null);
}

export async function readSecretSupport(deviceId) {
  const record = deviceId ? await readCached(secretSupportAddress(deviceId)) : null;
  return {
    attachments: typeof record?.value?.attachments === "boolean" ? record.value.attachments : null,
    taskAttachments: record?.value?.taskAttachments === true,
    taskBodyAttachments: record?.value?.taskBodyAttachments === true,
  };
}
