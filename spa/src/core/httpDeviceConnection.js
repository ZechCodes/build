import {
  adoptDeviceConnection, blockDeviceConnection, closeQuietly, deviceContextEra, deviceContextIdentity,
} from "./deviceContexts.js";
import { httpEndpointFor, httpResourceRoutes, rememberHttpTerminalMode } from "./httpConnections.js";
import { httpEndpointHostname } from "./httpEndpoint.js";
import { openHttpSession } from "./httpSession.js";
import { dispatchChangeEvent, endSubscriptionOpening } from "./changeEvents.js";
import { cachedAddresses, deleteCached } from "./localCache.js";
import { recordConnectionDiagnostic } from "./connectionDiagnostics.js";

// Shares the device attempt and lifetime owners. A failed HTTP stream retires
// the app opening and the terminal and voice streams that belong to it.
export async function openHttpDeviceConnection(deviceId, attempt, {
  greet, onLost, onAdopt, onDetached, selection, candidate, selectionCurrent = () => true,
}) {
  const era = deviceContextEra();
  const identity = deviceContextIdentity(deviceId);
  let lifetime = null;
  let lost = false;
  const current = () => deviceContextEra() === era && deviceContextIdentity(deviceId) === identity && selectionCurrent()
    && (lifetime ? lifetime.current() : attempt.isCurrent());
  const endpoint = await httpEndpointFor(deviceId, current, selection, candidate?.signal).catch(async (error) => {
    if (!candidate && error.code === "desktop_update_required" && current()) {
      await rememberHttpTerminalMode(deviceId, "update_required", current, selection);
    }
    throw error;
  });
  if (!attempt.own(endpoint, (held) => held.close())) throw new Error("HTTP attempt superseded");
  const sameDevice = () => deviceContextEra() === era && deviceContextIdentity(deviceId) === identity && selectionCurrent();
  const session = await openHttpSession({ endpoint, routes: httpResourceRoutes(), isCurrent: current, wssOnly: selection.wssOnly,
    onPush: (frame) => { if ((!candidate || lifetime) && current()) dispatchChangeEvent(frame, deviceId); },
    onLost: (error) => {
      lost = true;
      if (!lifetime?.current() || !current()) return;
      recordHttpLoss(deviceId, session, error);
      if (error.code === "forbidden_scope") void clearRefusedDevice(deviceId, sameDevice);
      onLost(lifetime, error);
    },
  });
  session.transportSource = selection.source;
  session.transportOrigin = endpoint.identity.origin;
  session.transportHostname = httpEndpointHostname(endpoint.identity.origin);
  session.transportSelectionKey = selection.key;
  session.onClose(() => endSubscriptionOpening(deviceId, session.call));
  if (!attempt.own(session, closeQuietly)) throw new Error("HTTP attempt superseded");
  const receivedGreeting = await prepareOpening(deviceId, session, candidate, selection, () => !lost && current());
  if (!current()) throw new Error("HTTP attempt superseded");
  const adopted = adoptDeviceConnection(session, null, onDetached);
  lifetime = adopted.lifetime;
  attempt.release(endpoint); attempt.release(session);
  attempt.own(lifetime, () => blockDeviceConnection(deviceId, lifetime, "http-lost"));
  try {
    await greet(adopted.context, { receivedGreeting, suppressFailure: false, isAuthoritative: current, lifetime });
    if (!current()) throw new Error("HTTP attempt superseded");
    onAdopt(adopted.context);
    attempt.release(lifetime);
    return adopted.context;
  } catch (error) {
    blockDeviceConnection(deviceId, lifetime, error.blockedReason || "http-failed");
    throw error;
  }
}

async function clearRefusedDevice(deviceId, still) {
  const addresses = await cachedAddresses({ deviceId });
  if (still()) await deleteCached(addresses, { still });
}

async function prepareOpening(deviceId, session, candidate, selection, current) {
  const greeting = await candidate?.prepare(session);
  if (!current()) throw new Error("HTTP attempt superseded");
  candidate?.commit();
  await rememberHttpTerminalMode(deviceId, session.terminalTransport, current, selection);
  if (!current()) throw new Error("HTTP attempt superseded");
  return greeting;
}

// Names the stage that ended an established opening (renewal, deadline, stream,
// protocol, epoch) so a report can tell a lost grant from a dropped stream.
function recordHttpLoss(deviceId, session, error) {
  recordConnectionDiagnostic(`${deviceId}:${session?.sessionId || "session"}`, "http-lost", {
    stage: error?.stage ?? "unknown", code: error?.code ?? "unknown",
  });
}
