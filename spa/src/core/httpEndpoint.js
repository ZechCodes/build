/** Display hint only. The hostname says nothing about who terminates HTTPS. */
export const isTailscaleHostname = (hostname) =>
  typeof hostname === "string" && /[^.]\.ts\.net$/i.test(hostname);

/** Display the host of an active endpoint without exposing any other URL parts. */
export function httpEndpointHostname(endpoint) {
  if (!endpoint) return null;
  try {
    return new URL(endpoint.includes("://") ? endpoint : `https://${endpoint}`).hostname || null;
  } catch {
    return null;
  }
}

// A stored URL is only a hint. Hosted discovery and every renewal establish
// authority separately; this function does no DNS lookup or network request.
export function canonicalBridgeOrigin(input) {
  if (typeof input !== "string" || input.length > 2048) throw invalidOrigin();
  const raw = input.trim();
  const match = /^https:\/\/([^/?#]+)\/?$/i.exec(raw);
  if (!match || /[\\@%\s]|:$/u.test(match[1])) throw invalidOrigin();
  let parsed;
  try { parsed = new URL(raw); } catch { throw invalidOrigin(); }
  if (parsed.hostname.endsWith(".") || parsed.port === "0") throw invalidOrigin();
  // WHATWG accepts octal/hexadecimal and shortened IPv4; never silently change
  // what the user entered into a different network authority.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) {
    const enteredHost = match[1].split(":")[0];
    if (enteredHost !== parsed.hostname) throw invalidOrigin();
  }
  return parsed.origin;
}

const invalidOrigin = () => Object.assign(new Error("Enter an HTTPS origin with no credentials, path, query or fragment."), {
  code: "invalid_origin", error_code: "invalid_origin", uncertain: false,
});

export function httpFailure(code, uncertain = false) {
  const messages = {
    discovery_failed: "Build could not verify this HTTPS address. Check the address and try again.",
    network: "Couldn’t reach or verify this address. Check network access and certificate trust.",
    authentication: "The account could not authorize HTTPS for this device.",
    sign_in: "Sign in to an account that can access this bridge.",
    wrong_bridge: "The saved HTTPS address answered as a different bridge.",
    network_permission: "Allow this site to access the saved address in your browser.",
    network_permission_denied: "Allow local network access for this site in your browser settings.",
    rate_limited: "HTTPS authorization is rate limited. Build will try again shortly.",
    protocol: "The bridge returned an invalid HTTP response.",
    scope_ended: "This bridge connection has ended.",
    opening_refused: "The HTTPS session needs fresh authorization.",
    stream_reset: "Live updates ended. Reconnecting and refreshing current state…",
    unsupported: "This bridge does not provide all required HTTP operations. Use WebRTC or update the bridge.",
    desktop_update_required: "Update the Build desktop app to use this HTTPS connection.",
    voice_unavailable: "Voice requires a supported HTTPS Opening on this device.",
    terminal_update_required: "Update the Build bridge or desktop app to use HTTPS terminals.",
    timeout: "The HTTPS bridge did not answer before the deadline.",
    network_error: "Could not reach the bridge or verify its HTTPS connection.",
    unauthorized: "The account could not authorize HTTPS for this device.",
    binding_mismatch: "This connection changed. Verify the HTTPS address and choose it again.",
    stale_owner: "This bridge connection belongs to a previous account session.",
    untrusted_caller: "This app cannot use the native bridge connection. Reload and sign in again.",
    invalid_handle: "This bridge connection has ended.",
    incompatible_transport: "This bridge does not support this app's required HTTPS operations.",
    unsupported_operation: "This bridge does not support the requested HTTPS operation.",
    invalid_manifest: "This app's HTTPS operation manifest is invalid. Reload the app.",
    invalid_origin: "Enter an HTTPS origin with no credentials, path, query or fragment.",
    busy: "The bridge is busy. Try again after its current requests finish.",
    canceled: "The bridge request was cancelled.",
    request_too_large: "The bridge request exceeds this operation's size limit.",
    response_too_large: "The bridge response exceeds this operation's size limit.",
  };
  return Object.assign(new Error(messages[code] || "The HTTPS bridge request failed."), {
    code, error_code: code, uncertain,
    ...(code === "rate_limited" && { retryAfterMs: 60_000 }),
  });
}
