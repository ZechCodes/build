import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { deliverySequence, exact, fail, identifier, nativeHandle, plainObject } from "./bridge-http-contract.mjs";
import { boundedJson, transportError } from "./bridge-http-network.mjs";
import { dialBridge, ticketDeadline, ticketResponse, tokenDeadline, validUpgrade } from "./bridge-http-websocket.mjs";

const PROTOCOL = "build.voice.v1";
const VOICE = "voice.duplex.v1";
const SERVICE_LIST = "voice.services.list";
const SERVICES = "voice.services.v1";
const DEBUG = "voice.debug.v1";
const SERVICE_LIST_OPERATION = "voice_services_list";
const TOOLS = "voice.tools.v1";
const ANNOUNCEMENTS = "voice.announcements.v1";
const CONTEXT = "voice.context.v1";
const NOTICES = "voice.notices.v1";
const CLOCK = "voice.clock.v1";
const APPROVALS = "voice.approvals.v1";
const SERVICE_OPTIONS = "voice.service_options.v1";
// The bridge's close code when another device takes the session over.
const TAKEN_OVER_CLOSE = 4001;
const FRAME_BYTES = 16 * 1024;
const REQUEST_BYTES = 12 * 1024;
const RESPONSE_BYTES = 1024;
const TICKET_TIMEOUT_MS = 5000;
// The bridge waits as long for this end (`LONGEST_STALL`). What it sent meanwhile
// can arrive at once.
const STALL_MS = 8000;
const MAX_UNREAD_FRAMES = 128;
const MAX_UNREAD_BYTES = 512 * 1024;

// The page gets one of these codes and nothing else about a failure.
const TICKET_REFUSALS = new Map([
  [401, "authentication"], [403, "voice_forbidden"], [429, "busy"], [503, "busy"],
]);
const CONFLICTS = new Set(["busy", "destination_changed", "service_gone", "service_incompatible",
  "model_not_ready", "provider_unavailable", "takeover_stale"]);
const FAILURES = new Map([
  ...["authentication", "voice_forbidden", "voice_unavailable", "busy", "protocol", "slow_peer",
    "connection_lost", "scope_ended", "takeover_available", "duplicate_request", "voice_start_failed", ...CONFLICTS].map((code) => [code, code]),
  ["unauthorized", "authentication"],
  ["network_error", "connection_lost"], ["timeout", "connection_lost"],
  ["canceled", "scope_ended"], ["stale_owner", "scope_ended"], ["invalid_handle", "scope_ended"],
]);

function voiceFailure(error) {
  const failure = transportError(FAILURES.get(error?.code) ?? "protocol");
  if (error?.takeover) failure.takeover = error.takeover;
  return failure;
}

/** Everything that must stay the same for a renewed Opening to keep voice. */
function voiceBinding({ transport, greeting }, bound = false) {
  const { version, protocol } = transport.voice_websocket ?? {};
  const { adapter, model, controls } = greeting.voice ?? {};
  const capabilities = Array.isArray(greeting.capabilities) ? greeting.capabilities : [];
  const legacy = capabilities.includes(VOICE) && typeof adapter === "string" && typeof model === "string";
  const services = capabilities.includes(SERVICES) && capabilities.includes(SERVICE_LIST)
    && transport.operation_ids?.includes(SERVICE_LIST_OPERATION);
  return {
    offered: version === 1 && protocol === PROTOCOL && (bound ? services : legacy),
    debug: bound && services && capabilities.includes(DEBUG),
    identity: JSON.stringify([
      greeting.bridge_epoch, version, protocol, Boolean(services), ...(bound ? [] : [legacy, adapter, model, controls]),
      ...[TOOLS, ANNOUNCEMENTS, CONTEXT, NOTICES, CLOCK, APPROVALS, SERVICE_OPTIONS, DEBUG].map((capability) => capabilities.includes(capability)),
    ]),
  };
}

async function readConflict(response, signal) {
  const body = await boundedJson(response, RESPONSE_BYTES, signal).catch(() => null);
  if (body?.error_code === "takeover_available")
    throw Object.assign(transportError("takeover_available"), { offer: body });
  const code = body?.error_code;
  throw transportError(CONFLICTS.has(code) ? code : "voice_start_failed");
}

function readRefusal(response, signal) {
  if (response.status === 409) return readConflict(response, signal);
  void response.body?.cancel();
  throw transportError(TICKET_REFUSALS.get(response.status) ?? "protocol");
}

/** Messages the page has been sent but has not read. The oldest one may wait
 * STALL_MS before `onStall` runs. */
function createUnreadFrames(onStall) {
  const unread = new Map();
  let sequence = 0;
  let bytes = 0;
  let timer;
  function watch() {
    clearTimeout(timer);
    const oldest = unread.values().next().value;
    if (oldest) timer = setTimeout(onStall, Math.max(0, oldest.deadline - performance.now()));
  }
  return {
    admit(length) {
      if (unread.size >= MAX_UNREAD_FRAMES || bytes + length > MAX_UNREAD_BYTES) return null;
      bytes += length;
      unread.set(++sequence, { length, deadline: performance.now() + STALL_MS });
      if (unread.size === 1) watch();
      return sequence;
    },
    consume(value) {
      if (value !== unread.keys().next().value) return false;
      bytes -= unread.get(value).length;
      unread.delete(value);
      watch();
      return true;
    },
    clear() {
      clearTimeout(timer);
      unread.clear();
    },
  };
}

/** One voice socket per device handle, independent of its terminal and event
 * stream. Ending voice never closes the handle; closing the handle ends voice. */
export function createBridgeVoice({ handleFor, check, device, hostedOrigin }) {
  const voices = new Map();

  function end(voice, code, { notify = voice.opened } = {}) {
    if (voice.done) return;
    voice.done = true;
    voices.delete(voice.id);
    if (voice.handle.voice === voice) delete voice.handle.voice;
    clearTimeout(voice.handshakeTimer);
    for (const timer of voice.writes) clearTimeout(timer);
    voice.unread.clear();
    voice.connected.reject(transportError(code));
    voice.abort.abort();
    hangUp(voice.socket);
    if (notify) deliver(voice, { type: "close", code });
  }

  function hangUp(socket) {
    // Audio that has not left yet must not follow the end of the session.
    if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount === 0) socket.close(1000);
    else socket?.terminate();
  }

  function deliver(voice, event) {
    try {
      voice.onEvent({ voice: voice.id, ...event });
    } catch {
      end(voice, "scope_ended", { notify: false });
    }
  }

  function authorized(voice) {
    try {
      check(voice.handle);
    } catch {
      end(voice, "scope_ended");
    }
    return !voice.done;
  }

  function onMessage(voice, data, binary) {
    if (voice.done || !authorized(voice)) return;
    if (!binary) return end(voice, "protocol");
    const sequence = voice.unread.admit(data.length);
    if (sequence === null) return end(voice, "slow_peer");
    // A socket read can be a view into a larger buffer, which IPC would copy whole.
    deliver(voice, { type: "message", sequence, data: Uint8Array.from(data) });
  }

  function onError(voice, error) {
    end(voice, voice.opened && error.code?.startsWith("WS_ERR_") ? "protocol" : "connection_lost");
  }

  function dial(voice, ticket) {
    const deadline = ticketDeadline(ticket, voice.generation);
    const socket = dialBridge({
      origin: voice.handle.mint.origin, path: "/v1/voice", protocol: PROTOCOL,
      trustedOrigin: hostedOrigin, ticket: ticket.ticket, deadline, maxPayload: FRAME_BYTES,
    });
    voice.socket = socket;
    voice.handshakeTimer = setTimeout(() => end(voice, "connection_lost"), Math.max(1, deadline - Date.now()));
    socket.once("upgrade", (response) => {
      if (!validUpgrade(response, PROTOCOL)) end(voice, "protocol");
    });
    socket.once("unexpected-response", () => end(voice, "connection_lost"));
    socket.once("open", () => {
      if (voice.done || !authorized(voice)) return;
      clearTimeout(voice.handshakeTimer);
      voice.opened = true;
      voice.connected.resolve();
    });
    socket.on("message", (data, binary) => onMessage(voice, data, binary));
    socket.on("error", (error) => onError(voice, error));
    socket.once("close", (status) => end(voice, status === TAKEN_OVER_CLOSE ? "taken_over" : "connection_lost"));
    return voice.connected.promise;
  }

  function issueTicket(voice, body) {
    return device(voice.handle, "/v1/voice-tickets", {
      method: "POST",
      headers: { Origin: hostedOrigin },
      body,
      maxBody: REQUEST_BYTES,
      maxBytes: RESPONSE_BYTES,
      timeoutMs: TICKET_TIMEOUT_MS,
      signal: voice.abort.signal,
      validateResponse: ticketResponse,
      readRefusal,
      preserveHandleOnUnauthorized: true,
    });
  }

  /** The bridge's takeover token stays here. The page confirms it by id, once. */
  function holdOffer(voice, offer) {
    tokenDeadline(offer, voice.generation, "takeover");
    const id = randomUUID();
    voice.handle.voiceTakeover = { id, token: offer.takeover };
    return id;
  }

  function redeemOffer(handle, id) {
    if (id === undefined) return undefined;
    const held = handle.voiceTakeover;
    if (held?.id !== id) fail("takeover_stale");
    delete handle.voiceTakeover;
    return held.token;
  }

  function admit(owner, handleId, id, body) {
    const handle = handleFor(owner, handleId);
    if (voices.has(id)) fail("duplicate_request");
    const bound = Boolean(body.service_id);
    const offer = handle.opening && voiceBinding(handle.opening, bound);
    if (handle.voiceRetired?.has(bound) || !offer?.offered) fail("voice_unavailable");
    if (body.local_debug && !offer.debug) fail("voice_unavailable");
    if (body.opening_generation !== handle.opening.opening_generation) fail("scope_ended");
    if (handle.mint.scope !== "bridge:read bridge:write") fail("voice_forbidden");
    if (handle.voice) fail("busy");
    return handle;
  }

  async function connect(owner, handleId, id, body, onEvent) {
    const handle = admit(owner, handleId, id, body);
    const takeover = redeemOffer(handle, body.takeover);
    const voice = {
      id, owner, handle, onEvent, generation: body.opening_generation, bound: Boolean(body.service_id),
      abort: new AbortController(), connected: Promise.withResolvers(),
      unread: createUnreadFrames(() => end(voice, "slow_peer")),
      writes: new Set(), unsent: 0,
    };
    voice.connected.promise.catch(() => {});
    handle.voice = voice;
    voices.set(id, voice);
    try {
      const ticket = await issueTicket(voice, { ...body, takeover });
      if (voice.done) fail("scope_ended");
      await dial(voice, ticket);
    } catch (error) {
      if (error.offer && !voice.done) error.takeover = holdOffer(voice, error.offer);
      throw error;
    } finally {
      if (!voice.opened) end(voice, "scope_ended", { notify: false });
    }
  }

  async function open(...attempt) {
    try {
      await connect(...attempt);
    } catch (error) {
      throw voiceFailure(error);
    }
  }

  function current(owner, id) {
    const voice = voices.get(id);
    if (!voice?.opened || voice.owner !== owner || !authorized(voice)) fail("invalid_voice_handle");
    return voice;
  }

  /** Resolves once the bytes have left this process, so the page can count
   * everything still queued on the way out. */
  async function send(owner, id, bytes) {
    if (!isUtf8(bytes)) fail("invalid_params");
    const voice = current(owner, id);
    if (voice.unsent + bytes.length > FRAME_BYTES) {
      end(voice, "slow_peer");
      fail("slow_peer");
    }
    const flushed = Promise.withResolvers();
    const timer = setTimeout(() => end(voice, "slow_peer"), STALL_MS);
    voice.unsent += bytes.length;
    voice.writes.add(timer);
    voice.socket.send(bytes, { binary: true }, (error) => {
      clearTimeout(timer);
      voice.writes.delete(timer);
      voice.unsent -= bytes.length;
      if (!error) return flushed.resolve();
      const lose = () => {
        end(voice, "connection_lost");
        flushed.reject(transportError("connection_lost"));
      };
      // A closing socket reports its reason next; the first end wins.
      if (voice.socket.readyState === WebSocket.CLOSING) voice.socket.once("close", lose);
      else lose();
    });
    await flushed.promise;
  }

  function consume(owner, id, sequence) {
    if (!current(owner, id).unread.consume(sequence)) fail("invalid_params");
  }

  function close(owner, id) {
    const voice = voices.get(id);
    if (voice?.owner !== owner) fail("invalid_voice_handle");
    end(voice, "scope_ended", { notify: false });
  }

  function clear(handle) {
    if (handle.voice) end(handle.voice, "scope_ended");
  }

  /** Keep each offer tied to its own contract across credential rotation. */
  function renewed(handle, previous, opening) {
    handle.voiceRetired ??= new Set();
    for (const bound of [false, true]) {
      if (voiceBinding(previous, bound).identity !== voiceBinding(opening, bound).identity) handle.voiceRetired.add(bound);
    }
    if (handle.voice && handle.voiceRetired.has(handle.voice.bound)) clear(handle);
  }

  return { open, send, consume, close, clear, renewed };
}

function voiceBody(value) {
  const body = exact(plainObject(value), ["opening_generation", "tools", "takeover", "service_id", "binding", "local_debug"]);
  if (Object.hasOwn(body, "service_id") || Object.hasOwn(body, "binding")) validateVoiceSelection(body);
  if (Object.hasOwn(body, "local_debug") && (body.local_debug !== true || !body.binding)) fail("invalid_params");
  identifier(body.opening_generation);
  if (body.tools !== undefined && !Array.isArray(body.tools)) fail("invalid_params");
  if (body.takeover !== undefined) nativeHandle(body.takeover);
  if (Buffer.byteLength(JSON.stringify(body)) > REQUEST_BYTES) fail("invalid_params");
}

function validateVoiceSelection({ service_id, binding }) {
  if (typeof service_id !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/u.test(service_id)) fail("invalid_params");
  if (typeof binding !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(binding)) {
    fail("invalid_params");
  }
}

function voiceBytes(value) {
  if (!(value instanceof Uint8Array) || !value.length || value.length > FRAME_BYTES) fail("invalid_params");
}

const IPC_ARGUMENTS = new Map([
  ["voiceOpen", [nativeHandle, nativeHandle, voiceBody]],
  ["voiceSend", [nativeHandle, voiceBytes]],
  ["voiceConsume", [nativeHandle, deliverySequence]],
  ["voiceClose", [nativeHandle]],
]);

export const isVoiceMethod = (method) => IPC_ARGUMENTS.has(method);

/** Checks page input by type and size, before anything reads its contents. */
export function voiceIpcArguments(method, args) {
  const checks = IPC_ARGUMENTS.get(method);
  if (!Array.isArray(args) || args.length !== checks.length) fail("invalid_params");
  checks.forEach((checkArgument, index) => checkArgument(args[index]));
}
