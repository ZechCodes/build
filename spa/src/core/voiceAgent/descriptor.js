import { canonicalBridgeOrigin, httpFailure } from "../httpEndpoint.js";
import { BUILD_VOICE_ADAPTER } from "./serviceIdentity.js";

export const VOICE_CAPABILITY = "voice.duplex.v1";
export const VOICE_TOOLS_CAPABILITY = "voice.tools.v1";
export const VOICE_ANNOUNCEMENTS_CAPABILITY = "voice.announcements.v1";
export const VOICE_CONTEXT_CAPABILITY = "voice.context.v1";
export const VOICE_NOTICES_CAPABILITY = "voice.notices.v1";
export const VOICE_CLOCK_CAPABILITY = "voice.clock.v1";
export const VOICE_APPROVALS_CAPABILITY = "voice.approvals.v1";
export const VOICE_SERVICE_OPTIONS_CAPABILITY = "voice.service_options.v1";
export const VOICE_SERVICES_LIST = "voice.services.list";
export const VOICE_SERVICES_CAPABILITY = "voice.services.v1";
export const VOICE_DEBUG_CAPABILITY = "voice.debug.v1";
export const VOICE_SERVICES_OPERATION = "voice_services_list";
export const VOICE_PROTOCOL = "build.voice.v1";

/** The options a bridge may offer beside voice itself, by the name each has here. */
const OPTIONAL_CAPABILITIES = {
  tools: VOICE_TOOLS_CAPABILITY, announcements: VOICE_ANNOUNCEMENTS_CAPABILITY, context: VOICE_CONTEXT_CAPABILITY,
  notices: VOICE_NOTICES_CAPABILITY, clock: VOICE_CLOCK_CAPABILITY, approvals: VOICE_APPROVALS_CAPABILITY,
  buildOptions: VOICE_SERVICE_OPTIONS_CAPABILITY,
};

const displayModel = /^[A-Za-z0-9 ._-]{1,64}$/u;

export const isVoiceModelName = (model) =>
  typeof model === "string" && displayModel.test(model) && model.trim() === model;

/** Everything a renewed Opening must still offer for voice to go on. */
const OFFERED = ["controls", "services", "localDebug", ...Object.keys(OPTIONAL_CAPABILITIES)];

export const sameVoiceSupport = (one, other, bound = false) => OFFERED.every((name) => one?.[name] === other?.[name])
  && (bound || one?.model === other?.model);

function legacyOffer(greeting, names) {
  const { adapter, model, controls } = greeting.voice ?? {};
  return names.includes(VOICE_CAPABILITY) && adapter === "edgeinstant" && isVoiceModelName(model)
    ? { adapter, model, ...(controls === 2 && { controls }) } : null;
}

function voiceGreetingSupport(greeting, registryAllowed) {
  const names = greeting?.capabilities;
  if (!Array.isArray(names)) return null;
  const legacy = legacyOffer(greeting, names);
  const services = registryAllowed && names.includes(VOICE_SERVICES_LIST) && names.includes(VOICE_SERVICES_CAPABILITY);
  if (!legacy && !services) return null;
  const offered = Object.entries(OPTIONAL_CAPABILITIES).filter(([, capability]) => names.includes(capability));
  return { ...legacy, ...(services && { services, controls: 2 }),
    ...(services && names.includes(VOICE_DEBUG_CAPABILITY) && { localDebug: true }),
    ...Object.fromEntries(offered.map(([option]) => [option, true])) };
}

/** What a session may use of what it was given, on a bridge that offered `support`.
 * The starting map explains the tools' answers, so it never goes without them. */
export function supportedVoice(support, { tools, startingMap, readStartingMap, selection }) {
  const has = (option) => support?.[option] === true;
  const audio = { controls: support?.controls === 2, clock: has("clock") };
  if (selection?.adapter === BUILD_VOICE_ADAPTER) {
    return { ...audio, ...serviceOptions(has, tools, readStartingMap) };
  }
  const offered = support?.tools && tools?.length ? tools : undefined;
  return {
    ...audio, announcements: has("announcements"), notices: has("notices"), approvals: has("approvals"), tools: offered,
    startingMap: offered && support.context ? startingMap : undefined,
  };
}

function serviceOptions(has, tools, readStartingMap) {
  if (!has("buildOptions") || !has("clock") || !has("notices")) {
    return { targetedCuts: true, announcements: false, notices: false, tools: undefined, startingMap: undefined };
  }
  return { targetedCuts: true, buildOptions: true, announcements: has("announcements"),
    notices: true, tools: has("tools") ? tools ?? [] : [], readStartingMap: has("context") ? readStartingMap : undefined };
}

/** What the HTTPS Opening offers. Voice belongs to the Opening: the greeting
 *  that follows on it never names voice, and only has to come from the same
 *  bridge process. */
export function voiceOpeningSupport(opening, greeting = opening?.greeting) {
  if (!hasVoiceSocket(opening?.transport?.voice_websocket)) return null;
  const offered = voiceGreetingSupport(opening.greeting, opening.transport.operation_ids?.includes(VOICE_SERVICES_OPERATION));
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
  return voiceGreetingSupport(greeting, true);
}

export function voiceWebSocketUrl(origin, callerOrigin) {
  const bridge = canonicalBridgeOrigin(origin);
  const caller = new URL(canonicalBridgeOrigin(callerOrigin));
  const socket = new URL("/v1/voice", bridge);
  if (socket.hostname === caller.hostname) throw httpFailure("origin_forbidden");
  socket.protocol = "wss:";
  return socket.href;
}
