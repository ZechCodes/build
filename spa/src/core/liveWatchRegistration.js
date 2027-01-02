const sequences = new WeakMap();
const RETRY_DELAY_MS = 125;
const RETRY_TIMEOUT_MS = 2_000;
const retryableRemoval = (failure) => failure?.timedOut
  || ["timeout", "overloaded", "busy"].includes(failure?.code ?? failure?.error_code)
  || failure?.httpStatus === 429;

// A fresh greeting can wrap the same binding in another stream object.
export function nextWatchId(session) {
  const sequence = (sequences.get(session) || 0) + 1;
  sequences.set(session, sequence);
  return `watch-seq:${sequence}`;
}

const refusedCreation = (failure) => [409, 412].includes(failure?.httpStatus)
  || ["subscription_conflict", "subscription_exists"].includes(failure?.code ?? failure?.error_code);

/** The old binding owns both attempts. DELETE is idempotent if the first
 * attempt reached the bridge but its reply was lost. */
export async function removeWatch(stream, path, binding, registration) {
  if (!registration) return;
  try {
    await registration;
  } catch (failure) {
    if (refusedCreation(failure)) return;
  }
  try {
    await stream.request(path, "DELETE", undefined, binding);
  } catch (failure) {
    if (!retryableRemoval(failure)) return;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      await stream.request(path, "DELETE", undefined, { ...binding, signal: AbortSignal.timeout(RETRY_TIMEOUT_MS) });
    } catch {
      // The binding may have ended or remain busy. Release the next visit.
    }
  }
}
