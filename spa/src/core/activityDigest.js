/// What a folded run of activity says, and where the number comes from.
///
/// A run's row count is a fact about the whole run, and the whole run is not
/// what a page ships: the bridge caps how many items of any one run travel and
/// sends a DIGEST — the run's span, its exact census of rows and tool calls,
/// and its last call — for what it left behind. Counting the rows in hand would
/// say "12" under a thousand, and would keep saying a different number as the
/// reader scrolls, so the count is read off the digest and topped up with the
/// rows that arrived after the page was cut.
///
/// Nothing here touches the DOM. The renderer is handed five printed values.

import { EVENT_META } from "./threadEvents.js";

export const ACTIVITY_PREVIEW_ROWS = 5;
export const FULL_ACTIVITY_PREVIEW_ROWS = 6;

/// The first line of a summary, which is what a row's head shows.
///
/// A row that says only "Agent called a tool" is a row nobody can scan; what
/// the agent actually did is the line under it, and that is the half worth
/// having outside the fold.
export function firstLine(summary) {
  return String(summary || "").split("\n").find((line) => line.trim()) || "";
}

/// Fold the digests a payload carried into the ones already held.
///
/// Keyed by the run's first sequence, so a page re-cut over a run that has
/// since grown replaces what was held for it rather than doubling it, while an
/// older page adds the runs it reached back to. A payload carrying none — every
/// forward delta — leaves the standing answer exactly as it was: a delta says
/// nothing about a run's total, only that more of it arrived.
export function mergeActivityDigests(held = [], payload) {
  const arrived = (payload && payload.activity_digests) || [];
  if (!Array.isArray(arrived) || !arrived.length) return held;
  const byRun = new Map(held.map((digest) => [digest.from_sequence, digest]));
  for (const digest of arrived) byRun.set(digest.from_sequence, digest);
  return [...byRun.values()].sort((a, b) => a.from_sequence - b.from_sequence);
}

/// The digest whose run covers a sequence, or nothing.
///
/// A run is keyed in the timeline by the oldest sequence the WINDOW holds of
/// it, which is not where the run started whenever the page cut one — so what
/// a run's digest is found by is the span it covers, never its first sequence.
export function digestCovering(digests, sequence) {
  return (
    (digests || []).find(
      (digest) => digest.from_sequence <= sequence && digest.through_sequence >= sequence,
    ) || null
  );
}

const isActivityItem = (item) => item.type === "event" && Boolean(EVENT_META[item.data?.event]?.activity);

/// Where the newest bridge run still being written can start: after the last
/// stored message or lifecycle event, either of which ends one. A digest from
/// before it is a finished record, whichever fold it is drawn in.
export const lastRunBoundary = (items) =>
  items.findLast((item) => !isActivityItem(item))?.data?.sequence || 0;

/// The digest a pressed run must be fetched over, or nothing.
///
/// Two kinds of run are drawn from the window instead. One the page shipped
/// whole — its span and census are covered by distinct held activity rows,
/// so there is nothing missing to ask for. Holding its first row alone says
/// nothing about its interior: lean deltas can omit all but the newest row.
/// And the TAIL run, the one that reaches the end of the conversation: it is
/// still being written, and the window is where
/// its newest rows land. Fetching it would freeze a moving run into a record
/// kept until the entity is evicted, and every call it grew afterwards would
/// fall between that record's end and the window's oldest row, unseen and never
/// asked for again.
///
/// Which run is the tail is answered by everything the client holds about it,
/// never by the digest alone. A digest is cut on a PAGED answer and no forward
/// delta refreshes one, while newly created rows advance the conversation —
/// so one call landing on the live tail leaves its digest short of the
/// end while the run is still being written. `runThrough` is the other half of
/// the answer: the newest sequence the window holds for the run, its folded
/// calls included, which is what the run's own box says about itself. The end
/// is the newest held creation sequence, never the delivery watermark: an
/// in-place result advances delivery without closing the trailing run.
export function runDigestToFetch(digests, runKey, heldItems = [], runThrough = 0) {
  const key = Number(runKey);
  const digest = digestCovering(digests, key);
  if (!digest || heldRunComplete(digest, heldItems)) return null;
  const runReaches = Math.max(digest.through_sequence, Number(runThrough) || 0);
  const newestCreated = heldItems.reduce((newest, item) => {
    const sequence = item.data?.sequence;
    return Number.isFinite(sequence) ? Math.max(newest, sequence) : newest;
  }, 0);
  return runReaches >= newestCreated ? null : digest;
}

/// Sequence gaps can be update counters, so completeness follows the census,
/// not adjacency. Duplicate copies and non-activity rows prove nothing.
export function heldRunComplete(digest, items) {
  if (!Number.isFinite(digest.rows) || digest.rows <= 0) return false;
  const sequences = new Set(items
    .filter(isActivityItem)
    .map((item) => Number(item.data.sequence))
    .filter((sequence) => sequence >= digest.from_sequence && sequence <= digest.through_sequence));
  return sequences.has(digest.from_sequence) && sequences.has(digest.through_sequence)
    && sequences.size >= digest.rows;
}

const sequenceOf = (activity) => (Number.isFinite(activity.sequence) ? activity.sequence : NaN);

/// The span of the conversation a run in hand covers, or nothing for a run
/// rendered without sequences (the tests, and the initial-message row): with no
/// sequences there is nothing a digest could be matched against.
function heldSpan(activities) {
  const sequences = activities.map(sequenceOf).filter(Number.isFinite);
  if (!sequences.length) return null;
  return { oldest: Math.min(...sequences), newest: Math.max(...sequences) };
}

/// Every digest whose run overlaps the one in hand. More than one is ordinary:
/// the bridge cuts its runs at every stored message and lifecycle event, and a
/// fold on this side holds all of them between two things that were said.
export function digestsOver(digests, span) {
  if (!span) return [];
  return (digests || []).filter(
    (digest) => digest.from_sequence <= span.newest && digest.through_sequence >= span.oldest,
  );
}

/// How many rows a digest counted. A bridge from before the rows census sends
/// only the calls, and that number is the nearest it has to the truth.
const rowsCountedBy = (digest) => digest.rows ?? digest.tool_calls ?? 0;

/// The newest call any covering digest recorded, shaped like a row in hand.
///
/// A call whose summary the daemon never held has no line to give, so it is no
/// line at all and the run falls back to its latest row — a blank head reads as
/// a bug, where the latest row reads as what the agent is doing.
function digestLastCall(covering) {
  const calls = covering.map((digest) => digest.last_tool_call).filter((call) => call && call.summary);
  if (!calls.length) return null;
  const newest = calls.reduce((latest, call) => (call.sequence > latest.sequence ? call : latest));
  return { sequence: newest.sequence, meat: firstLine(newest.summary), outcome: newest.outcome, createdAt: newest.created_at };
}

/// The newest call the run holds, by sequence rather than by position.
///
/// A call that spawned a subagent stands for everything that subagent did, so
/// the calls of two subagents working at once interleave: the last call in the
/// list is not the last call the agent made.
function newestHeldCall(toolCalls) {
  if (!toolCalls.length) return null;
  return toolCalls.reduce((latest, call) => (call.sequence > latest.sequence ? call : latest));
}

const newestCall = (held, counted) =>
  !held || (counted && counted.sequence > held.sequence) ? counted : held;

const lineOf = (source) => ({
  meat: (source && source.meat) || "",
  outcome: source && source.outcome,
  createdAt: (source && source.createdAt) ?? null,
});

/// The four printed values of a head, which are one reading of one thing.
///
/// A call's line wears a call's glyph wherever the line came from — the run's
/// own rows or a digest — because a run that trails off into thinking still
/// says what the agent last DID, and the thought's glyph beside a Bash line
/// reads as the wrong row. A status line newer than that call is the news and
/// takes the head from it. A run with neither falls back to its latest row
/// whole: that row's words, and that row's glyph.
function headOf(call, statusLine, latest) {
  const statusIsNews = statusLine && !(call?.sequence > statusLine.sequence);
  if (statusIsNews) return { icon: statusLine.icon || "", ...lineOf(statusLine) };
  if (call) return { icon: EVENT_META.tool_use.icon, ...lineOf(call) };
  return { icon: (latest && latest.icon) || "", ...lineOf(latest) };
}

/// What one folded run prints: how many rows it holds, and the last call's
/// line, mark, time and glyph.
///
/// The count is every row of the run — calls, thoughts, narration, background
/// tasks — summed over every digest the run reaches, plus the held rows
/// outside those digests. A call that spawned a subagent also stands for
/// its child's rows.
///
/// A run no digest reaches — one written entirely after the page, or a
/// conversation shipped whole — counts the rows in hand. The line is the newest
/// status line or call, held or recorded by a digest, then the latest row.
export function activityRunSummary(digests, runEntries) {
  const activities = runEntries.map((entry) => entry.activity).filter(Boolean);
  const toolCalls = activities.flatMap((activity) => activity.toolCalls || []);
  const rows = activities.flatMap((activity) => activity.rows || []);
  const covering = digestsOver(digests || [], heldSpan([...activities, ...rows]));
  const counted = covering.reduce((total, digest) => total + rowsCountedBy(digest), 0);
  const count = counted + rows.filter((row) => !digestCovering(covering, sequenceOf(row))).length;
  const call = newestCall(newestHeldCall(toolCalls), digestLastCall(covering));
  const statusLine = activities.findLast((activity) => activity.statusLine);
  return { count: Math.max(count, rows.length), ...headOf(call, statusLine, activities.at(-1)) };
}
