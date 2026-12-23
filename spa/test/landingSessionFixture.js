// A machine's session landing over the real session, RPC and greeting code,
// with only the wire stood in for: what a suite needs to see which requests a
// landing machine is sent, and in what order, before and after its greeting.

/** An in-memory transport: the envelope carries the frame as it is. */
export const transport = {
  encryptFrame: async ({ outerFields, frameFields }) => ({ outerFields, frameFields }),
  decryptEnvelope: async ({ envelope }) => ({ payload: envelope.frameFields.payload }),
};

/** A carrier that records every request sent over it and answers on cue. */
export function carrier() {
  const readers = new Set();
  const epoch = "landing-bridge-epoch";
  const reply = (request, result) => ({
    id: request.id, ok: true, bridge_epoch: epoch,
    result: request.method === "session.hello" ? {
      ...result, bridge_epoch: epoch, journal_incarnation: "landing-journal",
      capabilities: [...new Set([...(result.capabilities || []), "bridge.epoch"])],
    } : result,
  });
  return {
    sent: [],
    onClose: () => () => {},
    onEnvelope: (fn) => {
      readers.add(fn);
      return () => readers.delete(fn);
    },
    close() {},
    send(envelope) {
      this.sent.push(envelope.frameFields.payload);
    },
    /** Answer the latest request for `method`: a re-greeting on the same
     *  carrier sends a second session.hello. */
    answer(method, result) {
      const asked = this.sent.findLast((request) => request.method === method);
      for (const fn of readers) fn({ frameFields: { payload: reply(asked, result) } });
    },
    /** Refuse the latest request for `method`, as a bridge going down does. */
    refuse(method) {
      const asked = this.sent.findLast((request) => request.method === method);
      const payload = { id: asked.id, ok: false, bridge_epoch: epoch, error: { code: "unavailable", message: "The bridge is restarting." } };
      for (const fn of readers) fn({ frameFields: { payload } });
    },
    /** Answer a particular request when two greetings share this carrier. */
    answerNth(method, ordinal, result) {
      const request = this.sent.filter((sent) => sent.method === method)[ordinal];
      if (!request) throw new Error(`No ${method} request at index ${ordinal}`);
      for (const fn of readers) fn({ frameFields: { payload: reply(request, result) } });
    },
  };
}

/** What this tab was asked over the carrier, in the order it asked. */
export const asked = (peer) => peer.sent.map((request) => request.method);

/** An API version this tab has an adapter for (core/bridgeApi). */
export const SUPPORTED_API = "3.24.0";

/** An API version nothing here speaks. */
export const UNSUPPORTED_API = "99.0.0";

/**
 * Open `deviceId`'s session and land it the way connection.js lands one:
 * adopted first, its greeting armed on the carrier, then the peer attached.
 * `modules` are the suite's own imports, so a suite that resets its modules
 * lands the session on the registry it is looking at.
 */
export async function landSession(deviceId, context, modules) {
  return attachSession(await openLandingSession(deviceId, modules), context, modules);
}

let minted = 0;

/** A session for `deviceId`, opened and not yet adopted: the first half of
 *  landSession, for a suite that has to choose the moment it lands. */
export async function openLandingSession(deviceId, { openSession }) {
  const signal = carrier();
  const session = await openSession({
    deviceId,
    transport,
    rendezvous: {
      mint: async () => ({ sessionId: `s${++minted}`, deviceId, sessionKeyB64: "key" }),
      signalCarrier: () => signal,
    },
  });
  return { session, peer: carrier() };
}

/** And the second half: adopt it, arm its greeting on the carrier, attach the
 *  peer. `lifetime` is the adoption's, for a suite that loses the connection. */
export function attachSession({ session, peer }, context, { adoptDeviceConnection, greetLiveBridge }) {
  const { lifetime } = adoptDeviceConnection(session);
  session.onCarrier(() => greetLiveBridge(context));
  const landed = session.peer(peer);
  return { session, peer, landed, lifetime };
}
