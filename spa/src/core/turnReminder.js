// The browser remembers only reminder boundaries, never the ICE response.
const fallback = new Map();
const refusals = new Set(["limit", "global", "stopped", "unavailable", "rate"]);

function read(key) {
  if (fallback.has(key)) return fallback.get(key);
  try {
    return JSON.parse(localStorage.getItem(key)) ?? {};
  } catch {
    return {};
  }
}

function advisory(previous, turn) {
  const day = new Date().toISOString().slice(0, 10);
  const pause = Date.parse(turn.pause_at);
  const show = previous.day !== day || pause < previous.pause;
  // Remember the earliest scheduled pause, even if today's warning
  // arrived before the feed fell behind and had no deadline yet.
  const deadline = show ? null : previous.pause;
  return { day, pause: deadline ?? (Number.isFinite(pause) ? pause : null), show };
}

function claim(key, turn) {
  const previous = read(key);
  const decision = turn?.decision;
  const refusal = refusals.has(decision) ? decision : null;
  const { day, pause, show } = decision === "warning" || decision === "grace"
    ? advisory(previous, turn)
    : { day: previous.day, pause: previous.pause, show: Boolean(refusal) };
  if (day === previous.day && pause === previous.pause && refusal === (previous.refusal ?? null)) return false;
  const state = { day, pause, refusal };
  try {
    localStorage.setItem(key, JSON.stringify(state));
    fallback.delete(key);
  } catch {
    fallback.set(key, state);
  }
  return show;
}

// Serialize simultaneous dials in different tabs without delaying ICE.
export function requestTurnReminder(account, turn, current, display) {
  const key = `build.turnReminder:${account}`;
  const decide = () => {
    if (current() && claim(key, turn)) display();
  };
  if (navigator.locks) void navigator.locks.request(key, decide).catch(decide);
  else decide();
}
