import { App } from "../../appState.js";
import { captureDeviceGreeting, contextFor, whenGreeted } from "../deviceContexts.js";
import { deviceTransportFor } from "../httpConnections.js";
import { webrtcSelection } from "../deviceTransportSelection.js";
import { httpFailure } from "../httpEndpoint.js";

/** Which side is behind, once a greeting has said no adapter here speaks to it. */
const BEHIND = Object.freeze({ app: "app_behind", bridge: "voice_unavailable" });

/** The cache enables presentation only. The actual Start gesture must already
 * have the current account's supported and greeted connection in hand. What is
 * missing is thrown: a device that has not answered is not an old bridge. */
export function captureVoiceAuthority(deviceId, destination) {
  const opening = captureVoiceOpening(deviceId, destination);
  return { current: opening.current, support: opening.support, open: opening.admit(destination) };
}

export function captureVoiceOpening(deviceId, destination) {
  const context = contextFor(deviceId);
  requireAnswer(context);
  const { adapter, session } = context;
  const greeting = captureDeviceGreeting(context);
  const support = session.voiceSupport?.();
  if (!greeting || support?.controls !== 2) throw new Error("voice_unavailable");
  if (!matchesDestination(session, destination)) throw new Error("destination_changed");
  const current = () => greeting.current() && context.accountActive() && context.adapter === adapter
    && session.voiceSupport() === support && providerStillPaired(deviceId, destination.transportKey);
  return { current, support, epoch: greeting.epoch, admit: (selected) => {
    const selection = selectionFor(session, support, selected);
    return (options) => openVoice(context, session, current, { ...options, selection });
  } };
}

function requireAnswer(context) {
  if (!context?.accountActive() || !context.session) throw new Error("voice_unanswered");
  if (context.session.voiceNeedsReconnect?.()) throw new Error("voice_reconnect");
  if (context.unsupported) throw new Error(BEHIND[context.unsupported]);
  if (!captureDeviceGreeting(context, { allowLegacy: true })) throw new Error("voice_unanswered");
}

function selectionFor(session, support, destination) {
  if (!matchesDestination(session, destination)) throw new Error("destination_changed");
  const bound = support.services && support.boundSelection !== false;
  if (destination.serviceId) {
    if (!bound) throw new Error("service_incompatible");
    return { serviceId: destination.serviceId, binding: destination.binding, adapter: destination.adapter };
  }
  if (bound || support.model !== destination.model) throw new Error("destination_changed");
  return null;
}

function matchesDestination(session, destination) {
  // Only an HTTPS session names the selection it was opened for.
  return destination && (session.transportSelectionKey ?? webrtcSelection.key) === destination.transportKey
    && session.transportHostname === destination.hostname;
}

const providerStillPaired = (deviceId, transportKey) => App.devices.some((device) => device.id === deviceId)
  && deviceTransportFor(deviceId).key === transportKey;

async function openVoice(context, session, current, options) {
  const request = await whenGreeted(context, (stands) => {
    const isCurrent = () => current() && stands() && options.isCurrent();
    if (!isCurrent()) throw httpFailure("scope_ended");
    return session.openVoice({ ...options, deviceId: context.deviceId, isCurrent });
  });
  if (!request) throw httpFailure("scope_ended");
  const stream = await request.sent;
  if (current() && request.stands() && options.isCurrent()) return stream;
  stream.close();
  throw httpFailure("scope_ended");
}
