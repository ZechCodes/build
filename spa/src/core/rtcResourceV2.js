import { REQUEST_V2, v2Refusal } from "./taskListV2.js";

// The existing bound carrier supplies ordering, correlation and chunking.
export function rtcResourceRequest(resource, id, priority) {
  const body = resource.body === undefined ? "" : JSON.stringify(resource.body);
  const metadata = JSON.stringify({
    method: resource.method, path: resource.path, length: new TextEncoder().encode(body).byteLength,
    headers: {
      accept: "application/json",
      "x-build-request-id": id,
      "x-build-priority": priority === "background" ? "background" : "user",
      ...resource.headers,
    },
  });
  return { id, type: REQUEST_V2, request: body ? `${metadata}\n${body}` : metadata };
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
  if (emptyResourceReply(meta.status, body)) return null;
  const answer = JSON.parse(body);
  if (meta.status >= 400) throw resourceRefusal(answer, meta.status);
  if (![200, 201].includes(meta.status)) throw new Error("Invalid v2 resource reply");
  return answer;
}

const emptyResourceReply = (status, body) => status === 204 && body === "";

function resourceRefusal(answer, status) {
  const error = v2Refusal(answer);
  error.httpStatus = Number(status);
  return error;
}
