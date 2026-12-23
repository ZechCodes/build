import { canonicalBridgeOrigin, httpFailure } from "../httpEndpoint.js";

export const VOICE_CAPABILITY = "voice.duplex.v1";
export const VOICE_PROTOCOL = "build.voice.v1";

const displayModel = /^[A-Za-z0-9 ._-]{1,64}$/u;

function voiceGreetingSupport(greeting) {
  if (!Array.isArray(greeting?.capabilities) || !greeting.capabilities.includes(VOICE_CAPABILITY)) return null;
  const { adapter, model, controls } = greeting.voice ?? {};
  if (adapter !== "edgeinstant" || typeof model !== "string" || !displayModel.test(model) || model.trim() !== model) return null;
  return controls === 2 ? { adapter, model, controls } : { adapter, model };
}

export function voiceOpeningSupport(opening, greeting = opening?.greeting) {
  const descriptor = opening?.transport?.voice_websocket;
  if (descriptor?.version !== 1 || descriptor.protocol !== VOICE_PROTOCOL) return null;
  return matchedVoiceGreeting(opening.greeting, greeting);
}

function matchedVoiceGreeting(opening, greeting) {
  const offered = voiceGreetingSupport(opening);
  const accepted = voiceGreetingSupport(greeting);
  if (!offered || offered.model !== accepted?.model) return null;
  if (typeof opening.bridge_epoch !== "string" || !opening.bridge_epoch || opening.bridge_epoch !== greeting.bridge_epoch) return null;
  if (offered.controls !== accepted.controls) return null;
  return accepted;
}

export function voiceWebSocketUrl(origin, callerOrigin) {
  const bridge = canonicalBridgeOrigin(origin);
  const caller = new URL(canonicalBridgeOrigin(callerOrigin));
  const socket = new URL("/v1/voice", bridge);
  if (socket.hostname === caller.hostname) throw httpFailure("origin_forbidden");
  socket.protocol = "wss:";
  return socket.href;
}
