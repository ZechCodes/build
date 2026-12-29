import { contextFor } from "./deviceContexts.js";
import { fileUploadRpc } from "./fileUploadRpc.js";
import { transferFile } from "./fileTransfer.js";
import { taskAttachmentRefusal } from "./taskAttachments.js";

// One large attachment at a time per device. Picking ten files must not
// occupy all the bridge's session slots or queue ten chunks on the channel.
const tails = new WeakMap();

export function uploadAttachment(deviceId, call, target, file, base64, transfer) {
  if (!transfer) {
    const method = target.project_id ? "tasks.attach" : "thread.attach";
    return call(method, { ...target, filename: file.name, content_b64: base64 });
  }
  const context = contextFor(deviceId);
  if (!context) throw new Error("This machine is unavailable. Try again when it reconnects.");
  const params = { attachment: target, name: file.name, size: file.size };
  const send = () => transferFile(file, params, { ...transfer, callRpc: fileUploadRpc(context, call) });
  const result = (tails.get(context) || Promise.resolve()).then(send);
  tails.set(context, result.catch(() => {}));
  return result;
}

export async function uploadTaskFile({ deviceId, projectId, callRpc }, file, base64, transfer) {
  try {
    return await uploadAttachment(deviceId, callRpc, { project_id: projectId }, file, base64, transfer);
  } catch (error) {
    throw new Error(taskAttachmentRefusal(error));
  }
}
