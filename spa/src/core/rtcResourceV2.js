import { REQUEST_V2, v2Refusal } from "./taskListV2.js";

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
      },
    }),
  };
}

export function rtcResourceResult(frame, id) {
  if (typeof frame !== "string") throw new Error("Invalid v2 resource reply");
  const split = frame.indexOf("\n");
  if (split < 0) throw new Error("Invalid v2 resource reply");
  const meta = JSON.parse(frame.slice(0, split));
  const body = frame.slice(split + 1);
  if (meta?.headers?.["x-build-request-id"] !== id || meta.length !== new TextEncoder().encode(body).byteLength) {
    throw new Error("Invalid v2 resource reply");
  }
  const answer = JSON.parse(body);
  if (meta.status >= 400) throw v2Refusal(answer);
  if (meta.status !== 200) throw new Error("Invalid v2 resource reply");
  return answer;
}
