// A review page with nothing saved can offer no verdict, so a read that fails
// there is asked again instead of leaving the reader at a dead end. A page
// that already shows a saved review waits for the next push as usual.
export const COLD_REVIEW_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

export function readReviewUntilHeld({ refresh, needsReview }) {
  const delays = [...COLD_REVIEW_RETRY_DELAYS_MS];
  let disposed = false;
  let timer = null;
  async function attempt() {
    const answered = await refresh();
    if (answered || disposed || !delays.length || !(await needsReview()) || disposed) return;
    timer = setTimeout(() => void attempt(), delays.shift());
  }
  void attempt();
  return { dispose() { disposed = true; clearTimeout(timer); } };
}
