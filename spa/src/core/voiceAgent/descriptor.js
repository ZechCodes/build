import { canonicalBridgeOrigin, httpFailure } from "../httpEndpoint.js";

export const VOICE_CAPABILITY = "voice.duplex.v1";
export const VOICE_TOOLS_CAPABILITY = "voice.tools.v1";
export const VOICE_ANNOUNCEMENTS_CAPABILITY = "voice.announcements.v1";
export const VOICE_PROTOCOL = "build.voice.v1";

const displayModel = /^[A-Za-z0-9 ._-]{1,64}$/u;

export const isVoiceModelName = (model) =>
  typeof model === "string" && displayModel.test(model) && model.trim() === model;

function voiceGreetingSupport(greeting) {
  if (!Array.isArray(greeting?.capabilities) || !greeting.capabilities.includes(VOICE_CAPABILITY)) return null;
  const { adapter, model, controls } = greeting.voice ?? {};
  if (adapter !== "edgeinstant" || !isVoiceModelName(model)) return null;
  return controls === 2 ? { adapter, model, controls } : { adapter, model };
}

/** What the HTTPS Opening offers. Voice belongs to the Opening: the greeting
 *  that follows on it never names voice, and only has to come from the same
 *  bridge process. */
export function voiceOpeningSupport(opening, greeting = opening?.greeting) {
  if (!hasVoiceSocket(opening?.transport?.voice_websocket)) return null;
  const offered = voiceGreetingSupport(opening.greeting);
  if (!offered || !sameBridgeProcess(opening.greeting, greeting)) return null;
  const names = (capability) => opening.greeting.capabilities.includes(capability);
  return {
    ...offered,
    ...(names(VOICE_TOOLS_CAPABILITY) ? { tools: true } : {}),
    ...(names(VOICE_ANNOUNCEMENTS_CAPABILITY) ? { announcements: true } : {}),
  };
}

const hasVoiceSocket = (descriptor) => descriptor?.version === 1 && descriptor.protocol === VOICE_PROTOCOL;

const sameBridgeProcess = (opening, greeting) => typeof opening.bridge_epoch === "string" && opening.bridge_epoch !== ""
  && opening.bridge_epoch === greeting?.bridge_epoch;

/** What a greeting offers over the peer connection that carried it. There is no
 * Opening to compare with: the greeting is sealed to this session, and the
 * voice channel belongs to the same peer. */
export function voicePeerSupport(greeting) {
  const descriptor = greeting?.voice_datachannel;
  if (descriptor?.version !== 1 || descriptor.protocol !== VOICE_PROTOCOL) return null;
  const offered = voiceGreetingSupport(greeting);
  return offered && greeting.capabilities.includes(VOICE_TOOLS_CAPABILITY) ? { ...offered, tools: true } : offered;
}

export function voiceWebSocketUrl(origin, callerOrigin) {
  const bridge = canonicalBridgeOrigin(origin);
  const caller = new URL(canonicalBridgeOrigin(callerOrigin));
  const socket = new URL("/v1/voice", bridge);
  if (socket.hostname === caller.hostname) throw httpFailure("origin_forbidden");
  socket.protocol = "wss:";
  return socket.href;
}
