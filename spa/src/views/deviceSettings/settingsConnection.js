// The one connection a device's settings are asked through. It is the page's
// own: browsing another machine cannot redirect a request made here.
import { openDeviceSettingsSession } from "../../connection.js";

/** `refusal()` words a question asked while there is no machine to ask;
 *  `onLost` hears that the machine went away. */
export function settingsConnection(deviceId, { refusal, onLost }) {
  let attempt = 0;
  let session = null;
  let opening = null;

  const close = () => {
    attempt += 1;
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

  /** Settles once the machine answers, and rejects with why it did not. */
  const open = () => {
    close();
    const mine = attempt;
    const opened = openDeviceSettingsSession(deviceId, { onLost: () => lost(mine) }).then((landed) => land(mine, landed));
    opening = opened.catch(() => {});
    return opened;
  };

  /** A question asked while the machine is still being reached waits for it. */
  const call = async (...asked) => {
    const mine = attempt;
    if (!session) await opening;
    if (mine !== attempt || !session) throw new Error(refusal());
    return session.call(...asked);
  };

  /** Whether the connection standing now is still the one standing later. */
  const holding = () => {
    const mine = attempt;
    return () => mine === attempt;
  };

  return { open, close, call, holding, isUp: () => Boolean(session) };
}
