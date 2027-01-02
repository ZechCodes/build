import { REQUEST_V2, v2Refusal } from "./taskListV2.js";
import { TASK_DETAIL_V2 } from "./taskHistoryV2.js";

// The existing bound carrier supplies ordering, correlation and chunking.
export function rtcResourceRequest(resource, id, priority) {
  return {
    id, type: REQUEST_V2,
    request: JSON.stringify({
      method: resource.method, path: resource.path, length: 0,
      headers: {
        accept: "application/json",
        "x-build-request-id": id,
        "x-build-priority": priority === "background" ? "background" : "user",
        ...(resource.params?.ifNoneMatch && { "if-none-match": resource.params.ifNoneMatch }),
      },
    }),
  };
}

function parseResourceFrame(frame, id) {
  if (typeof frame !== "string") throw new Error("Invalid v2 resource reply");
  const split = frame.indexOf("\n");
  if (split < 0) throw new Error("Invalid v2 resource reply");
  const meta = JSON.parse(frame.slice(0, split));
  const body = frame.slice(split + 1);
  if (meta?.headers?.["x-build-request-id"] !== id || meta.length !== new TextEncoder().encode(body).byteLength) {
    throw new Error("Invalid v2 resource reply");
  }
  return { meta, body };
}

export function rtcResourceResult(frame, id, resource) {
  const { meta, body } = parseResourceFrame(frame, id);
  const detail = resource?.operationId === TASK_DETAIL_V2;
  const etag = meta.headers.etag;
  if (detail && meta.status === 304 && body === "") return { unchanged: true, etag };
  const answer = JSON.parse(body);
  if (meta.status >= 400) throw v2Refusal(answer);
  if (meta.status !== 200) throw new Error("Invalid v2 resource reply");
  return detail ? { task: answer, etag } : answer;
}
