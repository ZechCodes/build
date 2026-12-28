import { whenGreeted } from "./deviceContexts.js";
import { bridgeCapabilities } from "./changeEvents.js";

const writeCapabilities = { "fs.uploadBegin": "uploads", "fs.createDirectory": "createDirectory", "fs.createFile": "createFile" };

function checkUploadLimit(params, fs) {
  if (fs?.largeUploads) return;
  if (params.attachment) throw new Error("This bridge accepts attachments up to 5 MB. Update the bridge to attach larger files.");
  if (params.size > 256 * 1024 ** 2) throw new Error("This bridge accepts files up to 256 MB. Update the bridge to upload larger files.");
}

/** Rendered support is cached; each new write uses the current greeting. */
export function fileUploadRpc(context, callRpc = context.rpc) {
  return async (method, params, ...options) => {
    const request = await whenGreeted(context, () => {
      const capability = writeCapabilities[method];
      const fs = capability && bridgeCapabilities(context.deviceId).fs;
      if (method === "fs.uploadBegin") checkUploadLimit(params, fs);
      if (capability && !fs?.[capability]) {
        throw new Error("Update the bridge to upload files or create files and folders.");
      }
      return callRpc(method, params, ...options);
    });
    if (!request) throw new Error("This machine is unavailable.");
    return request.sent;
  };
}
