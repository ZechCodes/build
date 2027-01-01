// Only issuer registrations can offer Direct HTTPS. A saved URL, certificate,
// or local network address says nothing about where TLS actually terminates.
const optionId = /^(?:legacy|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const validId = (value) => typeof value === "string" && optionId.test(value);

export function sourceFor(id) {
  if (typeof id !== "string") return null;
  const [source, ...parts] = id.split("-");
  if (["direct", "personal"].includes(source) && validId(parts.join("-"))) return source;
  return id;
}

function eligible(device) {
  return Array.isArray(device?.http_endpoints) && /^[a-f0-9]{64}$/.test(device.pairing_generation)
    && !!device.transport_public_key_b64 && !!device.fingerprint;
}

function isBlockedByPolicy(origin) {
  return origin.startsWith("https://[") && !globalThis.window?.buildBridgeHttp
    && /(?:Chromium|Chrome)\//.test(globalThis.navigator?.userAgent);
}

function conflicts(row, origin, projected, rows) {
  // The original slot can be projected twice for old and new clients.
  if (origin === projected?.origin && (projected.source === "hosted" || row.option_id !== "legacy")) return true;
  return rows.some((other) => other !== row && other?.origin === origin);
}

function registrationError(row, origin, projected, rows) {
  if (!origin) return "invalid_origin";
  if (isBlockedByPolicy(origin)) return "ipv6_literal";
  if (row.enabled !== true) return "route_unavailable";
  if (row.assignment_revision != null) return "invalid_assignment";
  if (typeof row.endpoint_epoch !== "string" || !/^[!-~]{1,128}$/.test(row.endpoint_epoch)) return "setup_pending";
  if (conflicts(row, origin, projected, rows)) return "collision";
  return undefined;
}

function candidate(row) {
  if (!validId(row?.option_id)) return false;
  if (row.termination === "direct") return true;
  // The old projection still owns the original personal and hosted slots.
  return row.termination === "unknown" && row.option_id !== "legacy";
}

export function registeredOffers(device, projected, canonicalOrigin, offer) {
  if (!eligible(device) || device.http_endpoints.length > 17) return [];
  const rows = device.http_endpoints;
  return rows.filter(candidate).flatMap((row) => {
    const optionId = row.option_id;
    if (rows.filter((other) => other?.option_id === optionId).length !== 1) return [];
    const source = row.termination === "direct" ? "direct" : "personal";
    const origin = canonicalOrigin(row.origin);
    const reason = registrationError(row, origin, projected, rows);
    return [offer(source, {
      id: source + "-" + optionId, optionId, origin,
      endpointEpoch: row.endpoint_epoch, pairingGeneration: device.pairing_generation,
    }, reason)];
  });
}

export function optionBinding(option) {
  if (!option.optionId) return {};
  const { optionId, endpointEpoch, pairingGeneration } = option;
  return { optionId, endpointEpoch, pairingGeneration };
}
