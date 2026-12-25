import { canonicalBridgeOrigin, httpFailure } from "../httpEndpoint.js";

export const VOICE_CAPABILITY = "voice.duplex.v1";
export const VOICE_TOOLS_CAPABILITY = "voice.tools.v1";
export const VOICE_ANNOUNCEMENTS_CAPABILITY = "voice.announcements.v1";
export const VOICE_CONTEXT_CAPABILITY = "voice.context.v1";
export const VOICE_NOTICES_CAPABILITY = "voice.notices.v1";
/** The bridge keeps what is open on screen for the model, #1974. */
export const VOICE_SCREEN_CAPABILITY = "voice.screen.v1";
export const VOICE_PROTOCOL = "build.voice.v1";

/** The options a bridge may offer beside voice itself, by the name each has here. */
const OPTIONAL_CAPABILITIES = {
  tools: VOICE_TOOLS_CAPABILITY, announcements: VOICE_ANNOUNCEMENTS_CAPABILITY, context: VOICE_CONTEXT_CAPABILITY,
  notices: VOICE_NOTICES_CAPABILITY, screen: VOICE_SCREEN_CAPABILITY,
};

const displayModel = /^[A-Za-z0-9 ._-]{1,64}$/u;

export const isVoiceModelName = (model) =>
  typeof model === "string" && displayModel.test(model) && model.trim() === model;

/** Everything a renewed Opening must still offer for voice to go on. */
const OFFERED = ["model", "controls", ...Object.keys(OPTIONAL_CAPABILITIES)];

export const sameVoiceSupport = (one, other) => OFFERED.every((name) => one?.[name] === other?.[name]);

function voiceGreetingSupport(greeting) {
  if (!Array.isArray(greeting?.capabilities) || !greeting.capabilities.includes(VOICE_CAPABILITY)) return null;
  const { adapter, model, controls } = greeting.voice ?? {};
  if (adapter !== "edgeinstant" || !isVoiceModelName(model)) return null;
  const offered = Object.entries(OPTIONAL_CAPABILITIES).filter(([, capability]) => greeting.capabilities.includes(capability));
  return {
    adapter, model,
    ...(controls === 2 ? { controls } : {}),
    ...Object.fromEntries(offered.map(([option]) => [option, true])),
  };
}

/** What a session may use of what it was given, on a bridge that offered `support`.
 * The starting map explains the tools' answers, so it never goes without them. */
export function supportedVoice(support, { tools, startingMap }) {
  const { controls, announcements, notices, screen, context, ...rest } = support ?? {};
  const offered = rest.tools && tools?.length ? tools : undefined;
  return {
    controls: controls === 2, announcements: announcements === true, notices: notices === true, screen: screen === true,
    tools: offered, startingMap: offered && context ? startingMap : undefined,
  };
}

/** What the HTTPS Opening offers. Voice belongs to the Opening: the greeting
 *  that follows on it never names voice, and only has to come from the same
 *  bridge process. */
export function voiceOpeningSupport(opening, greeting = opening?.greeting) {
  if (!hasVoiceSocket(opening?.transport?.voice_websocket)) return null;
  const offered = voiceGreetingSupport(opening.greeting);
  return offered && sameBridgeProcess(opening.greeting, greeting) ? offered : null;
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
  return voiceGreetingSupport(greeting);
}

export function voiceWebSocketUrl(origin, callerOrigin) {
  const bridge = canonicalBridgeOrigin(origin);
  const caller = new URL(canonicalBridgeOrigin(callerOrigin));
  const socket = new URL("/v1/voice", bridge);
  if (socket.hostname === caller.hostname) throw httpFailure("origin_forbidden");
  socket.protocol = "wss:";
  return socket.href;
}
