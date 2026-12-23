import { App } from "../../appState.js";
import { creationDeviceId } from "../devicePolicy.js";
import { captureDeviceGreeting, contextFor, whenGreeted } from "../deviceContexts.js";
import { httpFailure } from "../httpEndpoint.js";

export const voiceDeviceId = () => App.selectedDeviceId || creationDeviceId(App.devices);

/** The cache enables presentation only. The actual Start gesture must already
 * have the current account's supported and greeted HTTPS Opening in hand. */
export function captureVoiceAuthority(deviceId) {
  const context = contextFor(deviceId);
  if (!context?.accountActive()) return null;
  const { adapter, session } = context;
  if (session?.transport !== "http" || !duplexSupported(adapter)) return null;
  const greeting = captureDeviceGreeting(context);
  const model = session.voiceSupport()?.model;
  if (!greeting || !model) return null;
  const current = () => greeting.current() && context.accountActive() && context.adapter === adapter
    && session.voiceSupport()?.model === model && voiceDeviceId() === deviceId
    && App.devices.some((device) => device.id === deviceId);
  return { current, open: (options) => openVoice(context, session, current, options) };
}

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
