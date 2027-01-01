// Settings are only sent on a live opening. Never persist or retry an edit:
// a disconnect might itself mean that disabling this route succeeded.
import { authorizeConnectionSetup } from "@build/secure-transport";
import { App } from "./appState.js";
import { knownDeviceContext } from "./core/deviceContexts.js";
import { boundedJson, jsonHeaders } from "./core/httpFetch.js";

const setupError = (code) => Object.assign(new Error("Direct HTTPS setup failed"), { code });

// The current page's connect-src excludes new registrations. An anonymous
// image can check reachability without authorizing discovery, sending Build
// credentials or widening that policy. Only try the signed draft's origin.
function browserCheck(origin, probe, signal) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || !/^[a-f0-9-]{36}$/.test(probe)) {
    throw setupError("unavailable");
  }
  const timeout = AbortSignal.timeout(5000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise(resolve => {
    const image = new Image();
    const finish = (ok) => {
      stop.removeEventListener("abort", cancel);
      image.onload = image.onerror = null;
      resolve(ok);
    };
    const cancel = () => {
      finish(false);
      image.src = "";
    };
    stop.throwIfAborted();
    stop.addEventListener("abort", cancel, { once: true });
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = origin + "/.well-known/build-bridge/check/" + probe;
  });
}

function requireSetupSupport(context) {
  if (context.adapter?.capabilities?.connections?.setup !== true) {
    throw setupError("unsupported");
  }
}

export async function directHttpsSetup(deviceId, request, { signal } = {}) {
  const epoch = App.accountEpoch;
  const row = () => App.devices.find(d => d.id === deviceId && d.approved !== false);
  const { pairing_generation: generation, transport_public_key_b64: transportKey } = row() || {};
  const context = knownDeviceContext(deviceId);
  const call = context?.call;
  const check = () => {
    signal?.throwIfAborted();
    const current = row() || {};
    if (!call || call !== context.call || epoch !== App.accountEpoch || !generation || !transportKey
        || generation !== current.pairing_generation || transportKey !== current.transport_public_key_b64) {
      throw setupError("disconnected");
    }
    requireSetupSupport(context);
  };
  const send = async params => {
    check();
    const result = await call("connections.setup", params, {signal, timeoutMs: 5000}).catch(error => {
      check();
      throw setupError(error?.code === "timeout" ? "timeout" : "unavailable");
    });
    check();
    return result;
  };
  const approve = async digest => {
    check();
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/connection-setup`, {
      method: "POST", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: jsonHeaders,
      body: JSON.stringify({ pairing_generation: generation, digest }),
    }).catch(() => {
      check();
      throw setupError(timeout.aborted ? "timeout" : "unavailable");
    });
    if (!response.ok) throw setupError([401, 403].includes(response.status) ? "ownership" : "unavailable");
    return boundedJson(response, 1024);
  };
  const { nonce } = await send({phase:"challenge"});
  const proof = await authorizeConnectionSetup({deviceId, generation, transportKey, nonce, request, approve});
  try {
    let result = await send({phase:"submit", nonce, sealed:proof.sealed});
    const deadline = performance.now() + (request.action === "tailscale" ? 24000 : 12000);
    while (result.pending && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      result = await send({phase:"poll", nonce});
    }
    if (result.pending) throw setupError("timeout");
    const reply = proof.open(result.sealed);
    if (request.action !== "test" || request.diagnostics !== true || reply.ok !== true) return reply;
    const browser = await browserCheck(request.origin, reply.probe, signal);
    check();
    return { ok: true, browser };
  } finally {
    proof.dispose();
  }
}
