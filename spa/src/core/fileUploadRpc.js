import { loadDeviceReconnect } from "./appChunks.js";
import { whenGreeted } from "./deviceContexts.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { uploadProof } from "./uploadProof.js";

const writeCapabilities = { "fs.uploadBegin": "uploads", "fs.createDirectory": "createDirectory", "fs.createFile": "createFile" };

function checkUploadLimit(params, fs) {
  if (fs?.largeUploads) return;
  if (params.attachment) throw new Error("This bridge accepts attachments up to 5 MB. Update the bridge to attach larger files.");
  if (params.size > 256 * 1024 ** 2) throw new Error("This bridge accepts files up to 256 MB. Update the bridge to upload larger files.");
  if (params.resume_key) throw new Error("Update the bridge to resume uploads.");
}

async function signedBegin(context, callRpc, params, options, stands) {
  const session = context.session;
  const sessionId = session?.sessionId;
  const proof = await uploadProof(context, params.resume_key);
  if (session !== context.session || sessionId !== session?.sessionId || (stands && !stands())) throw new Error("session closed");
  return callRpc("fs.uploadBegin", { ...params, ...proof }, ...options);
}

/** Rendered support is cached. Check the live greeting for the initial
 * request and every subsequent attempt, including after a downgrade. */
export function fileUploadRpc(context, callRpc = context.rpc) {
  const send = async (method, params, ...options) => {
    const request = await whenGreeted(context, stands => {
      const capability = writeCapabilities[method];
      const fs = capability && bridgeCapabilities(context.deviceId).fs;
      if (method === "fs.uploadBegin") checkUploadLimit(params, fs);
      if (capability && !fs?.[capability]) {
        throw new Error("Update the bridge to upload files or create files and folders.");
      }
      if (method === "fs.uploadBegin" && params.resume_key) return signedBegin(context, callRpc, params, options, stands);
      return callRpc(method, params, ...options);
    });
    if (!request && (context.unsupported || context.active?.() === false)) {
      throw new Error("The device changed. Reopen this view and try again.");
    }
    if (!request) throw Object.assign(new Error("This machine is unavailable."), { code: "scope_ended" });
    return request.sent;
  };
  // Pick the key once for the whole transfer. The signature changes as the
  // bridge session changes. Neither is saved in upload or draft metadata.
  send.uploadParameters = async params => {
    const request = await whenGreeted(context, () => bridgeCapabilities(context.deviceId).fs?.largeUploads);
    if (!request?.sent) return params;
    const quota = context.uploadQuotaHint ? { quota_hint: context.uploadQuotaHint } : {};
    return { ...params, ...quota, resume_key: crypto.randomUUID() };
  };
  send.watch = async () => {
    const { deviceWatch } = await loadDeviceReconnect();
    return deviceWatch(context.deviceId);
  };
  return send;
}
