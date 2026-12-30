import { httpFailure } from "../httpEndpoint.js";

/** One voice session at a time on one connection. Each has its own lifetime,
 * which its caller, its own end or `retire` finishes. */
export function createSoleVoice() {
  let running = null;

  return {
    active: () => running !== null && !running.signal.aborted,
    retire: () => running?.end(),
    async open(options, start) {
      options.signal?.throwIfAborted();
      if (running && !running.signal.aborted) throw httpFailure("busy");
      const attempt = new AbortController();
      const end = () => attempt.abort(httpFailure("scope_ended"));
      const signal = options.signal ? AbortSignal.any([attempt.signal, options.signal]) : attempt.signal;
      running = { signal, end };
      try {
        return await start({ ...options, signal, onEnd: (code) => { end(); options.onEnd?.(code); } });
      } catch (error) {
        end();
        throw error;
      }
    },
  };
}
