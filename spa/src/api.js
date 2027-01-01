// Same-origin API calls use the Skrift session. Task data travels over the
// authenticated bridge connection.

import { captureTurnNotice } from "./core/turnNotice.js";

function rtcMintUrl(path, deviceId) {
  return deviceId ? `${path}?device_id=${encodeURIComponent(deviceId)}` : path;
}

export async function fetchGatewayToken(deviceId) {
  const response = await fetch(rtcMintUrl("/api/gateway-token", deviceId), { method: "POST" });
  if (!response.ok) throw Object.assign(new Error("could not mint a gateway token"), { status: response.status });
  return (await response.json()).token;
}

export async function fetchDevices({ includeTransportPolicy = false } = {}) {
  const response = await fetch("/api/devices");
  if (!response.ok) throw new Error("could not read devices");
  const body = await response.json();
  if (!Array.isArray(body.devices)) throw new Error("invalid devices response");
  return includeTransportPolicy ? body : body.devices;
}

export async function lookupDevice(code) {
  const response = await fetch("/api/devices/lookup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!response.ok) throw new Error("no pending device for that code");
  return response.json();
}

export async function approveDevice(code) {
  const response = await fetch("/api/devices/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!response.ok) throw new Error(await refusalDetail(response, "approve failed"));
}

/** Where to get the bridge: the install one-liner and one link per platform.
 *  Every URL in it is the api's, so a dev stack answers with its own origin and
 *  the client never carries a hardcoded release address. */
export async function fetchDownloads() {
  const response = await fetch("/app/downloads");
  if (!response.ok) throw new Error(await refusalDetail(response, "downloads are not available"));
  return response.json();
}

/** Compatibility entry point for hosts that request the public install line. */
export async function mintInstallCommand() {
  return fetchDownloads();
}

/** The sentence the api refused with, when it gave one — the device cap says
 *  what to do about itself — else `fallback`. */
async function refusalDetail(response, fallback) {
  try {
    const detail = (await response.json())?.detail;
    return typeof detail === "string" && detail ? detail : fallback;
  } catch {
    return fallback;
  }
}

export async function revokeDevice(deviceId) {
  const response = await fetch(`/api/devices/${deviceId}/revoke`, { method: "POST" });
  if (!response.ok) throw new Error("revoke failed");
}

export async function renameDevice(deviceId, name) {
  const response = await fetch(`/api/devices/${deviceId}/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(await refusalDetail(response, "name could not be saved"));
  return response.json();
}

export async function setupHostedTunnel(deviceId, revision) {
  const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/hosted-tunnel/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision }),
  });
  if (!response.ok) throw Object.assign(new Error("tunnel setup refused"), { status: response.status });
  return response.json();
}

// An intermediary can return its own login page or deny a request.
// Only the mint endpoint marks a refusal of this sign-in.
function issuerRefused(response, negotiated) {
  return negotiated && [401, 403].includes(response.status) && !response.redirected
    && response.headers?.get("X-Build-RTC-Access") === "refused";
}

export async function fetchIceServers(deviceId, { turnRenewal = false, signal } = {}) {
  const showNotice = captureTurnNotice();
  const path = rtcMintUrl("/api/rtc/ice-servers", deviceId);
  const negotiate = Boolean(turnRenewal && deviceId);
  const response = await fetch(negotiate ? path + "&turn_renewal=1" : path, { method: "POST", signal });
  if (!response.ok) {
    const rtcAccessRefused = issuerRefused(response, negotiate);
    throw Object.assign(new Error("could not mint ICE servers"), { status: response.status, rtcAccessRefused });
  }
  const grant = await response.json();
  signal?.throwIfAborted();
  showNotice(grant.turn_notice);
  // The renewal client validates the pair. Never downgrade a malformed
  // negotiated response to a legacy list that would skip that check.
  if (negotiate && (Object.hasOwn(grant, "rtc_session_id") || Object.hasOwn(grant, "turn_ttl_s"))) return grant;
  return grant.iceServers;
}

export async function fetchVapidPublicKey() {
  const response = await fetch("/api/push/vapid-public-key");
  if (!response.ok) throw new Error("push notifications are not configured on the server");
  return (await response.json()).public_key;
}

export async function subscribePush(subscription) {
  const response = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(subscription),
  });
  if (!response.ok) throw new Error("could not store the push subscription");
}

export async function unsubscribePush(endpoint) {
  const response = await fetch("/api/push/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint }),
  });
  if (!response.ok) throw new Error("could not remove the push subscription");
}

/** Account usage is optional on older issuers. A refusal also retires any
 * snapshot, whereas a network failure can leave a dated estimate in place. */
export async function fetchAccountUsage() {
  const response = await fetch("/api/usage");
  if ([401, 403, 404].includes(response.status)) return null;
  if (!response.ok) throw new Error("could not read account usage");
  const usage = await response.json();
  if (!usage?.plan || !usage.turn || !usage.tunnels || !Array.isArray(usage.history)) {
    throw new Error("invalid account usage");
  }
  return usage;
}
