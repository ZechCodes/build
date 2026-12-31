import { httpFailure } from "./httpEndpoint.js";

const METHODS = ["assetOpen", "assetRead", "assetClose", "assetSave"];

function assetValue(result) {
  if (result?.ok === true) return result.value;
  const { code, status, retryable } = result?.error ?? {};
  throw Object.assign(httpFailure(code ?? "protocol"), {
    ...(status && { httpStatus: status, bridgeRefusal: true }),
    ...(retryable && { retryable: true }),
  });
}

function pullStream({ pull, settle, cancel }) {
  return new ReadableStream({
    async pull(controller) {
      try {
        const { bytes, done } = await pull();
        controller.enqueue(bytes);
        if (done) { settle(); controller.close(); }
      } catch (error) {
        cancel();
        controller.error(error);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
}

export function createDesktopAssetAccess({ api, identity, current, quiet }) {
  if (api.assetStream !== 1 || !METHODS.every((method) => typeof api[method] === "function")) return null;

  function operation(signal) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const settle = () => signal.removeEventListener("abort", cancel);
    let cancelled = false;
    function cancel() {
      if (cancelled) return;
      cancelled = true;
      settle();
      quiet("assetClose", id);
    }
    async function invoke(method, ...args) {
      signal.throwIfAborted();
      if (cancelled || !current()) throw httpFailure("scope_ended");
      const value = assetValue(await api[method](...args));
      signal.throwIfAborted();
      if (cancelled || !current()) throw httpFailure("scope_ended");
      return value;
    }
    signal.addEventListener("abort", cancel, { once: true });
    return { id, invoke, settle, cancel };
  }

  return {
    async fetchAsset(_opening, _headers, signal, { locator, range, etag }) {
      const { id, invoke, settle, cancel } = operation(signal);
      try {
        const options = { ...(range && { range }), ...(etag && { etag }) };
        const { status, headers, length } = await invoke("assetOpen", identity.handle, id, locator, options);
        if (length === 0) { settle(); return new Response(null, { status, headers }); }
        const stream = pullStream({ pull: () => invoke("assetRead", id), settle, cancel });
        return new Response(stream, { status, headers });
      } catch (error) {
        cancel();
        throw error;
      }
    },
    async saveAsset(locator, { signal, ...options }) {
      const { id, invoke, settle } = operation(signal);
      try { return await invoke("assetSave", identity.handle, id, locator, options); }
      finally { settle(); }
    },
  };
}
