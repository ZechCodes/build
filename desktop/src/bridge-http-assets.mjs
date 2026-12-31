import { exact, fail, identifier } from "./bridge-http-contract.mjs";
import { abortable, networkOptions, transportError } from "./bridge-http-network.mjs";

const CHUNK_BYTES = 256 * 1024;
const MAX_NETWORK_CHUNK = 1024 * 1024;
const IDLE_MS = 30_000;
const MAX_ACTIVE = 8;
const MAX_PER_OPENING = 2;
const ETAG = /^"[0-9a-f]{64}"$/u;
const SPAN = /^bytes (\d+)-(\d+)\/(\d+)$/u;
const FILE_SCOPE = ["workspace_id", "project_id", "source_id", "source_path", "worktree_id", "run_id"];
const PASSIVE_MIME = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/bmp",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/flac", "audio/webm",
  "audio/ogg", "video/mp4", "video/webm", "video/quicktime",
]);

function selectorText(value) {
  if (typeof value !== "string" || !value || value.includes("\0")) fail("invalid_params");
}

function fileScope(locator) {
  const { workspace_id, project_id, source_id, source_path, worktree_id, run_id } = locator;
  if (workspace_id) return Boolean(source_id && !project_id && !run_id && !worktree_id && !source_path);
  if (source_id) return Boolean(project_id && !run_id && !worktree_id);
  if (source_path) return false;
  if (run_id) return !project_id && !worktree_id;
  return Boolean(project_id);
}

const SELECTORS = new Map([
  ["file", {
    required: ["path"], optional: FILE_SCOPE,
    check: (locator) => {
      if (!fileScope(locator)) fail("invalid_params");
    },
  }],
  ["task_attachment", { required: ["path", "task_id"], optional: [] }],
  ["thread_attachment", {
    required: ["path", "entity_id"], optional: ["agent_id", "conversation_id", "thread_id"],
  }],
  ["project_asset", {
    required: ["project_id", "asset_id"], optional: [],
    extra: ["version"], check: ({ version }) => {
      if (!Number.isSafeInteger(version) || version < 1) fail("invalid_params");
    },
  }],
]);

function encodeLocator(locator) {
  const selector = SELECTORS.get(locator?.kind);
  if (!selector) fail("invalid_params");
  const { required, optional, extra = [] } = selector;
  exact(locator, ["kind", ...required, ...optional, ...extra]);
  for (const field of required) selectorText(locator[field]);
  for (const field of optional) if (Object.hasOwn(locator, field)) selectorText(locator[field]);
  selector.check?.(locator);
  return Buffer.from(JSON.stringify(locator)).toString("base64url");
}

function rangeHeader(range) {
  exact(range, ["start", "end"]);
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || start < 0) fail("invalid_params");
  if (end === undefined) return `bytes=${start}-`;
  if (!Number.isSafeInteger(end) || end <= start) fail("invalid_params");
  return `bytes=${start}-${end - 1}`;
}

function assetHeaders(locator, options) {
  exact(options, ["range", "etag"]);
  const headers = { "X-Build-Asset": encodeLocator(locator) };
  if (options.range !== undefined) headers.Range = rangeHeader(options.range);
  if (options.etag !== undefined) {
    if (typeof options.etag !== "string" || !ETAG.test(options.etag)) fail("invalid_params");
    headers["If-Match"] = options.etag;
  }
  return headers;
}

function checkOffer(opening, kind) {
  const transport = opening?.transport;
  if (transport?.asset_stream?.version !== 1) fail("unsupported_operation");
  if (kind === "project_asset" && transport.library_asset_stream?.version !== 1)
    fail("unsupported_operation");
}

function checkSpan(value, length, range) {
  const [, start, end, size] = (SPAN.exec(value ?? "") ?? []).map(Number);
  if (![start, end, size].every(Number.isSafeInteger)) fail("protocol");
  if (start !== range.start || end !== Math.min(range.end ?? size, size) - 1 ||
      end - start + 1 !== length || length === 0) fail("protocol");
}

function describe(response, { range, etag }) {
  const { status, headers } = response;
  const version = headers.get("ETag");
  const lengthText = headers.get("Content-Length");
  const length = Number(lengthText);
  if (status !== (range ? 206 : 200) || !/^\d+$/u.test(lengthText ?? "") ||
      !Number.isSafeInteger(length) || !ETAG.test(version ?? "") || headers.has("Content-Encoding"))
    fail("protocol");
  if (etag && version !== etag) fail("asset_changed");
  const contentRange = headers.get("Content-Range");
  if (range) checkSpan(contentRange, length, range);
  const mime = headers.get("Content-Type");
  return {
    status, length,
    headers: {
      "Content-Length": lengthText, ETag: version,
      "Content-Type": PASSIVE_MIME.has(mime) ? mime : "application/octet-stream",
      ...(range && { "Content-Range": contentRange }),
    },
  };
}

const REFUSALS = new Map([
  [400, "invalid_params"], [401, "scope_ended"], [403, "asset_forbidden"],
  [404, "asset_not_found"], [412, "asset_changed"], [416, "range_not_satisfiable"],
  [429, "busy"], [503, "busy"],
]);

function refuse(status) {
  throw Object.assign(transportError(REFUSALS.get(status) ?? "protocol"), {
    status, retryable: status === 429 || status === 503,
  });
}

function cancelReader(read) {
  void read.reader?.cancel().catch(() => {});
}

export function createBridgeAssets({ fetch, handleFor, headers, hostedOrigin }) {
  const active = new Map();

  function drop(read) {
    if (active.get(read.id) === read) active.delete(read.id);
    clearTimeout(read.timer);
    if (read.finished) return;
    read.controller.abort();
    cancelReader(read);
  }

  function keepAlive(read) {
    clearTimeout(read.timer);
    read.timer = setTimeout(() => drop(read), IDLE_MS);
    read.timer.unref?.();
  }

  function check(read) {
    if (active.get(read.id) !== read) fail("canceled");
    const { opening } = handleFor(read.owner, read.handle.id);
    if (opening.opening_generation !== read.generation || opening.greeting.bridge_epoch !== read.epoch)
      fail("scope_ended");
    checkOffer(opening, read.kind);
  }

  async function responseFor(read, extra) {
    const { handle, controller } = read;
    const response = await fetch(`${handle.mint.origin}/v1/assets`, networkOptions({
      signal: controller.signal,
      headers: { ...headers(handle), ...extra, Accept: "*/*", "Accept-Encoding": "identity", Origin: hostedOrigin },
    }));
    read.reader = response.body?.getReader();
    if (controller.signal.aborted) cancelReader(read);
    return response;
  }

  async function next(read) {
    const part = await abortable(read.reader?.read(), read.controller.signal);
    check(read);
    return part ?? { done: true };
  }

  async function verifyEnd(read) {
    if (!(await next(read)).done) fail("protocol");
    read.finished = true;
    drop(read);
  }

  function translate(error) {
    if (error?.message?.startsWith("Bridge HTTP ")) throw error;
    fail("network");
  }

  function validate(owner, handleId, locator, options) {
    const extra = assetHeaders(locator, options);
    const handle = handleFor(owner, handleId);
    checkOffer(handle.opening, locator.kind);
    return { handle, extra };
  }

  async function open(owner, handleId, id, locator, options) {
    identifier(id);
    const { handle, extra } = validate(owner, handleId, locator, options);
    if (active.has(id)) fail("duplicate_request");
    if (active.size >= MAX_ACTIVE ||
        [...active.values()].filter((read) => read.handle === handle).length >= MAX_PER_OPENING)
      refuse(429);
    const read = {
      id, owner, handle, controller: new AbortController(), kind: locator.kind,
      generation: handle.opening.opening_generation, epoch: handle.opening.greeting.bridge_epoch,
    };
    active.set(id, read);
    keepAlive(read);
    try {
      const response = await abortable(responseFor(read, extra), read.controller.signal);
      check(read);
      if (!response.ok) refuse(response.status);
      const result = describe(response, options);
      read.remaining = result.length;
      if (read.remaining === 0) await verifyEnd(read);
      return result;
    } catch (error) {
      drop(read);
      translate(error);
    }
  }

  async function take(read) {
    if (!read.part) {
      const { done, value } = await next(read);
      if (done) fail("asset_incomplete");
      if (!value.byteLength || value.byteLength > Math.min(read.remaining, MAX_NETWORK_CHUNK)) fail("protocol");
      read.part = value;
    }
    const size = Math.min(read.part.byteLength, CHUNK_BYTES);
    const bytes = read.part.slice(0, size);
    read.part = read.part.byteLength > size ? read.part.subarray(size) : null;
    read.remaining -= size;
    const done = read.remaining === 0;
    if (done) await verifyEnd(read);
    return { bytes, done };
  }

  async function pull(owner, id) {
    identifier(id);
    const read = active.get(id);
    if (read?.owner !== owner) fail("invalid_handle");
    try {
      check(read);
      if (read.pulling || read.remaining === undefined) fail("busy");
      read.pulling = true;
      keepAlive(read);
      return await take(read);
    } catch (error) {
      drop(read);
      translate(error);
    } finally {
      read.pulling = false;
    }
  }

  return {
    open, pull, validate,
    close(owner, id) {
      identifier(id);
      const read = active.get(id);
      if (read?.owner === owner) drop(read);
    },
    clear(handle) {
      for (const read of active.values()) if (read.handle === handle) drop(read);
    },
  };
}
