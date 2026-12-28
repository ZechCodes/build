// The one connection a device's settings are asked through. It is the page's
// own: browsing another machine cannot redirect a request made here.
import { openDeviceSettingsSession } from "../../connection.js";
import { canAnswer, contextFor, onDeviceStateChanged } from "../../core/deviceContexts.js";

/** Whether a machine that refused a connection may take one later. One this
 *  app cannot read stays refused. */
const mayStillAnswer = (deviceId) => {
  const context = contextFor(deviceId);
  return !canAnswer(context) && !context?.unsupported;
};

/** Hears once that the machine can answer, or never will. Returns the stop. */
function whenSettled(deviceId, settled) {
  const stop = onDeviceStateChanged(() => {
    if (mayStillAnswer(deviceId)) return;
    stop();
    settled();
  });
  return stop;
}

/** `refusal()` words a question asked while there is no machine to ask;
 *  `onLost` hears that the machine went away. */
export function settingsConnection(deviceId, { refusal, onLost }) {
  let attempt = 0;
  let session = null;
  let opening = null;
  let stopWaiting = () => {};

  const close = () => {
    attempt += 1;
    stopWaiting();
    session?.close();
    session = null;
    opening = null;
  };

  const lost = (mine) => {
    if (mine !== attempt) return;
    close();
    onLost();
  };

  const land = (mine, opened) => {
    if (mine === attempt) session = opened;
    else opened.close();
  };

  /** Settles when the machine can be asked again, or this attempt is over. */
  const machineReturns = () => new Promise((done) => {
    const stop = whenSettled(deviceId, done);
    stopWaiting = () => { stop(); done(); };
  });

  /** A reload draws the page before its machine's session is up, so a machine
   *  that cannot answer yet is waited for. What the panels ask waits too, and
   *  nothing on the page is rebuilt when the machine comes. */
  const reach = async (mine, onWaiting) => {
    try {
      return await openDeviceSettingsSession(deviceId, { onLost: () => lost(mine) });
    } catch (error) {
      if (mine !== attempt || !mayStillAnswer(deviceId)) throw error;
    }
    const returned = machineReturns();
    onWaiting();
    await returned;
    if (mine !== attempt) throw new Error(refusal());
    return reach(mine, () => {});
  };

  /** Settles once the machine answers, and rejects with why it did not.
   *  `onWaiting` hears that it has to be waited for. */
  const open = ({ onWaiting = () => {} } = {}) => {
    close();
    const mine = attempt;
    const opened = reach(mine, onWaiting).then((landed) => land(mine, landed));
    opening = opened.catch(() => {});
    return opened;
  };

  /** A read requested by a panel waits for this opening to land. */
  const whenOpen = async (run) => {
    const mine = attempt;
    if (!session) await opening;
    if (mine !== attempt || !session) throw new Error(refusal());
    return run(session);
  };
  const call = (...asked) => whenOpen((opened) => opened.call(...asked));

  /** Whether the connection standing now is still the one standing later. */
  const holding = () => {
    const mine = attempt;
    return () => mine === attempt;
  };

  return { open, close, call, whenOpen, holding, isUp: () => Boolean(session) };
}
