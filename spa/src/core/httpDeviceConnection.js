import {
  adoptDeviceConnection, blockDeviceConnection, closeQuietly, deviceContextEra, deviceContextIdentity,
} from "./deviceContexts.js";
import { httpEndpointFor, httpResourceRoutes, rememberHttpTerminalMode } from "./httpConnections.js";
import { httpEndpointHostname } from "./httpEndpoint.js";
import { openHttpSession } from "./httpSession.js";
import { dispatchChangeEvent, endSubscriptionOpening } from "./changeEvents.js";
import { recordConnectionDiagnostic } from "./connectionDiagnostics.js";

// Shares the existing device attempt and lifetime owners. An HTTP stream is
// independent of terminal RTC; its failure replaces only this exact app bundle.
export async function openHttpDeviceConnection(deviceId, attempt, { greet, onLost, onAdopt, onDetached, selection }) {
  const era = deviceContextEra();
  const identity = deviceContextIdentity(deviceId);
  let lifetime = null;
  const current = () => deviceContextEra() === era && deviceContextIdentity(deviceId) === identity
    && (lifetime ? lifetime.current() : attempt.isCurrent());
  const endpoint = await httpEndpointFor(deviceId, current, selection).catch(async (error) => {
    if (error.code === "desktop_update_required" && current()) {
      await rememberHttpTerminalMode(deviceId, "update_required", current, selection);
    }
    throw error;
  });
  if (!attempt.own(endpoint, (held) => held.close())) throw new Error("HTTP attempt superseded");
  const session = await openHttpSession({ endpoint, routes: httpResourceRoutes(), isCurrent: current, wssOnly: selection.wssOnly,
    onPush: (frame) => { if (current()) dispatchChangeEvent(frame, deviceId); },
    onLost: (error) => {
      if (!lifetime?.current()) return;
      recordHttpLoss(deviceId, session, error);
      onLost(lifetime, error);
    },
  });
  session.transportSource = selection.source;
  session.transportHostname = httpEndpointHostname(endpoint.identity.origin);
  session.transportSelectionKey = selection.key;
  session.onClose(() => endSubscriptionOpening(deviceId, session.call));
  if (!attempt.own(session, closeQuietly)) throw new Error("HTTP attempt superseded");
  await rememberHttpTerminalMode(deviceId, session.terminalTransport, current, selection);
  if (!current()) throw new Error("HTTP attempt superseded");
  const adopted = adoptDeviceConnection(session, null, onDetached);
  lifetime = adopted.lifetime;
  attempt.release(endpoint); attempt.release(session);
  attempt.own(lifetime, () => blockDeviceConnection(deviceId, lifetime, "http-lost"));
  try {
    await greet(adopted.context, { suppressFailure: false, isAuthoritative: current, lifetime });
    if (!current()) throw new Error("HTTP attempt superseded");
    onAdopt(adopted.context);
    attempt.release(lifetime);
    return adopted.context;
  } catch (error) {
    blockDeviceConnection(deviceId, lifetime, error.blockedReason || "http-failed");
    throw error;
  }
}

// Names the stage that ended an established opening (renewal, deadline, stream,
// protocol, epoch) so a report can tell a lost grant from a dropped stream.
function recordHttpLoss(deviceId, session, error) {
  recordConnectionDiagnostic(`${deviceId}:${session?.sessionId || "session"}`, "http-lost", {
    stage: error?.stage ?? "unknown", code: error?.code ?? "unknown",
  });
}
