// Settings are only sent on a live opening. Never persist or retry an edit:
// a disconnect might itself mean that disabling this route succeeded.
import { authorizeConnectionSetup } from "@build/secure-transport";
import { App } from "./appState.js";
import { knownDeviceContext } from "./core/deviceContexts.js";
import { boundedJson, jsonHeaders } from "./core/httpFetch.js";

function requireSetupSupport(context) {
  if (context.adapter?.capabilities?.connections?.setup !== true) {
    throw new Error("This bridge hasn’t advertised Direct HTTPS setup.");
  }
}

export async function directHttpsSetup(deviceId, request, { signal } = {}) {
  const epoch = App.accountEpoch;
  const row = () => App.devices.find(d => d.id === deviceId && d.approved !== false);
  const { pairing_generation: generation, transport_public_key_b64: transportKey } = row() || {};
  const context = knownDeviceContext(deviceId);
  const call = context.call;
  const check = () => {
    signal?.throwIfAborted();
    requireSetupSupport(context);
    const current = row() || {};
    if (!call || call !== context.call || epoch !== App.accountEpoch || !generation || !transportKey
        || generation !== current.pairing_generation || transportKey !== current.transport_public_key_b64) {
      throw new Error("Connect to this device before changing HTTPS settings.");
    }
  };
  const send = async params => {
    check();
    const result = await call("connections.setup", params, {signal, timeoutMs: 5000});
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
    });
    if (!response.ok) throw new Error("Could not confirm device ownership.");
    return boundedJson(response, 1024);
  };
  const { nonce } = await send({phase:"challenge"});
  const proof = await authorizeConnectionSetup({deviceId, generation, transportKey, nonce, request, approve});
  try {
    let result = await send({phase:"submit", nonce, sealed:proof.sealed});
    const deadline = performance.now() + 12000;
    while (result.pending && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      result = await send({phase:"poll", nonce});
    }
    return proof.open(result.sealed);
  } finally {
    proof.dispose();
  }
}
