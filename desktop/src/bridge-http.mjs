import { createBridgeAssetSaves } from "./bridge-http-asset-save.mjs";
import { createBridgeAssets } from "./bridge-http-assets.mjs";
import { createWireBudget } from "./bridge-http-budget.mjs";
import { createBridgeEventStreams } from "./bridge-http-events.mjs";
import { createBridgeTerminals, terminalMode } from "./bridge-http-terminal.mjs";
import { createBridgeVoice } from "./bridge-http-voice.mjs";
import { createCredentialRenewal } from "./bridge-http-renewal.mjs";
import { randomUUID } from "node:crypto";
import {
  canonicalOrigin,
  jsonRequest,
  MAX_JSON_BYTES,
} from "./bridge-http-network.mjs";
import {
  HOSTED_ORIGIN,
  fail,
  exact,
  identifier,
  segment,
  verifiedMint,
  requestOptions,
  buildRoute,
  compatibleTransport,
} from "./bridge-http-contract.mjs";

function checkedFetch(fetch, validateResponse) {
  if (!validateResponse) return fetch;
  return async (url, options) => {
    const response = await fetch(url, options);
    if (response.ok && !validateResponse(response)) {
      void response.body?.cancel();
      fail("invalid_response");
    }
    return response;
  };
}

// Only main constructs owners, chooses the manifest and supplies authenticated
// account state. No renderer-controlled callback can create verified authority.
export function createBridgeHttp({
  fetch = globalThis.fetch,
  getAuth,
  isOwnerCurrent,
  send,
  manifest,
  hostedOrigin = HOSTED_ORIGIN,
  chooseAssetDestination,
}) {
  hostedOrigin = canonicalOrigin(hostedOrigin);
  const handles = new Map();
  const pending = new Map();

  let epoch = 0;
  const budget = createWireBudget();
  // Whether the server may hold a bridge sign-in under the app's tokens.
  let used = false;

  function capture(owner) {
    const auth = getAuth();
    if (!auth?.accessToken || !isOwnerCurrent(owner)) fail("stale_owner");
    return { owner, generation: auth.generation, epoch };
  }
  function currentAuthority(binding) {
    const auth = getAuth();
    return (
      binding.epoch === epoch &&
      binding.generation === auth?.generation &&
      Boolean(auth?.accessToken) &&
      isOwnerCurrent(binding.owner)
    );
  }
  function check(binding) {
    if (!currentAuthority(binding)) fail("stale_owner");
    if (binding.controller?.signal.aborted) fail("canceled");
    const handle = binding.handle || binding;
    // Before opening, the bearer must be live. Only the bridge can keep an
    // established Opening alive past that expiry with successive short grants.
    if (performance.now() >= (handle.deadline ?? handle.tokenDeadline ?? Infinity)) {
      retire(handle);
      fail("unauthorized");
    }
  }
  function handleFor(owner, id) {
    const handle = handles.get(id);
    if (!handle || handle.owner !== owner) fail("invalid_handle");
    check(handle);
    if (!handle.opening && handle.mint.expires_at * 1000 <= Date.now()) {
      retire(handle);
      fail("unauthorized");
    }
    return handle;
  }
  async function tracked(
    binding,
    callback,
    requestId = randomUUID(),
    allowance,
  ) {
    check(binding);
    if (
      pending.size >= 64 ||
      [...pending.values()].filter((value) => value.handle === binding)
        .length >= 32
    )
      fail("busy");
    const key = `${binding.owner.id ?? ""}:${requestId}`;
    if (pending.has(key)) fail("duplicate_request");
    const release = budget.reserve(allowance);
    const operation = {
      ...binding,
      handle: binding,
      requestId,
      controller: new AbortController(),
    };
    pending.set(key, operation);

    try {
      const result = await callback(operation.controller.signal);
      check(operation);
      return result;
    } finally {
      release();
      if (pending.get(key) === operation) pending.delete(key);
    }
  }
  const hostedAs = (accessToken, path, options) =>
    jsonRequest(fetch, `${hostedOrigin}${path}`, {
      method: "POST",
      maxBytes: 1024,
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(options.signingOut ? { "X-Build-Sign-Out": "1" } : {}),
      },
    });
  const hosted = (path, body, binding, { accessToken, timeoutMs }) =>
    tracked(binding, (signal) => {
      used = true;
      return hostedAs(accessToken, path, {
        body,
        signal,
        timeoutMs,
        maxBytes: 32 * 1024,
      }).catch((error) => {
        if (error.status === 429) fail("rate_limited");
        throw error;
      });
    });
  const headers = (handle) => ({
    Authorization: `Bearer ${handle.mint.access_token}`,
    ...(handle.opening ? { "X-Build-Session": handle.opening.session_id } : {}),
  });
  const assets = createBridgeAssets({ fetch, handleFor, headers, hostedOrigin });
  const assetSaves = createBridgeAssetSaves({ assets, handleFor, chooseDestination: chooseAssetDestination });
  const events = createBridgeEventStreams({
    fetch,
    check,
    headers,
    send,
    device,
    handleFor,
    retire,
  });
  const terminals = createBridgeTerminals({
    handleFor,
    check,
    device,
    hostedOrigin,
  });
  const voices = createBridgeVoice({ handleFor, check, device, hostedOrigin });
  const renewCredential = createCredentialRenewal({
    hosted,
    hostedAs,
    getAuth,
    isActive: (handle) => handles.has(handle.id),
    hostedOrigin,
  });
  async function device(handle, path, options = {}) {
    const requestFetch = checkedFetch(fetch, options.validateResponse);
    try {
      return await tracked(
        handle,
        (signal) =>
          jsonRequest(requestFetch, `${handle.mint.origin}${path}`, {
            ...options,
            signal: options.signal
              ? AbortSignal.any([signal, options.signal])
              : signal,
            headers: { ...headers(handle), ...options.headers },
          }),
        options.requestId,
        {
          requestMax: options.maxBody ?? MAX_JSON_BYTES,
          responseMax: options.maxBytes ?? MAX_JSON_BYTES,
          opening: handle,
          family: handle.mint.family_id,
        },
      );
    } catch (error) {
      if (error.code === "unauthorized" && !options.preserveHandleOnUnauthorized)
        retire(handle);
      throw error;
    }
  }
  function metadata(handle) {
    const mint = handle.mint;
    return {
      handle: handle.id,
      deviceId: mint.device_id,
      origin: mint.origin,
      endpointEpoch: mint.endpoint_epoch,
      ...(mint.option_id && { optionId: mint.option_id }),
      familyId: mint.family_id,
      ...(mint.fingerprint && { fingerprint: mint.fingerprint }),
    };
  }
  function adopt(binding, mint) {
    check(binding);
    if (
      [...handles.values()].filter((value) => value.owner === binding.owner)
        .length >= 16
    )
      fail("busy");
    const handle = { ...binding, id: randomUUID(), mint, streams: new Set() };
    handle.tokenDeadline =
      performance.now() + mint.expires_at * 1000 - Date.now();
    handles.set(handle.id, handle);
    handle.expiry = setTimeout(
      () => retire(handle),
      Math.max(0, mint.expires_at * 1000 - Date.now()),
    );
    handle.expiry.unref?.();
    return metadata(handle);
  }
  async function discover(owner, input, expected = {}, selection = {}) {
    const binding = capture(owner);
    // One token throughout: the server ties the answer to the challenge's.
    const { accessToken } = getAuth();
    const origin = canonicalOrigin(input);
    const challenge = await hosted(
      expected.device_id ? `/api/devices/${segment(expected.device_id)}/http-discovery` : "/api/bridge-discovery/challenges",
      { origin, ...selection },
      binding,
      { accessToken },
    );
    if (selection.option_id) {
      if (challenge.origin !== origin) fail("binding_mismatch");
      for (const [key, value] of Object.entries(selection)) {
        if (challenge[key] !== value) fail("binding_mismatch");
      }
    }
    identifier(challenge.challenge_id, "invalid_response");
    if (expected.device_id && challenge.device_id !== expected.device_id) fail("wrong_bridge");
    if (
      challenge.issuer !== hostedOrigin ||
      typeof challenge.nonce !== "string" ||
      challenge.nonce.length < 32 ||
      challenge.nonce.length > 128 ||
      challenge.expires_at * 1000 <= Date.now()
    )
      fail("invalid_response");
    const proof = await tracked(binding, (signal) =>
      jsonRequest(fetch, `${origin}/.well-known/build-bridge`, {
        method: "POST",
        body: { challenge_id: challenge.challenge_id, nonce: challenge.nonce },
        signal,
        maxBytes: 16 * 1024,
        timeoutMs: 5000,
      }),
    );
    if (typeof proof.proof !== "string" || proof.proof.length > 16000)
      fail("invalid_response");
    const result = await hosted(
      "/api/bridge-discovery/complete",
      { challenge_id: challenge.challenge_id, proof: proof.proof },
      binding,
      { accessToken },
    ).catch((error) => {
      if (expected.device_id && error.status === 409) fail("wrong_bridge");
      if (
        error.code === "unauthorized" ||
        (error.code === "http_error" && [401, 403].includes(error.status))
      )
        fail("discovery_failed");
      throw error;
    });
    return adopt(binding, verifiedMint(result, { origin, ...expected }, hostedOrigin));
  }
  function discoverSaved(owner, origin, identity) {
    exact(identity, ["deviceId", "fingerprint", "optionId", "endpointEpoch", "pairingGeneration"]);
    const expected = { device_id: identifier(identity.deviceId) };
    if (identity.fingerprint !== undefined) expected.fingerprint = identifier(identity.fingerprint);
    if (identity.optionId === undefined) return discover(owner, origin, expected);
    const selection = {
      option_id: identifier(identity.optionId),
      endpoint_epoch: identifier(identity.endpointEpoch),
      pairing_generation: identifier(identity.pairingGeneration),
    };
    expected.endpoint_epoch = selection.endpoint_epoch;
    if (selection.option_id !== "legacy") expected.option_id = selection.option_id;
    return discover(owner, origin, expected, selection);
  }
  async function resume(owner, hint) {
    exact(hint, ["deviceId", "origin", "endpointEpoch", "familyId", "fingerprint", "optionId"]);
    const binding = capture(owner);
    const expected = {
      device_id: identifier(hint.deviceId),
      family_id: identifier(hint.familyId),
      endpoint_epoch: identifier(hint.endpointEpoch),
    };
    if (hint.optionId !== undefined && hint.optionId !== "legacy") expected.option_id = identifier(hint.optionId);
    if (hint.origin !== undefined)
      expected.origin = canonicalOrigin(hint.origin);
    if (hint.fingerprint !== undefined)
      expected.fingerprint = identifier(hint.fingerprint);
    const result = await hosted(
      `/api/devices/${segment(hint.deviceId)}/http-credentials`,
      { family_id: hint.familyId, endpoint_epoch: hint.endpointEpoch, ...(expected.option_id && { option_id: expected.option_id }) },
      binding,
      { accessToken: getAuth().accessToken },
    );
    return adopt(binding, verifiedMint(result, expected, hostedOrigin));
  }
  function installOpening(handle, opening, start, previous) {
    compatibleTransport(manifest, opening.transport);
    identifier(opening.greeting?.bridge_epoch, "invalid_response");
    identifier(opening.session_id, "invalid_response");
    identifier(opening.opening_generation, "invalid_response");
    if (
      previous &&
      (opening.session_id !== previous.session_id ||
        opening.opening_generation !== previous.opening_generation)
    )
      fail("binding_mismatch");
    const deadline = Math.min(
      Date.parse(opening.grant_expires_at),
      previous ? Infinity : handle.mint.expires_at * 1000,
      Date.now() + Math.max(0, 30000 - (performance.now() - start)),
    );
    if (!Number.isFinite(deadline) || deadline <= Date.now())
      fail("invalid_response");
    clearTimeout(handle.expiry);
    clearTimeout(handle.hard);
    clearTimeout(handle.refresh);
    handle.opening = opening;
    handle.deadline = performance.now() + deadline - Date.now();
    handle.terminalRenewing = false;
    if (previous && handle.terminal && terminalBindingChanged(previous, opening))
      terminals.clear(handle, "terminal_binding_changed", true);
    if (previous) voices.renewed(handle, previous, opening);
    handle.hard = setTimeout(() => retire(handle), deadline - Date.now());
    handle.hard.unref?.();
    handle.refresh = setTimeout(
      () => void renew(handle).catch(() => retire(handle)),
      Math.max(0, deadline - Date.now() - 10000 - Math.random() * 2000),
    );
    handle.refresh.unref?.();
    return opening;
  }
  async function open(owner, id, apiRange) {
    const handle = handleFor(owner, id);
    if (typeof apiRange !== "string" || apiRange.length > 128 || !apiRange)
      fail("invalid_params");
    if (handle.opening || handle.openingPending) fail("already_open");
    handle.openingPending = true;
    try {
      const start = performance.now();
      return installOpening(
        handle,
        await device(handle, "/v1/sessions", {
          method: "POST",
          body: { api_range: apiRange },
        }),
        start,
      );
    } finally {
      handle.openingPending = false;
    }
  }
  async function patchOpening(handle, mint) {
    const previous = handle.opening;
    const start = performance.now();
    const opening = await device(handle, `/v1/sessions/${segment(previous.session_id)}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${mint.access_token}` },
      preserveErrorCode: true,
    });
    installOpening(handle, opening, start, previous);
  }
  async function renew(handle) {
    check(handle);
    const current = handle.mint;
    const next = current.expires_at * 1000 - Date.now() < 60000
      ? await renewCredential(handle) : current;
    const rotating = next.access_token !== current.access_token;
    handle.terminalRenewing = rotating;
    try {
      await patchOpening(handle, next);
    } catch (error) {
      // The issuer may go away between mint and verification. Only the
      // predecessor has already been verified on this exact Opening.
      if (rotating && error.status === 503 && error.code === "unavailable")
        return patchOpening(handle, current);
      throw error;
    }
    handle.mint = next;
    if (rotating) terminals.clear(handle, "terminal_credentials_rotated", true);
  }
  async function request(owner, id, operationId, params = {}, options = {}) {
    const handle = handleFor(owner, id);
    if (!handle.opening) fail("not_open");
    if (!handle.opening.transport.operation_ids.includes(operationId))
      fail("unsupported_operation");
    const route = buildRoute(manifest, operationId, params);
    const extra = requestOptions(options);
    if (route.ifNoneMatch) extra["If-None-Match"] = route.ifNoneMatch;
    if (route.dynamicModels) {
      const capabilities = handle.opening.greeting?.capabilities;
      if (!Array.isArray(capabilities) || !capabilities.includes("models.dynamicCatalog"))
        fail("unsupported_operation");
      extra.Accept = "application/json; build-model-catalog=dynamic";
    }
    Object.assign(extra, events.requestHeader(handle, route.requiresEvents));
    let dispatched = false;
    try {
      return await device(handle, route.path, {
        ...route,
        headers: extra,
        requestId: options.requestId,
        apiEnvelope: true,
        onDispatch: () => {
          dispatched = true;
        },
      });
    } catch (error) {
      if (dispatched) error.uncertain = true;
      throw error;
    }
  }
  function cancel(owner, requestId) {
    identifier(requestId);
    for (const operation of pending.values())
      if (operation.owner === owner && operation.requestId === requestId)
        operation.controller.abort();
  }
  function retire(handle) {
    if (!handles.delete(handle.id)) return;
    clearTimeout(handle.hard);
    clearTimeout(handle.refresh);
    clearTimeout(handle.expiry);
    assetSaves.clear(handle);
    assets.clear(handle);
    terminals.clear(handle);
    voices.clear(handle);
    events.clear(handle, "credentials_closed");
    for (const operation of pending.values())
      if (operation.handle === handle) operation.controller.abort();
    handle.mint.access_token = "";
  }
  async function close(owner, id) {
    const handle = handleFor(owner, id);
    const session = handle.opening?.session_id;
    const authHeaders = headers(handle);
    retire(handle);
    if (session)
      await jsonRequest(
        fetch,
        `${handle.mint.origin}/v1/sessions/${segment(session)}`,
        { method: "DELETE", headers: authHeaders, timeoutMs: 5000 },
      );
  }
  /** Ends every bridge sign-in the server holds, or is about to create,
   * under these access tokens. */
  async function revoke(accessTokens, { signingOut = false } = {}) {
    clear();
    // The renderer can mint TURN credentials without ever using this HTTP bridge.
    if (!used && !signingOut) return { failed: 0 };
    used = false;
    const results = await Promise.allSettled(
      accessTokens.map((accessToken) =>
        hostedAs(accessToken, "/api/bridge-http/logout", {
          signingOut,
          body: {},
          timeoutMs: 2000,
        }),
      ),
    );
    return {
      failed: results.filter((result) => result.status === "rejected").length,
    };
  }
  function clear(owner) {
    if (!owner) epoch++;
    for (const handle of handles.values())
      if (!owner || handle.owner === owner) retire(handle);
    for (const operation of pending.values())
      if (!owner || operation.owner === owner) operation.controller.abort();
  }
  return {
    discover,
    discoverSaved,
    resume,
    open,
    request,
    assetOpen: assets.open,
    assetRead: assets.pull,
    assetSave: assetSaves.save,
    assetClose(owner, id) {
      assets.close(owner, id);
      assetSaves.cancel(owner, id);
    },
    subscribe: events.subscribe,
    ack: events.ack,
    unsubscribe: events.unsubscribe,
    terminalOpen: terminals.open,
    terminalCall: terminals.call,
    terminalDetach: terminals.detach,
    terminalClose: terminals.close,
    voiceOpen: voices.open,
    voiceSend: voices.send,
    voiceConsume: voices.consume,
    voiceClose: voices.close,
    cancel,
    close,
    clear,
    revoke,
  };
}

function terminalBindingChanged(previous, opening) {
  return (
    previous.greeting.bridge_epoch !== opening.greeting.bridge_epoch ||
    terminalMode(opening) !== "wss"
  );
}
