// One transcription on a machine, from asking to its end. The machine works on
// it as a job that is asked about, because it can outlast any one request.

const POLL_MS = 600;
/** Room for the largest recording on a slow connection. */
const START_TIMEOUT_MS = 90_000;
/** Questions in a row that may go unanswered while a connection comes back. */
const LOST_ANSWERS_MAX = 10;
const NO_ANSWER = "The machine did not say how the transcription went. Try again.";

const aborted = () => Object.assign(new Error("The transcription was cancelled."), { name: "AbortError" });

const pause = (milliseconds, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(aborted()); };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", stop);
    resolve();
  }, milliseconds);
  signal?.addEventListener("abort", stop, { once: true });
});

/** The machine's answer about a job, or null when it could not be asked. */
async function jobAnswer(jobId, call) {
  try {
    return await call("transcription.status", { job_id: jobId });
  } catch (error) {
    if ((error.code || error.error_code) === "not_found") throw new Error(NO_ANSWER, { cause: error });
    return null;
  }
}

async function followed(call, started, { signal, pollMs }) {
  let answer = started;
  let lost = 0;
  while (answer?.state === "running" || (!answer && lost < LOST_ANSWERS_MAX)) {
    await pause(pollMs, signal);
    answer = await jobAnswer(started.job_id, call);
    lost = answer ? 0 : lost + 1;
  }
  if (!answer) throw new Error(NO_ANSWER);
  return answer;
}

/**
 * Transcribe `audio`, base64 WAV, or test the saved settings when there is
 * none. Answers the text. Whatever went wrong is thrown with a message to
 * show, and the machine's `code` when it gave one. Aborting stops the job.
 */
export async function runTranscription(call, { audio, signal, pollMs = POLL_MS } = {}) {
  const started = await call("transcription.start", audio === undefined ? {} : { audio_b64: audio }, START_TIMEOUT_MS);
  let answer;
  try {
    if (signal?.aborted) throw aborted();
    answer = await followed(call, started, { signal, pollMs });
  } catch (error) {
    // Nobody waits for it any more, however the wait ended.
    if (started.job_id) void Promise.resolve(call("transcription.cancel", { job_id: started.job_id })).catch(() => {});
    throw error;
  }
  if (answer.state === "done") return answer.text;
  throw Object.assign(new Error(answer.message || NO_ANSWER), { code: answer.code });
}
