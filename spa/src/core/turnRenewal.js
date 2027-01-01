// The issuer's handle binds every offer on this peer to the same sign-in.
// A legacy ICE array is valid only before this peer commits to a handle.
function validateLogin(id, ttl, expectedId) {
  if (expectedId && !id) throw new Error("Issuer no longer supports renewal");
  if (ttl !== undefined && (ttl !== 600 || !id)) throw new Error("Invalid renewable TURN login");
  if (id !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error("Invalid RTC sign-in");
  if (expectedId && id !== expectedId) throw Object.assign(new Error("RTC sign-in changed"), { rtcAccessRefused: true });
}

export async function readIceLogin(fetchServers, expectedId, signal) {
  const requested = Date.now();
  const response = await fetchServers(signal);
  const { iceServers, rtc_session_id: id, turn_ttl_s: ttl, turn_notice: notice } =
    Array.isArray(response) ? { iceServers: response } : response;
  if (!Array.isArray(iceServers)) throw new Error("Invalid ICE server list");
  validateLogin(id, ttl, expectedId);
  if (id && Boolean(ttl) !== iceServers.some(hasTurn)) throw new Error("Invalid renewable TURN login");
  const expiresAt = ttl ? (response.requestedAt ?? requested) + ttl * 1000 : null;
  return { iceServers, id, expiresAt, notice };
}

const hasTurn = ({ urls }) => [urls].flat().some((url) => /^turns?:/i.test(url));

export const accessRefused = (error) => error?.rtcAccessRefused === true;

// The initial dial and recovery can use STUN alone. During maintenance a
// transient STUN-only answer should leave the current allocation untouched.
export function requireTurnLogin({ expiresAt, notice }) {
  if (expiresAt) return;
  if (notice?.decision === "retry") {
    throw Object.assign(new Error("Retry TURN later"), { retryAt: Date.parse(notice.retry_at) });
  }
  throw Object.assign(new Error("TURN withheld"), { turnWithheld: true });
}

/** One wall-clock deadline per installed login. A delayed timer (suspend,
 * background throttling) or wake event must recheck it. Replacing the login
 * during ordinary network recovery invalidates outstanding stats reads. */
export function createTurnRenewal(check) {
  let timer;
  let nextAt = null;
  let active = null;
  const clear = () => {
    clearTimeout(timer);
    nextAt = null;
    active = null;
    documentTarget?.removeEventListener("resume", wake);
    documentTarget?.removeEventListener("visibilitychange", wake);
  };
  const documentTarget = globalThis.document;
  const schedule = (when) => {
    nextAt = when;
    timer = setTimeout(run, Math.max(0, nextAt - Date.now()));
  };
  const wake = () => {
    if (nextAt !== null && nextAt <= Date.now()) {
      clearTimeout(timer);
      void run();
    }
  };
  const run = async () => {
    if (!active || nextAt === null) return;
    nextAt = null;
    const lease = active;
    const current = () => lease === active;
    const retryAt = await check(lease.expiresAt, current);
    // A successful rotation or a closed peer has already replaced the timer.
    if (!current()) return;
    const now = Date.now();
    const retry = Number.isFinite(retryAt) ? Math.max(now + 1000, retryAt) : now + lease.retryMs;
    lease.retryMs = Math.min(30000, lease.retryMs * 2);
    // After expiry continue to watch for a native selection change.
    // Never infer TURN from an unreadable stats sample.
    schedule(now < lease.expiresAt ? Math.min(retry, lease.expiresAt) : Math.max(retry, now + 30000));
  };
  return {
    install({ expiresAt }) {
      clear();
      if (!expiresAt) return;
      active = { expiresAt, retryMs: 5000 };
      documentTarget?.addEventListener("resume", wake);
      documentTarget?.addEventListener("visibilitychange", wake);
      schedule(expiresAt - 210000 + Math.random() * 60000);
    },
    clear,
  };
}
