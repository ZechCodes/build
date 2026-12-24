import { App } from "../../appState.js";
import { captureDeviceGreeting, contextFor, whenGreeted } from "../deviceContexts.js";
import { deviceTransportFor } from "../httpConnections.js";
import { webrtcSelection } from "../deviceTransportSelection.js";
import { httpFailure } from "../httpEndpoint.js";

/** The cache enables presentation only. The actual Start gesture must already
 * have the current account's supported and greeted connection in hand. */
export function captureVoiceAuthority(deviceId, destination) {
  const context = contextFor(deviceId);
  if (!context?.accountActive()) return null;
  const { adapter, session } = context;
  if (!session || !duplexSupported(adapter)) return null;
  const greeting = captureDeviceGreeting(context);
  const support = session.voiceSupport?.();
  if (!greeting || !support || !matchesDestination(session, support, destination)) return null;
  const current = () => greeting.current() && context.accountActive() && context.adapter === adapter
    && session.voiceSupport() === support && providerStillPaired(deviceId, destination.transportKey);
  return { current, support, open: (options) => openVoice(context, session, current, options) };
}

function matchesDestination(session, support, destination) {
  // Only an HTTPS session names the selection it was opened for.
  return destination && (session.transportSelectionKey ?? webrtcSelection.key) === destination.transportKey
    && session.transportHostname === destination.hostname && support.model === destination.model;
}

const providerStillPaired = (deviceId, transportKey) => App.devices.some((device) => device.id === deviceId)
  && deviceTransportFor(deviceId).key === transportKey;

const duplexSupported = (adapter) => adapter?.capabilities?.voice?.duplex === true;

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
