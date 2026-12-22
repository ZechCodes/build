// The pages of one unpublished snapshot. They belong to the opening, capture
// and stored cursor the snapshot began under, so a retry may continue at the
// page that failed, and publication still compares against the original capture.
//
// The bridge leases a device snapshot for five minutes from its first page.
// The age here starts before that page is asked for, so held pages are always
// given up no later than their lease.
export const SNAPSHOT_RESUME_MS = 5 * 60_000;
const MAX_SNAPSHOT_RECORDS = 100_000;
const MAX_SNAPSHOT_PAGES = 1000;
const TRANSIENT_REFUSALS = new Set(["busy", "unavailable"]);

const sameSnapshot = (first, answer) => first.incarnation === answer.incarnation
  && first.watermark === answer.watermark && first.cursor === answer.cursor
  && first.bridge_epoch === answer.bridge_epoch;

/** A bridge that names the page itself as wrong will refuse it every time. */
const refusesPage = (error) => error?.bridgeRefusal === true && error.retryable !== true
  && !TRANSIENT_REFUSALS.has(error.code || error.error_code);

export function createSnapshotStage({ token, capture, expectedCursor }) {
  const startedAt = Date.now(), records = [];
  let first = null, page, pages = 0;
  const exceeded = (asked) => records.length > MAX_SNAPSHOT_RECORDS
    || Boolean(asked && page === asked) || Boolean(page && pages >= MAX_SNAPSHOT_PAGES);
  return {
    capture, expectedCursor, records,
    attempts: 0, // retries of the page now being asked for
    get first() { return first; },
    get page() { return page; },
    /** Keep one page. False when it cannot belong to this snapshot. */
    admit(answer) {
      const asked = page;
      first ||= answer;
      if (!sameSnapshot(first, answer)) return false;
      pages += 1;
      records.push(...answer.records);
      page = answer.next_page;
      this.attempts = 0;
      return !exceeded(asked);
    },
    survives: (error) => Boolean(page) && !refusesPage(error),
    resumes: (opening, cursor) => Boolean(page) && opening === token && cursor === expectedCursor
      && Date.now() - startedAt < SNAPSHOT_RESUME_MS,
  };
}
