// The thresholds the SPA side of the cache-first client is written against
// (plan README, "Thresholds"). One definition each, in a module that imports
// nothing, so a surface can read a bound without importing the sync layer —
// which imports the app, which mounts the surfaces.
//
// The two remaining bounds in that table live where they are applied and
// nowhere else: the file-body ones in core/cacheLifetime.js, and the
// workspace-data TTL beside them.

/** Commits read when the cache holds no cursor to read forward from. */
export const LATEST_COMMITS = 20;

/** Legacy cold-page and warm catch-up conversation message budget. */
export const LATEST_THREAD_ITEMS = 100;

/** Lean cold limits count messages; pages also carry newest activity per run.
 *  Chromium at the captureChatMenu.mjs pinned phone viewport (390 x 844):
 *  740px scroller - 60px top - 143.05px bottom - 20px timeline padding
 *  = 516.95px for rows. test/browser/threadLeanActivity.test.js short messages
 *  measure 20.92px + 22px gaps (13 fill it); folded activity adds 19.81px + gaps.
 *  test/browser/chatNarrowLayout.test.js notices are denser: 19.25px + 4px gaps.
 *  The message-only minimum is ceil((516.95 + 4) / (19.25 + 4)) = 23;
 *  newest activity rows add height without consuming the message budget. */
export const LEAN_COLD_THREAD_MESSAGES = 23;

/** The newest items of a held conversation read again when something under
 *  the cursor changed while nobody was listening (#120): a delivery status, a
 *  settled message, a tool call's answer. A change further up than this is
 *  left as it was; the reader scrolling there reads it fresh. */
export const REPAIRED_THREAD_ITEMS = 50;

/** Unpushed commits whose patches are kept. */
export const UNPUSHED_COMMITS_MAX = 20;

/** The largest patch one record keeps, asked for on the wire and checked again
 *  on arrival — a bridge that ignored `max_bytes` must not put megabytes under
 *  a record this side says is 256 KB. A commit the reader opens past it is
 *  kept in pages beside a head record (#95, core/bodyPages.js). */
export const COMMIT_PATCH_MAX_BYTES = 262144;

/** The largest aggregate working-tree patch the `diff` record holds. Past it
 *  the record keeps the diff's shape alone, and each file's hunks are kept on
 *  their own, in pages where one is too large for a record (#95). */
export const WORKING_DIFF_MAX_BYTES = 1_048_576;

/** How long the background tier holds a flush before sending it. */
export const BACKGROUND_COOLDOWN_MS = 30000;

/** The record one commit's patch is kept under. */
export const PATCH_RECORD_KIND = "patch";

/** The record one task attachment's bytes are kept under, by path. */
export const ATTACHMENT_RECORD_KIND = "attachment";

/** The largest attachment kept as one record or read to paint a thumbnail. */
export const ATTACHMENT_BODY_MAX_BYTES = 5 * 1_048_576;

/** Before chunked uploads, an agent's 50 MiB recording was the largest
 * complete attachment a reader could request and hold as pages (#95). */
export const ATTACHMENT_PAGED_MAX_BYTES = 50 * 1_048_576;
