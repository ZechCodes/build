import WebSocket from "ws";
import { exact, fail } from "./bridge-http-contract.mjs";

const TICKET_MS = 15_000;

function canonicalToken(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value;
}

/** Checks a one-use token the bridge issued for this Opening and returns when
 * main must stop using it. `field` names the token in the response. */
export function tokenDeadline(value, generation, field = "ticket") {
  if (value.opening_generation !== generation || !canonicalToken(value[field]))
    fail("invalid_response");
  if (typeof value.expires_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value.expires_at))
    fail("invalid_response");
  const deadline = Date.parse(value.expires_at);
  if (!Number.isFinite(deadline) || deadline <= Date.now())
    fail("invalid_response");
  return Math.min(deadline, Date.now() + TICKET_MS);
}

export function ticketDeadline(value, generation) {
  exact(value, ["ticket", "expires_at", "opening_generation"], "invalid_response");
  return tokenDeadline(value, generation);
}

export function ticketResponse(response) {
  return response.status === 201 &&
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    response.headers.get("cache-control")?.toLowerCase().split(",").some((directive) => directive.trim() === "no-store");
}

export function validUpgrade(response, protocol) {
  const { headersDistinct: fields } = response;
  return fields["sec-websocket-protocol"]?.length === 1 &&
    fields["sec-websocket-protocol"][0] === protocol &&
    fields.upgrade?.length === 1 &&
    fields["sec-websocket-accept"]?.length === 1 &&
    !fields["sec-websocket-extensions"] &&
    response.headers.connection?.split(",").some((token) => token.trim().toLowerCase() === "upgrade");
}

/** Dials one fixed path on the verified bridge origin. Certificate checks stay
 * on, and the ticket travels only in the subprotocol header. */
export function dialBridge({ origin, path, protocol, trustedOrigin, ticket, deadline, maxPayload }) {
  const url = new URL(path, origin);
  url.protocol = "wss:";
  return new WebSocket(url, [protocol, "ticket." + ticket], {
    origin: trustedOrigin,
    followRedirects: false,
    perMessageDeflate: false,
    rejectUnauthorized: true,
    agent: false,
    handshakeTimeout: Math.max(1, deadline - Date.now()),
    closeTimeout: 1000,
    maxPayload,
    maxPendingAutoPongs: 128,
  });
}
