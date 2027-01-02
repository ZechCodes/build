import { alertOutcomeHtml } from "./alertOutcome.js";
import { drawsAlert } from "./alertsDrawn.js";
import { answerRowHtml, interleaveAnswers, threadAnswers } from "./alertReplies.js";
import { agentIconHtml } from "./harnessIcon.js";
import { projectBadgeIdentity } from "./environmentIdentity.js";
import { agentModelBadgeHtml } from "./agentModelBadge.js";
import { replyQuoteHtml } from "./replyQuote.js";
import { replyExcerpt } from "./replyComposer.js";
import { messageButtonsHtml } from "./copyButton.js";
import { agentName, projectAgentName } from "./agentName.js";
import { isAgentMessage } from "./unreadAnchor.js";
import { esc } from "./text.js";
import { markdownHtml } from "./markdown.js";
import { trackDraftInput } from "./draftEdits.js";
import { referenceIndexVersion } from "./referenceIndex.js";
import { conversationRoute, hashFromRoute } from "./router.js";
import { KEYED_LIST_ATTRIBUTE, RENDERED_FOLD_ATTRIBUTE, patchElement, patchInnerHtml } from "./domPatch.js";
import { patchList, rekeyEntry } from "./patchList.js";
import { followConversation, paintKeepingPlace, readerIsMoving, readingBottom, writeScrollTop } from "./paintKeepingPlace.js";
import { createActivityPreviewMotion, paintActivityPreview } from "./activityPreviewMotion.js";
import { paintRunsShowingLatest } from "./activityRunScroll.js";
import { EVENT_META, eventLabel, isStartupEvent } from "./threadEvents.js";
import { ACTIVITY_PREVIEW_ROWS, FULL_ACTIVITY_PREVIEW_ROWS, activityRunSummary, digestCovering, digestsOver, firstLine, heldRunComplete, mergeActivityDigests } from "./activityDigest.js";
import { EARLIER_ENTRY, sliceTimeline } from "./timelineSlice.js";
import {
  autoGrow,
  composerHtml,
  composerPartIds,
  mountComposerAttachments,
  paintPrimaryButton,
  focusFieldFromRuntime,
  keepFieldFocusOnSend,
} from "./composer.js";
import { primaryAction } from "./composerAction.js";
import { mountComposerExpansion } from "./composerExpansion.js";
import { mountVoiceMessage } from "./voiceMessage.js";
import { fieldTraits } from "./fieldTraits.js";
import { mountSplitMenu } from "./splitButton.js";
import { outcomeMarkHtml, troubleMarkHtml } from "./outcomeMark.js";
import { providerLabel } from "./modelPicker.js";
import { viewingContextChipsHtml } from "./viewingContext.js";
import { contextGateHtml } from "./chatContextGate.js";
import { watchArrivals } from "./chatArrival.js";
import { ICON_CHAT, ICON_CHECK } from "./icons.js";
import {
  deliveryIssueHeadHtml, hasDeliveryIssue, isUnconfirmedRecording, unconfirmedRecordingActionsHtml, undeliveredPostActionsHtml,
} from "./undeliveredPost.js";
import { createAttachmentStates } from "./attachmentStates.js";
import { attachmentListHtml } from "./attachmentTiles.js";
import { wireAttachmentTiles } from "./threadAttachments.js";
import { setMotionRowHtml } from "./motion.js";
import { setAttr } from "../dom.js";
import { taskCardHtml } from "./trackerMessageCard.js";
import { taskActionLineHtml, taskActionLineText } from "./trackerActionLine.js";
import { chatTaskNoticeOf, noticeTrouble, taskNoticeLineHtml } from "./trackerNotice.js";
import { noticeLineText } from "./trackerNoticeWords.js";
import { threadTaskEvents } from "./threadTaskEvents.js";
import { scrollWithin } from "./scrollWithin.js";
import { buildNoticeLine } from "./buildNoticeLine.js";
import { activityLineHtml } from "./activityLine.js";
import { eventIcon, noticeIcon, taskIcon } from "./activityIcons.js";
import { compactAgentMessage } from "./conversationDetail.js";
import { cacheMessageSecrets, messageSecretsHtml, provisionalSecrets, secretSummary } from "./sentSecrets.js";
import {
  chatAvatarHtml, chatDateDividerHtml, chatDayKey, chatMessageHeadHtml, chatSpeakerHtml, chatTimeHtml, chatUnreadDividerHtml,
  continuesSpeakerRun, refreshChatTimes,
} from "./chatPresentation.js";

export { secretChipLabel, secretTtlLabel } from "./secretLabels.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function ordinal(day) {
  const lastTwoDigits = day % 100;
  if (lastTwoDigits >= 11 && lastTwoDigits <= 13) return `${day}th`;
  return `${day}${({ 1: "st", 2: "nd", 3: "rd" })[day % 10] || "th"}`;
}

function calendarDayNumber(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

// eslint-disable-next-line complexity -- ratchet: formatRelativeDate is at 19, cap 10 — reduce it, then drop this line
export function formatRelativeDate(value, nowValue = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const now = nowValue instanceof Date ? nowValue : new Date(nowValue);
  if (Number.isNaN(date.getTime()) || Number.isNaN(now.getTime())) return "";

  const elapsed = now.getTime() - date.getTime();
  if (elapsed >= 0 && elapsed < MINUTE_MS) return "Just now";
  if (elapsed >= 0 && elapsed < HOUR_MS) {
    const minutes = Math.floor(elapsed / MINUTE_MS);
    return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  }
  if (elapsed >= 0 && elapsed < DAY_MS) {
    const hours = Math.floor(elapsed / HOUR_MS);
    return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }

  const daysAgo = calendarDayNumber(now) - calendarDayNumber(date);
  if (daysAgo === 1) {
    const options = date.getMinutes()
      ? { hour: "numeric", minute: "2-digit" }
      : { hour: "numeric" };
    const time = date.toLocaleTimeString("en-US", options).replace(/\s/g, "").toLowerCase();
    return `Yesterday at ${time}`;
  }
  if (daysAgo > 1 && daysAgo < 7) {
    return date.toLocaleDateString("en-US", { weekday: "long" });
  }

  const month = date.toLocaleDateString("en-US", { month: "long" });
  const label = `${month} ${ordinal(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}

function timeHtml(createdAt) {
  if (!createdAt) return "";
  const label = formatRelativeDate(createdAt);
  if (!label) return "";
  return `<time data-thread-time datetime="${esc(createdAt)}">${esc(label)}</time>`;
}

/** Advance the rendered dates without repainting the conversation or its rows. */
export function refreshThreadTimes(root, now = Date.now()) {
  for (const element of root.querySelectorAll("time[data-thread-time]")) {
    const label = formatRelativeDate(element.getAttribute("datetime"), now);
    // timeHtml owns these nodes and gives each one a single text child.
    if (element.textContent !== label) element.firstChild.nodeValue = label;
  }
  // The time beside a speaker and the name of a day are the conversation's
  // furniture (core/chatPresentation.js), and keep time the same way.
  refreshChatTimes(root, now);
}

// A conversation is held as a WINDOW over it: the newest items, widened
// upwards as the reader scrolls back. The record on disk is that window
// (core/conversationCache.js) and the sync layer is what fills it; what the
// surfaces still name here is how much of one an answer is asked to carry.
//
// How much conversation a first load asks for. The daemon clamps whatever it
// hears, so this is a request rather than a promise — but it has to be made:
// a read that names no bound gets the conversation whole, which is the only
// answer a client written before paging could reconcile.
export const FIRST_PAGE_ITEMS = 20;

export const THREAD_RECORD_KIND = "thread";

// What a MUTATION asks its answer to carry. Every mutation RPC answers with
// the whole entity, conversation included, and no caller here reads that
// answer — the refresh that follows is what paints. The page is asked for
// anyway: an answer nobody reads must still not grow with the conversation,
// and a call that names no bound gets every item it ever held. A cursor is no
// use here, since the answer has to stand on its own for whoever starts
// reading it.
export const MUTATION_THREAD_PAGE = Object.freeze({ thread_limit: FIRST_PAGE_ITEMS });

// What a surface asks for when it renders no conversation at all but still
// polls a detail RPC — the branch surface, whose conversation is the rail's
// beside it, and the console, which wants only a directory to stand in. Naming
// no bound would ship every item the conversation ever held on every tick; the
// smallest page the daemon will cut still carries the bounded fields off the
// thread these surfaces do read (the diff revision a comment anchors to).
export const SMALLEST_THREAD_PAGE = Object.freeze({ thread_limit: 1 });

// ─── Provisional items ───────────────────────────────────────────────────────
//
// A message sent from this tab is on the conversation the moment it is written,
// and the wire says so a round trip later. In between it stands in the thread
// record itself — the same record every other item is in, because a view that
// kept a second store would have to merge the two on every paint and would
// still show the two out of order.
//
// It is held under the OPERATION carrying it rather than under a sequence,
// since it has none: the conversation's counter belongs to the bridge. When the
// post is acknowledged the sequence it was written at is stamped on, which is
// what puts the message in its place in the order — but the key does not move,
// because the stand-in is still a stand-in until the item itself arrives.

const PROVISIONAL_KEY_PREFIX = "provisional:";

/** The key the record holds a sent-but-unechoed message under. */
export const provisionalItemKey = (operationId) => `${PROVISIONAL_KEY_PREFIX}${operationId}`;

/** Whether an item is this tab's own stand-in rather than the conversation's.
 *  An item off the wire names the operation that made it too; what makes this
 *  one provisional is that nothing has confirmed it yet. */
const isProvisionalMessage = (message) => message?.provisional === true && Boolean(message.operation_id);
export const isProvisionalItem = (item) => isProvisionalMessage(item?.data);

/** A send the reader can still take back: one the bridge never confirmed, or
 *  one it recorded as failed. An uncertain message the bridge has numbered is
 *  history, however its delivery ended. */
export const isUndeliveredPost = (message) => hasDeliveryIssue(message)
  && isReaderMessage(message) && !message.from_task
  && (message.sequence == null || message.delivery_status === "failed");

/** A numbered post whose recording may never have been heard. It is history,
 *  so it is only ever copied, never retried or dismissed (#295). */
export const isRecoverableRecording = (message) => message?.sequence != null
  && isUnconfirmedRecording(message) && isReaderMessage(message) && !message.from_task;

export const isDismissedPost = (item) => item.type === "message" && item.data?.delivery_status === "dismissed";

/** The key an item is held under: its sequence, or the operation standing in
 *  for one. */
export const threadItemKey = (item) =>
  isProvisionalItem(item) ? provisionalItemKey(item.data.operation_id) : String(item?.data?.sequence ?? "");

/** The message the panel draws while the post carrying it is in flight. */
export const provisionalThreadItem = ({ operationId, message = {}, sequence = null, deliveryStatus = "queued" }) => ({
  type: "message",
  data: {
    role: "user",
    provisional: true,
    operation_id: operationId,
    sequence,
    body: message.body || "",
    attachments: message.attachments || [],
    ...provisionalSecrets(message),
    ...(message.viewing_context ? { viewing_context: message.viewing_context } : {}),
    ...(message.reply_to ? { reply_to: message.reply_to } : {}),
    created_at: new Date().toISOString(),
    delivery_status: deliveryStatus,
  },
});

/** Where an item sits in the record. A provisional item with no sequence yet
 *  is newer than everything the bridge has counted, which is where the reader
 *  just put it. */
const orderingSequence = (item) => {
  const held = item?.data?.sequence;
  const sequence = held == null ? NaN : Number(held);
  return Number.isFinite(sequence) ? sequence : Number.MAX_SAFE_INTEGER;
};

/** Whether an arriving item is the real one behind a stand-in.
 *
 *  The operation it names, first and normally: a message posted under one
 *  wears it on the item, on a page and on a push alike (bridge
 *  `ThreadMessage.operation_id`), which is the only thing that can say "these
 *  are your own words coming back" — the sequence belongs to the bridge and
 *  the browser had none to wait under.
 *
 *  The sequence the post was acknowledged at, second: a daemon that took the
 *  post without binding it to an operation says nothing on the item, and the
 *  receipt is then all there is to match on. */
const standsInFor = (provisional, arrived) => {
  if (provisional.data.retired_post_thread_id) return false;
  const operationId = arrived?.data?.operation_id;
  if (operationId && operationId === provisional.data.operation_id) return true;
  const sequence = provisional.data.sequence;
  return sequence != null && arrived?.data?.sequence === sequence;
};

/** The newest counter value an item wears: the one it was made at, or the one
 *  its latest change in place took (bridge `ThreadItem::latest_sequence`). */
export const latestItemSequence = (item) =>
  Math.max(Number(item?.data?.sequence || 0), Number(item?.data?.updated_sequence || 0));

/** Whether an arriving copy of an item is older than the one held. A push and
 *  a page can cross (#142): the page read before a change, the push after it,
 *  and whichever lands second must not take the change back. */
const olderThanHeld = (arrived, held) => !!held && latestItemSequence(arrived) < latestItemSequence(held);

/**
 * The record's items after an arrival.
 *
 * Held by key, so a re-shipped item replaces the copy in hand rather than
 * doubling it — unless the copy in hand is the newer — and a stand-in leaves
 * as its own message arrives. Sorted by sequence, because neither a push nor a
 * page promises an order and the reader's own message has no sequence to
 * arrive in.
 */
export function mergeThreadItems(held = [], arriving = []) {
  const byKey = new Map();
  // The stand-ins alone, so an arrival is not looked for among everything held.
  const standIns = new Map();
  const put = (item) => {
    const key = threadItemKey(item);
    byKey.set(key, item);
    if (isProvisionalItem(item)) standIns.set(key, item);
  };
  held.forEach(put);
  for (const arrived of arriving) {
    for (const [key, item] of standIns) {
      if (standsInFor(item, arrived) && standIns.delete(key)) byKey.delete(key);
    }
    if (!olderThanHeld(arrived, byKey.get(threadItemKey(arrived)))) put(cacheMessageSecrets(arrived));
  }
  return [...byKey.values()].sort((one, other) => orderingSequence(one) - orderingSequence(other));
}

/** A dismissal replaces a held copy. Later paging will find dismissals
 *  outside the window as part of the page that covers them. */
export function mergeHeldDismissals(window, dismissals) {
  const held = window.items;
  if (!dismissals?.length) return held;
  const floor = threadWindowFloor(window);
  const through = held.findLast(isWireItem)?.data?.sequence ?? 0;
  const covered = (item) => item.data.sequence >= floor && item.data.sequence <= through;
  const markers = dismissals.filter(isDismissedPost);
  const detached = markers.filter((item) => !covered(item));
  // A receipt can settle a local send even after a newer window moved past it.
  // The marker will arrive with the page covering the original creation.
  const standIns = held.filter(isProvisionalItem);
  const kept = detached.length ? held.filter((item) =>
    !isProvisionalItem(item) || !detached.some((marker) => standsInFor(item, marker))) : held;
  const keys = new Set(held.map(threadItemKey));
  const matching = markers.filter((item) => covered(item)
    && (keys.has(threadItemKey(item)) || standIns.some((post) => standsInFor(post, item))));
  if (matching.length) return mergeThreadItems(kept, matching);
  return kept.length === held.length ? held : kept;
}

/** The items without one operation's stand-in — a send the bridge refused. The
 *  list itself where it holds none, so a caller can tell nothing happened. */
export function withoutProvisionalItem(items = [], operationId, { keepRetired = false } = {}) {
  const key = provisionalItemKey(operationId);
  const kept = items.filter((item) => threadItemKey(item) !== key || (keepRetired && item.data.retired_post_thread_id));
  return kept.length === items.length ? items : kept;
}

/** The items with the sequence a post was acknowledged at stamped onto the
 *  stand-in waiting for it, and re-seated where that sequence puts it. The list
 *  itself where it holds no such stand-in, so a caller can tell nothing
 *  happened.
 *
 *  A message that came back before its receipt, from a bridge that names no
 *  operation on it, is only recognised here: the stand-in leaves, because two
 *  rows at one sequence cannot both be drawn (#2247).
 *
 *  Re-seated rather than left in place, because until the receipt lands the
 *  stand-in is ordered LAST: an agent's reply arriving in between takes a
 *  higher sequence than the message it is a reply to, and leaving the stand-in
 *  where it stood would draw the reader's own words under the answer to them. */
export function acknowledgeProvisionalItem(items = [], operationId, sequence, deliveryStatus = "sent") {
  const key = provisionalItemKey(operationId);
  const entry = items.find((item) => threadItemKey(item) === key && !item.data.retired_post_thread_id);
  if (!entry) return items;
  const acknowledged = { ...entry, data: { ...entry.data, sequence, delivery_status: deliveryStatus } };
  if (items.some((item) => isWireItem(item) && standsInFor(acknowledged, item))) {
    return items.filter((item) => item !== entry);
  }
  return items
    .map((item) => (item === entry ? acknowledged : item))
    .sort((one, other) => orderingSequence(one) - orderingSequence(other));
}

/**
 * The panel's view of one conversation's record.
 *
 * It holds no conversation of its own any more: the record is the conversation
 * (core/conversationCache.js), and this is the shape the timeline is drawn
 * from, kept beside the controller that owns the panel so a repaint does not
 * have to go back to disk. `seedWindow` opens a record into it, and every
 * write to that record opens it again.
 */
export function createThreadCache() {
  let accumulatedItems = [];
  // What each activity run that touches the window totals, keyed by the run's
  // first sequence. A page ships a bounded slice of a run and says here what
  // the whole of it came to.
  let activityDigests = [];
  // Whether there is conversation above the window. Only a paged answer knows,
  // and the record remembers what the last one said.
  let olderItemsRemain = false;
  // The newest counter value the record has taken delivery of — the cursor the
  // sync layer reads forward from, and what a repaint is measured against.
  let deliveredSequence = 0;
  // How long the conversation is, where the wire has said.
  let knownTotalItems = null;
  // What the record knows about where the stored conversation starts: the
  // bridge's retained floor, and the floor a check found nothing before
  // (core/historyStart.js). And where the reader's own messages are, above the
  // window too (core/userMessageMarks.js).
  let historyBounds = {};

  const highestCursorSequence = (items) =>
    items.reduce(
      (highest, item) => isWireItem(item) ? Math.max(highest, latestItemSequence(item)) : highest,
      0,
    );

  const forgetTheWindow = () => {
    accumulatedItems = [];
    activityDigests = [];
    olderItemsRemain = false;
    deliveredSequence = 0;
    knownTotalItems = null;
    historyBounds = {};
  };

  return {
    // Extra params for the next thread.page: the seek for the page above the
    // window, or nothing while there is no window to widen.
    olderPageParam() {
      const before_sequence = threadPageFloor(accumulatedItems, activityDigests);
      return before_sequence == null ? null : { before_sequence };
    },
    // Whether asking for that page is worth it — the daemon's own answer.
    hasOlderItems() {
      return olderItemsRemain;
    },
    // The oldest sequence the window holds, or null while it holds no window
    // at all. What a read report is measured against: reaching the end of a
    // window says the reader was shown what is in it, and nothing about the
    // conversation below. Null is the honest answer for a conversation that
    // arrived whole, where the end of what is held IS the end.
    windowFloorSequence() {
      return accumulatedItems.find(isWireItem)?.data?.sequence ?? null;
    },
    reset() {
      forgetTheWindow();
    },
    // The window as it stands.
    readWindow() {
      if (!accumulatedItems.length) return null;
      return { items: accumulatedItems, olderItemsRemain, deliveredSequence, knownTotalItems, activityDigests, ...historyBounds };
    },
    // Open a record's window. The record is the conversation, so this replaces
    // whatever was held rather than merging into it — including the reader's
    // own widening, which is written back to the record before it gets here.
    // Answers whether there is a conversation to draw.
    seedWindow(saved) {
      if (!saved || !Array.isArray(saved.items) || !saved.items.length) {
        forgetTheWindow();
        return false;
      }
      accumulatedItems = [...saved.items];
      olderItemsRemain = !!saved.olderItemsRemain;
      deliveredSequence = saved.deliveredSequence ?? highestCursorSequence(accumulatedItems);
      knownTotalItems = saved.knownTotalItems ?? null;
      activityDigests = saved.activityDigests || [];
      historyBounds = { historyStartSequence: saved.historyStartSequence, historyCheckedFrom: saved.historyCheckedFrom,
        userMarks: saved.userMarks, forwardFrom: saved.forwardFrom, catchingUpThrough: saved.catchingUpThrough };
      return true;
    },
  };
}

/** The page above a folded run starts before the run itself, so scrolling
 * history never walks through the activity rows its digest already covers. */
export const isWireItem = (item) => Boolean(item?.data) && !isProvisionalItem(item);

export function threadPageFloor(items = [], digests = []) {
  const first = items.find(isWireItem);
  const sequence = first?.data?.sequence;
  const digest = first?.type === "event" && activityMetaOf(first.data)
    ? digestCovering(digests, sequence) : null;
  return digest ? digest.from_sequence : sequence;
}

/** The oldest wire coverage. A local stand-in does not establish it. */
export function threadWindowFloor(window) {
  return threadPageFloor(window?.items, window?.activityDigests) ?? 0;
}

/** A bare thread payload (a first page fetched out of band, with no cache in
 *  hand) shaped as the saved window seedWindow takes — the background syncer's
 *  way of refreshing a persisted conversation without owning one. Null for a
 *  payload holding nothing: an empty window is not worth a seed. */
export function windowFromThreadPayload(threadPayload) {
  const items = (threadPayload?.items || []).map(cacheMessageSecrets);
  if (!items.length && !threadPayload?.thread_id) return null;
  const deliveredSequence = items.reduce(
    (highest, item) => Math.max(highest, item.data?.sequence || 0, item.data?.updated_sequence || 0),
    0,
  );
  return {
    items,
    olderItemsRemain: threadPayload.has_more === true,
    deliveredSequence,
    ...(threadPayload.thread_id ? { thread_id: threadPayload.thread_id, thread_generation_revision: threadPayload.thread_generation_revision || 0 } : {}),
    knownTotalItems: threadPayload.thread_total ?? null,
    activityDigests: mergeActivityDigests([], threadPayload),
  };
}

export function currentRevisionId(thread, artifact) {
  const revisions = (thread && thread.revisions) || [];
  return [...revisions].reverse().find((revision) => revision.artifact === artifact)?.id || null;
}

function anchorLabel(anchor) {
  if (!anchor) return "";
  const path = anchor.path || (anchor.artifact === "plan" ? "plan" : "diff");
  const start = anchor.line_start;
  const end = anchor.line_end;
  const lines = start == null ? "" : start === end ? `:${start}` : `:${start}-${end}`;
  const heading = anchor.heading_path && anchor.heading_path.length ? ` · ${anchor.heading_path.join(" › ")}` : "";
  return `<div class="thread-anchor">${esc(path + lines + heading)}${anchor.snippet ? ` · “${esc(anchor.snippet.replace(/\s+/g, " ").slice(0, 120))}”` : ""}</div>`;
}

// What the bridge called a harness before it had wire tokens for them. Kept so
// a conversation recorded then still reads as the harness it ran on.
const LEGACY_PROVIDER_IDS = { "Codex CLI": "codex", Claude: "claude" };

function harnessLabel(thread, override) {
  const raw = override || (thread && thread.sessions && thread.sessions.at(-1)?.provider) || "";
  return providerLabel(LEGACY_PROVIDER_IDS[raw] || raw);
}

/// Everything a reference carries besides its kind, and the dataset key each
/// rides on. One table, read forwards by the render and backwards by the
/// wiring, so a field written onto a chip cannot be forgotten on the way back
/// off it — which is how a reference lost the line it pointed at.
const LINK_FIELDS = Object.freeze([
  { field: "path", data: "path" },
  { field: "task_id", data: "taskId" },
  { field: "plan_id", data: "planId" },
  { field: "stage_id", data: "stageId" },
  { field: "implementation_id", data: "implementationId" },
  { field: "run_id", data: "runId" },
  { field: "worktree_id", data: "worktreeId" },
  { field: "sha", data: "sha" },
]);

/// The attribute a dataset key is written as: `taskId` rides on
/// `data-task-id`, which is the one rule the DOM already has for the pair.
const datasetAttribute = (data) => `data-${data.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

/// What a reference is worth writing onto its chip. An empty string and a
/// missing field say the same nothing.
const linkFieldWritten = (value) => value != null && value !== "";

function linkAttributes(link) {
  return [
    `data-kind="${esc(link.kind || "")}"`,
    ...LINK_FIELDS.filter(({ field }) => linkFieldWritten(link[field])).map(
      ({ field, data }) => `${datasetAttribute(data)}="${esc(link[field])}"`,
    ),
  ].join(" ");
}

/// What a chip reads back off itself when it is pressed — the reference the
/// render was given, as far as the table carries it.
const linkFromDataset = (dataset) => LINK_FIELDS.reduce(
  (link, { field, data }) => (dataset[data] ? { ...link, [field]: dataset[data] } : link),
  { kind: dataset.kind },
);

/// The fields a reference is named by, best first.
const LABEL_FIELDS = ["path", "implementation_id", "run_id", "worktree_id", "sha"];

/// Kinds a stored conversation may still carry but nothing writes any more:
/// agents no longer attach file links, and the recovery agent is gone. They
/// draw no chip — there is nowhere left for one to go.
const RETIRED_LINK_KINDS = new Set(["file", "recovery"]);

const linkLocation = (link) => LABEL_FIELDS.map((field) => link[field]).find(Boolean) || "Open";

/// One reference, as the chip under a message: a button that opens the work
/// item it names.
function linkChipHtml(link) {
  return `<button type="button" class="thread-reference" ${linkAttributes(link)}>${esc(linkLocation(link))}</button>`;
}

function linksHtml(links) {
  const shown = (links || []).filter((link) => link && !RETIRED_LINK_KINDS.has(link.kind));
  if (!shown.length) return "";
  return `<div class="thread-references">${shown.map(linkChipHtml).join("")}</div>`;
}

/** UI state owned by one canonical conversation inside one application/device
 * repository. Keeping these maps behind an instance prevents equal attachment
 * paths and offer ids in unrelated scopes from becoming the same browser state. */
export function createThreadState({ ownerId = "" } = {}) {
  const attachments = createAttachmentStates();
  const pendingChoices = new Map();
  const sendingChoices = new Set();
  const openSentMessages = new Set();
  const openArrivals = new Set();
  const openCompactMessages = new Set();
  const lostPostEdits = new Map();
  let live = true;

  return Object.freeze({
    ownerId,
    active: () => live,
    ...attachments,
    sentIsOpen: (key) => openSentMessages.has(key),
    openSentMessage(key, open) {
      if (!live) return;
      if (open) openSentMessages.add(key);
      else openSentMessages.delete(key);
    },
    arrivalIsOpen: (key) => openArrivals.has(key),
    openArrival(key, open) {
      if (!live) return;
      if (open) openArrivals.add(key);
      else openArrivals.delete(key);
    },
    compactMessageIsOpen: (key) => openCompactMessages.has(key),
    openCompactMessage(key, open) {
      if (!live) return;
      if (open) openCompactMessages.add(key);
      else openCompactMessages.delete(key);
    },
    lostPostEdit: (operationId) => lostPostEdits.get(operationId),
    rememberLostPostEdit(operationId, edit) {
      if (live) lostPostEdits.set(operationId, edit);
    },
    choice: (key) => pendingChoices.get(key) || new Set(),
    choose(key, optionIds) {
      if (live) pendingChoices.set(key, new Set(optionIds));
    },
    isSending: (key) => sendingChoices.has(key),
    beginSending(key) {
      if (live) sendingChoices.add(key);
    },
    finishSending(key, accepted) {
      if (!live) return false;
      sendingChoices.delete(key);
      if (accepted) pendingChoices.delete(key);
      return true;
    },
    snapshot() {
      const picks = [...pendingChoices].map(([key, chosen]) => `${key}=${[...chosen].sort().join(",")}`);
      return { choiceState: picks.sort().join("|"), sending: [...sendingChoices].sort().join("|") };
    },
    dispose() {
      live = false;
      attachments.disposeAttachments();
      pendingChoices.clear();
      sendingChoices.clear();
      openSentMessages.clear();
      openArrivals.clear();
      openCompactMessages.clear();
      lostPostEdits.clear();
    },
  });
}

/// The files a message came with.
///
/// An image is shown, not linked: the reason to attach a screenshot is that
/// looking at it IS the message, and a chip reading "screenshot.png" makes the
/// reader click to find out what they were told. Everything else is a chip that
/// downloads, since the browser has nothing useful to do with a tarball.
///
/// `src` is left empty here and filled by [`wireThreadAttachments`] — the
/// timeline is a string, and the bytes are a round trip away. What each fetch
/// answered is in the thread state, so a repaint of the same conversation is
/// the same markup down to the placeholder a picture stands behind.
const attachmentsHtml = (attachments, threadState) => attachmentListHtml(attachments, { stateOf: threadState.tileState });

function messageAttachmentsHtml(message, threadState) {
  if (!message.retired_post_thread_id) return attachmentsHtml(message.attachments, threadState);
  const names = [...(message.attachments || []).map((file) => file?.name || "file"), ...(message.retired_secret_names || [])];
  return names.map((name) => `<span class="thread-post-note">Attach ${esc(name)} again to send.</span>`).join("");
}

/// What the reader has picked on an offer and not yet sent, keyed by the offer
/// it was picked on.
///
/// Held outside the markup because the conversation repaints every second and a
/// half: a selection lives in the render, so it has to survive one — the same
/// reason the composer's draft is not kept in the DOM either. Dropped once the
/// choice is on the record, which is the moment the chips stop being pressable.
/// What a pick is filed under. Every conversation numbers its messages from
/// one, so the message id alone would put one thread's picks on another's
/// chips the moment the reader switched agents.
const offerKey = (threadId, messageId) => `${threadId || ""}::${messageId || ""}`;

/// What is marked on an offer's chips: what was actually sent, once there is
/// such a thing; what is picked and not yet sent, while it can still be sent;
/// and nothing at all on an offer that went by unanswered — picking is not
/// choosing, so an offer overtaken mid-pick leaves no mark.
const chosenOn = (message, live, key, threadState) => {
  if ((message.selected_options || []).length) return new Set(message.selected_options);
  return live ? threadState.choice(key) : new Set();
};

/// The actions the agent suggested taking in answer to its message.
///
/// An offer closes when it is answered or a later message overtakes it.
/// Sending also disables the controls, but leaves the offer available to
/// retry if the send fails.
function optionsHtml(message, spoken, key, threadState) {
  const options = message.options || [];
  if (!options.length) return "";
  const answered = (message.selected_options || []).length > 0;
  const closed = answered || !spoken;
  const shut = closed || threadState.isSending(key);
  const chosen = chosenOn(message, !shut, key, threadState);
  const chips = options
    .map(
      (option) => `<button type="button" class="thread-option${chosen.has(option.id) ? " chosen" : ""}"
        data-option-id="${esc(option.id)}" aria-pressed="${chosen.has(option.id)}"${shut ? " disabled" : ""}>
        <span class="thread-option-label">${esc(option.label || "")}</span>
      </button>`,
    )
    .join("");
  // The send is dropped once the choice is recorded rather than dimmed with the
  // chips: a shut offer with nothing chosen can still be read as an offer that
  // went by, but an answered one has nothing left to send.
  const send = answered
    ? ""
    : `<button type="button" class="thread-options-send"${shut || !chosen.size ? " disabled" : ""}>Send</button>`;
  return `<div class="thread-options" data-message="${esc(message.id || "")}" data-offer="${esc(key)}" data-offer-closed="${closed}">
    <div class="thread-option-list">${chips}</div>
    ${send}
  </div>`;
}

/// What an agent reported through `done`, in the vocabulary of the event each
/// outcome replaced — so a completion reads as "reported done" with the same
/// tick and the same tone it always did, and a blocker as the blocker it always
/// was. Keyed by the wire token (`bridge/src/thread.rs`, `MessageOutcome`).
const OUTCOME_META = {
  completed: EVENT_META.done,
  blocked: EVENT_META.blocked,
  failed: EVENT_META.run_failed,
};

/// The outcome a message reports, as a marker on the message that reports it.
///
/// An outcome is a status the agent attached to its own words, so the marker
/// rides the card rather than standing beside it as a second record. A token
/// this client has no meta for still marks the message — the reader learns an
/// outcome was reported, in the agent's own token, rather than reading the
/// message as an ordinary reply.
function outcomeMarkerHtml(outcome, agentLabel) {
  if (!outcome) return "";
  const meta = OUTCOME_META[outcome] || { label: String(outcome).replaceAll("_", " "), icon: "•" };
  const label = meta.label.replace(/^Agent\b/, agentLabel);
  return `<div class="thread-outcome ${meta.tone || ""}" data-outcome="${esc(outcome)}">
    <span class="thread-outcome-icon" aria-hidden="true">${esc(meta.icon)}</span>
    <strong>${esc(label)}</strong>
  </div>`;
}

const messageContextHtml = (message) => message.viewing_context?.items?.length
  ? `<div class="message-viewing-context">${viewingContextChipsHtml(message.viewing_context)}</div>` : "";

const DELIVERY_STATUS_META = {
  sending: { label: "Sending", description: "Sending to Build" },
  queued: { label: "Queued", description: "Queued for the agent" },
  submitted: { label: "Queued", description: "Queued for the agent" },
  sent: { label: "Sent", description: "Sent to the agent" },
  seen: { label: "Seen", description: "Seen by the agent" },
};

function deliveryStatusHtml(message) {
  const token = message.delivery_status;
  const meta = DELIVERY_STATUS_META[token];
  if (meta) {
    return `<span class="thread-status delivery-status ${esc(token)}" data-delivery-status="${esc(token)}" role="status" aria-label="${esc(meta.description)}">${esc(meta.label)}</span>`;
  }
  // Threads written before native delivery receipts retain their historical
  // read marker. New bridges provide delivery_status, including `sent` when
  // the provider cannot report that an agent has seen a message.
  return `<span class="thread-status" role="img" aria-label="${message.seen_at ? "Read" : "Sent"}">${ICON_CHECK}${message.seen_at ? ICON_CHECK : ""}</span>`;
}


function messageFooterHtml(message) {
  // The delivery report is about a send the reader made: a message that arrived
  // from another agent is on the user's role and was nobody's send but the
  // sender's, so it has no foot at all. The time is said once, beside the
  // speaker (#1664), and so is an issue with the delivery (#211).
  const said = message.role === "user" && !message.from_agent && !hasDeliveryIssue(message);
  const status = said ? deliveryStatusHtml(message) : "";
  return status ? `<div class="thread-message-footer">${status}</div>` : "";
}

function postEditorHtml(message) {
  if (message.local_post.message?.option_reply) return "";
  const optionalText = message.attachments?.length || message.secret_ids?.length;
  return `<details class="thread-post-editor">
    <summary class="thread-post-action" data-thread-post-action="edit">Edit</summary>
    <form>
      <textarea rows="3" aria-label="Edit message" ${fieldTraits("prose")}${optionalText ? "" : " required"}>\n${esc(message.body || "")}</textarea>
      <div class="thread-post-editor-buttons">
        <button type="button" class="btn mini" data-thread-post-cancel>Cancel</button>
        <button type="submit" class="btn mini primary">Save</button>
      </div>
    </form>
  </details>`;
}

function localPostActionsHtml(message, { threadState, canDismissFailed }) {
  if (isUndeliveredPost(message)) {
    const resolvable = message.sequence == null ? message.provisional && message.operation_id : canDismissFailed;
    return resolvable ? undeliveredPostActionsHtml(message, { canRetry: retryableLocalPost(message) }) : "";
  }
  if (isRecoverableRecording(message)) return unconfirmedRecordingActionsHtml(message);
  if (!message.operation_id) return "";
  const lostEdit = threadState.lostPostEdit(message.operation_id);
  const actions = message.provisional ? postButtonsHtml(message) : "";
  const contents = actions + lostPostEditHtml(message, lostEdit?.body);
  return contents ? `<div class="thread-post-actions" data-thread-local-post="${esc(message.operation_id)}">${contents}</div>` : "";
}

function lostPostEditHtml(message, body) {
  if (body === undefined) return "";
  const note = message.sequence == null ? "Sending started with the original text." : "Sent with the original text.";
  const copy = body ? '<button type="button" class="thread-post-action" data-thread-post-action="copy-edit">Copy to draft</button>' : "";
  return `<span class="thread-post-note" role="status">${note}</span>${copy}`;
}

const editablePost = (message) => message.delivery_status === "sending" && message.local_post?.attempted === false;

export const retryableLocalPost = (message) => message.local_post && message.local_post.retryable !== false
  && message.legacy_post !== "restore" && ["uncertain", "failed"].includes(message.delivery_status);

function postButtonsHtml(message) {
  if (!message.local_post) return "";
  if (editablePost(message)) {
    return `${postEditorHtml(message)}<button type="button" class="thread-post-action" data-thread-post-action="delete">Delete</button>`;
  }
  return "";
}

const resolvedRevisionHtml = (message) => message.resolved_by_revision
  ? `<div class="thread-message-resolution"><button class="thread-revision-link" data-revision="${esc(message.resolved_by_revision)}">Resolved in ${esc(message.resolved_by_revision)}</button></div>`
  : "";

/// How much of a sender's id a chip can hold. Enough to tell two agents
/// apart at a glance; the whole id is on the label a reader can reach for.
const AGENT_CHIP_CHARS = 4;

/// The mark an attributed message wears: the sender's id, short enough to sit
/// in the avatar's circle, and "Agent" when the id has nothing to show.
function agentChipLabel(id) {
  const trimmed = String(id || "").trim();
  const body = trimmed.includes("-") ? trimmed.slice(trimmed.indexOf("-") + 1) : trimmed;
  const short = body.replace(/[^a-z0-9]/gi, "").slice(0, AGENT_CHIP_CHARS);
  return short ? short.toUpperCase() : "Agent";
}

/// The two sides of a conversation, as the face and the name each message of
/// theirs is headed with (#1664).
///
/// A caller that knows who they are says so — the panel knows the agent's
/// harness and the reader's own name. One that does not gets "You", and the
/// agent under whatever the conversation already calls it.
function speakersOf(speakers, agentLabel, projectBadge) {
  const user = { name: "You", ...speakers?.user };
  const agent = { name: agentLabel || "Agent", ...speakers?.agent };
  return {
    user: { name: user.name, avatarHtml: chatAvatarHtml({ kind: "user" }) },
    agent: {
      name: agent.name,
      avatarHtml: chatAvatarHtml({ kind: "harness", agentId: agent.agentId, provider: agent.provider, isProjectAgent: agent.isProjectAgent, projectBadge, initial: agent.name }),
    },
  };
}

/// Who speaks in a timeline and the moment its times are read against, the two
/// facts every message head is drawn from. The place's badge is its project's.
const speakingAt = (speakers, agentLabel, place, now) => ({
  speakers: speakersOf(speakers, agentLabel, place?.projectBadge),
  now: now ?? Date.now(),
});

// Sender snapshots can predate an agent rename. The current roster supplies
// the provider, while the durable ID identifies both ends of a hand-off.
function correspondent(sender, { place, agentModels }) {
  const agent = agentModels?.[sender.id] || {};
  const owner = sender.owner || {};
  const { deviceId, projectId: current, projectBadge: badge } = place || {};
  const projectId = owner.kind === "project" ? owner.id : current;
  const projectBadge = projectId === current ? badge : projectBadgeIdentity({ deviceId, id: projectId, name: owner.name });
  return { deviceId, projectId, projectBadge, provider: agent.provider, agentId: sender.id,
    isProjectAgent: agent.project_role === "coordinator" };
}

function senderAvatarHtml(sender, context) {
  return chatAvatarHtml({ kind: sender.owner?.kind === "project" ? "project" : "initial",
    initial: topicLabel(sender, context.agentModels?.[sender.id]), speaker: correspondent(sender, context) });
}

/// What a conversation nobody has named is called, so the second half of a
/// reference is always something a reader can aim at.
const UNTITLED_CONVERSATION = "Untitled conversation";

/// What the second link says: the sender's NAME when it has one, else the topic
/// its conversation carries. A name tells the reader which agent wrote; a topic
/// tells them what that agent is on, and the name is the better answer to "who
/// is this".
function topicLabel(reference, agent) {
  // A roster can explicitly clear a name. Only an absent agent needs the
  // sender or recipient snapshot captured with the message.
  const name = agentName(agent || reference);
  if (name) return name;
  if (agent?.project_role === "coordinator") return projectAgentName(reference.owner?.name, agent);
  return String(reference.topic || "").trim() || UNTITLED_CONVERSATION;
}

/// Where the other end of an agent-to-agent message lives: the page its owner
/// is, and the conversation itself.
///
/// The owner names half of the route and the reader's own page names the rest —
/// a workspace belongs to the project whose page the rail is standing on, and
/// every route is written against the machine holding the conversation. A
/// record written before senders carried an owner names no page at all, and
/// none is invented for it.
function conversationLinks(reference, place) {
  const owner = reference.owner;
  if (!owner || !owner.id) return null;
  const workspace = owner.kind === "workspace";
  const projectId = workspace ? place.projectId : owner.id;
  if (!projectId) return null;
  const page = {
    kind: owner.kind,
    projectId,
    deviceId: place.deviceId ?? null,
    workspaceId: workspace ? owner.id : null,
  };
  return {
    name: owner.name || owner.id,
    ownerHref: hashFromRoute(conversationRoute(page)),
    topicHref: hashFromRoute(conversationRoute({ ...page, agentId: reference.id })),
  };
}

/// The sender of a message from before owners rode the wire: four characters of
/// the id, with the whole of it said aloud. It is all such a record holds —
/// there is no page to point at — so it points nowhere.
const senderChipHtml = (id, prefix) =>
  `<span class="${prefix}-chip" role="img" aria-label="Sent by agent ${esc(id)}" title="Sent by agent ${esc(id)}">${esc(agentChipLabel(id))}</span>`;

/// A conversation elsewhere, named as two links: the workspace or project it
/// belongs to, and the conversation on it. One writer, so a message that
/// arrived and a message that was sent say where they point the same way.
function conversationLinksHtml(reference, place, prefix, agentModels = {}) {
  const links = conversationLinks(reference, place);
  if (!links) return senderChipHtml(reference.id, prefix);
  return `<a class="${prefix}-owner" href="${esc(links.ownerHref)}">${esc(links.name)}</a><span class="${prefix}-sep" aria-hidden="true"> › </span><a class="${prefix}-topic" href="${esc(links.topicHref)}"><span class="thread-agent-name">${esc(topicLabel(reference, agentModels[reference.id]))}</span>${agentModelBadgeHtml(agentModels[reference.id])}</a>`;
}

/// Everything inside a message's card. Shared by the reader's own bubble and by
/// the bubble another agent's words arrive in: the two differ in where they sit
/// and what colour they are, and in nothing a message holds.
/// The task a message handed over, drawn as a card above its body.
///
/// Assignment is dispatch: the task arrives as an ordinary message carrying a
/// `from_task` envelope, and the body is that task rendered as prose so a
/// harness that never learns about the envelope still receives the whole of it.
/// Every message carrying one gets a card, whoever sent it — an assignment the
/// user made carries no `from_agent` and one an agent made does — and every
/// message carrying none gets nothing at all, which is every other message.
///
/// Its fold is the arrival fold: the same length, the same measurement, the
/// same press, and the same memory on the thread state. The key is the
/// message's own with a suffix, so an arrival that hands over a task can
/// fold its report and its task independently.
function handedTaskHtml(message, context) {
  const envelope = message.from_task;
  if (!envelope) return "";
  const key = `${messageKey(message)}-task`;
  const bodyId = `thread-task-${esc(key)}`;
  const long = bodyRunsLong(envelope.body);
  const open = !long || context.threadState.arrivalIsOpen(key);
  return taskCardHtml(envelope, {
    place: context.place,
    bodyId,
    folded: !open,
    pressHtml: long ? arrivalPressHtml(key, bodyId, open) : "",
  });
}

/// What a message says beyond the task it hands over. The body of a hand-off
/// is the task rendered as prose — `#12 Title`, the task's body — followed
/// by whatever the sender added, so a harness that never learns about the
/// envelope still receives the whole task. The card above already draws the
/// task, so drawing the body whole would say the task twice; only the part
/// after the prose is the sender's own words. A body that does not start
/// with the prose (an older bridge, a different shape) is drawn whole.
function bodyBeyondTask(body, envelope) {
  if (!envelope) return body;
  const taskBody = String(envelope.body || "").trim();
  const prose = `#${envelope.number ?? ""} ${envelope.title || ""}${taskBody ? `\n\n${taskBody}` : ""}`;
  return body.startsWith(prose) ? body.slice(prose.length).trim() : body;
}

function replyContext(items, canReply, olderOnBridge) {
  const replyTargets = new Map();
  for (const item of items) {
    if (item.type === "message" && item.data?.sequence && !isDismissedPost(item)) replyTargets.set(item.data.sequence, item.data.id);
  }
  const firstSequence = items.find(item => item.data?.sequence)?.data.sequence ?? Infinity;
  return { canReply, olderOnBridge, firstSequence, replyTargets };
}

function messageActionsHtml(message, context, written) {
  const canReply = context.canReply && message.sequence && !message.provisional && !message.retired_post_thread_id;
  const reader = isReaderMessage(message);
  return messageButtonsHtml(reader ? "" : written, canReply ? message.id : null, reader ? null : message.secrets);
}

function messageReplyHtml(message, context) {
  const quote = message.reply_to;
  if (!quote) return "";
  const { message_id, sequence, author, excerpt } = quote;
  const known = context.replyTargets.get(sequence);
  const available = known ? known === message_id : context.olderOnBridge && sequence < context.firstSequence;
  const target = !message.retired_post_thread_id && available ? sequence : null;
  return replyQuoteHtml({ author, excerpt: replyExcerpt(excerpt, [], context.place), target });
}

// Copy uses the original Markdown, even if the card omits a task handoff.
function messageParts(message, agentLabel, context) {
  const written = String(message.body || "");
  const actions = messageActionsHtml(message, context, written);
  const { spoken, offer, threadState } = context;
  const body = bodyBeyondTask(written, message.from_task);
  // `done` is message metadata, not a presentation type: on a thread written
  // before outcomes were message statuses it flags the send that followed the
  // timeline's done event, and such a message renders like every other one.
  // What marks a message is `outcome` — the whole record of a reported outcome.
  // The body IS the report: the agent's `done` summary, in markdown, which is
  // why no card of lists sits under it any more.
  // markdownHtml escapes all input before adding its fixed safe tag set.
  const card = `
      ${messageReplyHtml(message, context)}
      ${outcomeMarkerHtml(message.outcome, agentLabel)}
      ${resolvedRevisionHtml(message)}
      ${anchorLabel(message.anchor)}
      ${messageContextHtml(message)}
      ${handedTaskHtml(message, context)}
      ${body ? `<div class="thread-body markdown"${drawsAlert(message.alert)}>${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ markdownHtml(body, { place: context.place, taskLabelScope: `message:${messageKey(message)}` })}</div>` : ""}
      ${messageAttachmentsHtml(message, threadState)}${messageSecretsHtml(message, context.secretMetadata)}
      ${linksHtml(message.links)}
      ${message.alert ? alertOutcomeHtml(context.place?.deviceId, message.alert, (agentId) => context.agentLabels?.[agentId]) : optionsHtml(message, spoken, offer, threadState)}
      ${messageFooterHtml(message)}${isReaderMessage(message) ? localPostActionsHtml(message, context) : ""}
    `;
  return { written, actions, card };
}

/// How far an arrival is let down the page before it is folded, and roughly
/// how many characters one of those lines holds in the panel.
///
/// The width is an estimate on purpose: what is being answered is "does this
/// bury the conversation", and that question does not get a better answer from
/// measuring the glyphs. The fold itself is the stylesheet's, over the markdown
/// as rendered, so a message that estimates just over the line is folded at its
/// true fifth line and not at a guess.
const ARRIVAL_LINES = 5;
const ARRIVAL_LINE_CHARS = 72;

/// Roughly how many lines of the panel a body will take: every line of the
/// source, plus what each of them wraps into. A blank line counts nothing — it
/// is the space between paragraphs, not a line of words.
const arrivalLineCount = (body) =>
  String(body || "")
    .split("\n")
    .reduce((lines, line) => lines + Math.ceil(line.trim().length / ARRIVAL_LINE_CHARS), 0);

/// Whether a body is long enough to be worth folding. A body that already fits
/// is left whole, and is given no press: there would be nothing behind it.
///
/// A handed-over task's card folds by this same rule and at this same length
/// — it is handed the answer rather than asking again, so there is one reading
/// of "does this bury the conversation" and no second one to drift from it.
const bodyRunsLong = (body) => arrivalLineCount(body) > ARRIVAL_LINES;

/// The press under a folded arrival, which is the whole of the affordance: the
/// two words are swapped by the stylesheet off `aria-expanded`, so the button
/// says one thing at a time and the state is read from one place.
const arrivalPressHtml = (key, cardId, open) =>
  `<button type="button" class="thread-arrival-press" data-arrival-message="${esc(key)}" aria-controls="${cardId}" aria-expanded="${open ? "true" : "false"}"><span class="thread-arrival-more">Show more</span><span class="thread-arrival-less">Show less</span></button>`;

/// A message another agent sent into this conversation.
///
/// It is somebody else speaking, so its head is not a name out of this
/// conversation but the only thing that makes it readable at all, which is
/// where it came from: the workspace or project, and the conversation it was
/// said in. Its face is that sender's, and the time stands beside both.
///
/// What arrives is usually a report, and a report is long: laid into the
/// conversation whole it buries everything said around it. So a long one is
/// folded to its first lines with a press underneath, and what the reader has
/// opened is remembered outside the markup — the same way a sent message
/// remembers it — so a repaint does not shut it under them.
function arrivedMessageHtml(message, context, { written, actions, card }) {
  const key = messageKey(message);
  const cardId = `thread-arrival-${esc(key)}`;
  const long = !context.compact && bodyRunsLong(written);
  const open = !long || context.threadState.arrivalIsOpen(key);
  const sender = `${senderAvatarHtml(message.from_agent, context)}
    <div class="thread-from">${conversationLinksHtml(message.from_agent, context.place, "thread-from", context.agentModels)}${chatTimeHtml(message.created_at, context.now)}</div>`;
  return `<article class="thread-message thread-comment from-agent chat-msg"${agentMessageSequenceAttribute(message, context)}>
    ${chatSpeakerHtml(sender, actions)}
    <div class="thread-comment-card${open ? "" : " thread-arrival-folded"}" id="${cardId}">${card}</div>
    ${long ? arrivalPressHtml(key, cardId, open) : ""}
  </article>`;
}

/// How a message is remembered while the reader has it open — a sent one, an
/// arrival, anything else that folds. The id, which is stable across every
/// repaint; the sequence for a conversation rendered without one.
const messageKey = (message) => String(message.id || message.sequence || "");

const COMPACT_MESSAGE_SELECTOR = "details.thread-compact-message";

const agentMessageSequenceAttribute = (message, { compact }) => compact ? "" : sequenceAttribute(message);

function compactMessagePreview(message, { agentLabels, agentModels, place }) {
  const other = message.sent_to || message.from_agent;
  const direction = message.sent_to ? "To" : "From";
  const agent = agentModels[other.id];
  const name = agentName(agent || other) || agentLabels[other.id] || topicLabel(other, agent);
  const preview = message.body || message.attachments?.length
    ? replyExcerpt(firstLine(message.body), message.attachments, place, undefined, message.secrets)
    : secretSummary(message.secrets);
  return `${direction} ${name}${preview ? ` · ${preview}` : ""}`;
}

function compactMessageHtml(message, agentLabel, context, { icon, meat, createdAt }) {
  const key = messageKey(message);
  return `<details class="thread-compact-message thread-quiet-row" ${RENDERED_FOLD_ATTRIBUTE} data-compact-message="${esc(key)}"${sequenceAttribute(message)}${context.threadState.compactMessageIsOpen(key) ? " open" : ""}>
    ${activityLineHtml({ tag: "summary", icon, textHtml: esc(meat), createdAt, now: context.now })}
    ${messageHtml(message, agentLabel, context)}
  </details>`;
}

/// The second line of a sent message, which is the press that opens it: the
/// first line of what was sent, or — once it is open — the way to shut it
/// again.
const sentPressHtml = (key, bodyId, open, preview) =>
  `<button type="button" class="thread-sent-preview" data-sent-message="${esc(key)}" aria-controls="${bodyId}" aria-expanded="${open ? "true" : "false"}"><span class="thread-sent-first">${esc(preview)}</span><span class="thread-sent-shut">Hide</span></button>`;

/// A message this agent sent to another agent.
///
/// It counts as a message — it breaks the activity around it in two, the way
/// anything said does — but almost none of it is for this reader, who wrote
/// neither the words nor the send. So it is two lines: where it went, and how
/// it opened. The whole of it is one press away.
///
/// Open, the second line is the press that shuts it again rather than the first
/// line a second time: the body underneath already starts with those words.
function sentMessageHtml(message, context) {
  const { place, threadState, agentModels, compact } = context;
  const key = messageKey(message);
  const bodyId = `thread-sent-${esc(key)}`;
  const open = compact || threadState.sentIsOpen(key);
  const body = String(message.body || "");
  const destination = `<div class="thread-sent-head">
    <span class="thread-sent-label">Sent a message to ${agentIconHtml(correspondent(message.sent_to, context), "empty")}${conversationLinksHtml(message.sent_to, place, "thread-sent", agentModels)}</span>
    ${timeHtml(message.created_at)}
  </div>`;
  // markdownHtml escapes all input before adding its fixed safe tag set.
  return `<article class="thread-message thread-sent chat-msg"${agentMessageSequenceAttribute(message, context)}>
    ${chatSpeakerHtml(destination, messageActionsHtml(message, context, body))}
    ${compact ? "" : sentPressHtml(key, bodyId, open, firstLine(body).trim() || secretSummary(message.secrets))}
    <div class="thread-body markdown" id="${bodyId}"${open ? "" : " hidden"}>${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ markdownHtml(body, { place, taskLabelScope: `message:${messageKey(message)}` })}
      ${attachmentsHtml(message.attachments, threadState)}${messageSecretsHtml(message, context.secretMetadata)}
      ${compact ? linksHtml(message.links) : ""}
    </div>
  </article>`;
}

/// Build's own words in an agent's conversation, as ONE line.
///
/// The maintainer: "notifications are a single line left aligned". They were a
/// bubble — the reader's bubble, on the reader's side, in the reader's colour —
/// and a restart notice that says "assume nothing you were doing finished"
/// reads very differently when it looks like the reader typed it.
///
/// Every one of these is written for the AGENT: the restart notice tells it
/// what to distrust, the reminder lists what it still holds. All of that has
/// to reach the agent and none of it has to be on screen, so the body is kept
/// whole behind a press and the line is a summary of it
/// (core/buildNoticeLine.js).
///
/// A notice about a task is the same row with the same look, and its line is
/// the task's (core/trackerNotice.js): the whole of it opens the task, which
/// is a better press than revealing prose about it.
function noticeMessageHtml(message, context) {
  const row = (inner) =>
    `<article class="thread-message thread-task-line thread-notice thread-quiet-row"${sequenceAttribute(message)}${taskAliasAttribute(context.aliases)}>${inner}</article>`;

  if (context.notice) return row(taskNoticeRowHtml(message, context));

  const { text, kind } = buildNoticeLine(message, context);
  const line = (tag) => activityLineHtml({
    tag, icon: noticeIcon(kind), createdAt: message.created_at, now: context.now,
    textHtml: `<span class="thread-task-notice">${markdownHtml(text, { place: context.place, mode: "numbers", ownTask: message.from_task })}</span>`,
  });
  if (!message.body) return row(line("div"));
  // `<details>` and not a button: the browser owns the toggle, which is the
  // keyboard and the screen reader handled without this file re-implementing
  // either. Any notice can be cut off on a phone, so every one opens.
  return row(`<details class="thread-notice-more">
      ${line("summary")}
      <div class="thread-notice-body markdown">${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ markdownHtml(message.body, { place: context.place, taskLabelScope: `message:${messageKey(message)}` })}</div>
    </details>`);
}

function taskNoticeRowHtml(message, { notice, place, workspaces, agentLabels, now }) {
  const failed = noticeTrouble(notice);
  return activityLineHtml({
    icon: taskIcon(notice.action), createdAt: message.created_at, now,
    textHtml: taskNoticeLineHtml(notice, { place, workspaces, agentLabels, projectName: place?.projectName || "" }),
    outcomeHtml: failed ? outcomeMarkHtml("error") : "",
  });
}

/// One message, drawn as whichever of the three things it is: what this agent
/// sent elsewhere, what another agent sent here, or the plain bubble everything
/// else has always been.
///
/// The sequence rides the row: it is how the timeline says which message a row
/// stands for, and how the panel reports what the reader's viewport has reached
/// (`readThroughSequence`).
/// An agent acting on a task, as one line in its own voice.
///
/// Its own row rather than a card inside the ordinary bubble: an agent that
/// files, assigns, moves and comments across a session would otherwise bury
/// what it SAID under its own bookkeeping. The sequence rides it like any
/// other message, so it reads in order and counts as unread.
const taskAliasAttribute = (aliases) => aliases?.length ? ` data-thread-task-aliases="${esc(aliases.join(" "))}"` : "";

function taskActionMessageHtml(message, context) {
  return `<article class="thread-message thread-task-line thread-action thread-quiet-row"${sequenceAttribute(message)}${taskAliasAttribute(context.aliases)}>
    ${activityLineHtml({
      icon: taskIcon(message.task_action.action), createdAt: message.created_at, now: context.now,
      // The same labels the notice line reads, so an agent named once is
      // named the same way in both.
      textHtml: taskActionLineHtml(message.task_action, {
        place: context.place, agentLabels: context.agentLabels, projectName: context.place?.projectName || "",
      }),
    })}
  </article>`;
}


/// The three kinds of message an agent RECEIVES, and the one it sends.
///
/// The maintainer: "Messages to agents and messages from the user are different
/// things and should never look the same. Agents receive 3 kinds of messages:
/// from the user, from other agents, and notifications."
///
/// Named here, once, because the looks they get are mutually exclusive and
/// the readings used to be a ladder of separate conditions that could each be
/// true. That is how Build's restart notice ended up wearing the reader's own
/// bubble on the reader's own side: `from_build` was checked after a special
/// case for one KIND of notice, so the other kind fell through to the bubble
/// every instruction wears.
export const INCOMING_KINDS = Object.freeze({
  /// The reader typed it. Right, and the reader's colour.
  user: "user",
  /// Another agent sent it here — the project's agent, a workspace agent, a
  /// hand-off. Left, neutral, folded, with the sender named.
  agent: "agent",
  /// Build wrote it about the work, not to the reader. One quiet line.
  notice: "notice",
});

/**
 * Which of the three a message is — for a message that ARRIVED.
 *
 * Order is the whole of it: Build's mark outranks everything, because a
 * notice carries the reader's own role and would otherwise read as something
 * the reader wrote. A sender outranks the role for the same reason.
 */
export function incomingKindOf(message) {
  if (message?.from_build || chatTaskNoticeOf(message)) return INCOMING_KINDS.notice;
  if (message?.from_agent) return INCOMING_KINDS.agent;
  return INCOMING_KINDS.user;
}

export const isReaderMessage = (message) => message?.role === "user" && !message.task_action
  && !message.sent_to && incomingKindOf(message) === INCOMING_KINDS.user;

function messageHtml(message, agentLabel, context) {
  // This agent's own doings first: an action line is it saying what it just
  // did here, and a sent message is it speaking elsewhere. Neither arrived.
  if (context.notice) return noticeMessageHtml(message, context);
  if (message.task_action) return taskActionMessageHtml(message, context);
  if (message.sent_to) return sentMessageHtml(message, context);
  const kind = incomingKindOf(message);
  if (kind === INCOMING_KINDS.notice) return noticeMessageHtml(message, context);
  const parts = messageParts(message, agentLabel, context);
  if (kind === INCOMING_KINDS.agent) return arrivedMessageHtml(message, context, parts);
  const { actions, card } = parts;
  // An agent's own words are not incoming at all; only the reader's are.
  const user = isReaderMessage(message);
  return `<article class="thread-message thread-comment ${user ? "user" : "agent"} chat-msg${context.continues ? " thread-continues" : ""}"${sequenceAttribute(message)}>
    ${chatSpeakerHtml(speakerHeadHtml(message, user, context), context.continues ? "" : actions)}
    <div class="thread-comment-card">${context.continues ? actions : ""}${card}</div>
  </article>`;
}

function speakerHeadHtml(message, user, { speakers, now }) {
  if (user && hasDeliveryIssue(message)) return deliveryIssueHeadHtml(message);
  const speaker = user ? speakers.user : speakers.agent;
  return `${speaker.avatarHtml}
    ${chatMessageHeadHtml({ name: speaker.name, timeHtml: chatTimeHtml(message.created_at, now) })}`;
}

/// Whether a message row says who it is itself, so no speaker's head covers it:
/// an action line, a message sent elsewhere, a notice and an arrival, or what
/// went wrong with an undelivered one.
const headsItself = (message) => Boolean(message.task_action || message.sent_to)
  || incomingKindOf(message) !== INCOMING_KINDS.user
  || (isReaderMessage(message) && hasDeliveryIssue(message));

/// Which side a plain message is on and when it was said — what a speaker's
/// run is read from. Nothing for every other row.
function runSideOf(item) {
  if (item?.type !== "message") return null;
  const message = item.data || {};
  if (headsItself(message)) return null;
  return {
    speaker: isReaderMessage(message) ? "user" : "agent",
    createdAt: message.created_at,
    sequence: Number(message.sequence ?? NaN),
  };
}

/// Whether what is unread starts between two messages, so the line is ruled
/// somewhere between them and the lower one is the first thing under it.
const unreadStartsBetween = (previous, current, unreadFrom) =>
  Number.isFinite(unreadFrom) && previous.sequence < unreadFrom && current.sequence >= unreadFrom;

/// Whether the message at `index` goes on under the head its speaker already
/// has (`thread-continues`): the same side spoke last, a little while ago, on
/// this side of the unread line.
function continuesRunAt(topLevelItems, index, { unreadFrom, answers }) {
  const current = runSideOf(topLevelItems[index]);
  if (!current) return false;
  const previous = runSideOf(drawnBefore(topLevelItems, index, current.speaker === "agent"));
  if (!continuesSpeakerRun(previous, current) || unreadStartsBetween(previous, current, unreadFrom)) return false;
  if (!answers.length) return true;
  const from = Date.parse(previous.createdAt), to = Date.parse(current.createdAt);
  return !answers.some(({ time }) => time >= from && time < to);
}

/** One formatter for every tick: `toLocaleString` stands a new one up per
 *  call, which on a conversation with a thousand of the reader's messages was
 *  most of what a paint cost. */
const TICK_TIME = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function userMessageTickHtml({ key, message, index }) {
  const date = new Date(message.created_at || "");
  const when = Number.isNaN(date.getTime()) ? "an earlier time" : TICK_TIME.format(date);
  return `<button type="button" class="thread-user-tick" data-key="${esc(key)}" data-user-tick-index="${index}" aria-label="Jump to your message from ${esc(when)}"><span aria-hidden="true"></span></button>`;
}

const USER_TICK_WINDOW = 12;

const userMessageNavHtml = (built) => {
  const ticks = built.userTicks;
  // The template is the cache-backed source for windows reached by scrolling.
  // Its contents are inert: only the first twelve buttons are painted.
  return `<nav class="thread-user-nav" aria-label="Your messages"><template class="thread-user-nav-source">${ticks
    .map(userMessageTickHtml).join("")}</template><div class="thread-user-nav-list" data-window-start="0">${ticks
    .slice(0, USER_TICK_WINDOW).map(userMessageTickHtml).join("")}</div></nav>`;
};

function nearestUserMessageIndex(rows, boundary) {
  let previous = -1;
  for (const [index, row] of [...rows].entries()) {
    // Chromium can round the jump's scroll offset to a whole CSS pixel.
    if (row.getBoundingClientRect().top < boundary + 1) previous = index;
    else break;
  }
  return previous;
}

const userMessageTopInset = (scroller) => Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;

function userTickWindowStart(count, active) {
  if (count <= USER_TICK_WINDOW || active < 0) return 0;
  return Math.max(0, Math.min(active - Math.floor((USER_TICK_WINDOW - 1) / 2), count - USER_TICK_WINDOW));
}

function paintUserTickWindow(list, source, start) {
  if (list.dataset.windowStart === String(start) && list.childElementCount === Math.min(USER_TICK_WINDOW, source.childElementCount)) return;
  const visible = [...source.children].slice(start, start + USER_TICK_WINDOW);
  patchList(list, visible, {
    keyOf: (tick) => tick.dataset.key,
    render: (tick) => tick.cloneNode(true),
  });
  list.dataset.windowStart = String(start);
}

function keepUserTickInView(list, tick) {
  if (!list.clientHeight) return;
  if (tick.offsetTop < list.scrollTop) list.scrollTop = tick.offsetTop;
  else if (tick.offsetTop + tick.offsetHeight > list.scrollTop + list.clientHeight) {
    list.scrollTop = tick.offsetTop + tick.offsetHeight - list.clientHeight;
  }
}

function markNearestUserTick(list, previous) {
  for (const tick of list.querySelectorAll(".thread-user-tick")) {
    const active = Number(tick.dataset.userTickIndex) === previous;
    markTickLoading(list, tick);
    tick.classList.toggle("active", active);
    if (active) setAttr(tick, "aria-current", "location");
    else tick.removeAttribute("aria-current");
    if (active) keepUserTickInView(list, tick);
  }
}

/// The tick's own message is being fetched. Kept on the list, so a repaint
/// under the read draws it again.
function markTickLoading(list, tick) {
  if (tick.dataset.key === list.dataset.loadingKey) setAttr(tick, "aria-busy", "true");
  else tick.removeAttribute("aria-busy");
}

/** Show which tick's message is being loaded, or none. */
export function showUserTickLoading(scroller, key) {
  const list = scroller?.querySelector(".thread-user-nav-list");
  if (!list) return;
  if (key === null) delete list.dataset.loadingKey;
  else list.dataset.loadingKey = String(key);
  for (const tick of list.querySelectorAll(".thread-user-tick")) markTickLoading(list, tick);
}

/** The last reader message whose top has reached the viewport, never the next
 * one below it. The group stays pinned while its twelve-tick window follows. */
export function syncUserMessageTicks(scroller) {
  const timeline = scroller?.querySelector(".thread-items");
  const list = scroller?.querySelector(".thread-user-nav-list");
  const source = scroller?.querySelector(".thread-user-nav-source")?.content;
  if (!timeline || !list || !source) return;
  const boundary = scroller.getBoundingClientRect().top + scroller.clientTop + userMessageTopInset(scroller);
  const rows = timeline.querySelectorAll(":scope > .thread-message.user");
  const previous = activeUserTick(source, rows, nearestUserMessageIndex(rows, boundary));
  paintUserTickWindow(list, source, userTickWindowStart(source.childElementCount, previous));
  markNearestUserTick(list, previous);
}

/** Where each message's tick is, by the source content it was read from. */
const tickIndexes = new WeakMap();

function tickIndexesOf(source) {
  const first = source.firstElementChild;
  if (!first) return new Map();
  if (!tickIndexes.has(first)) {
    tickIndexes.set(first, new Map([...source.children].map((tick, index) => [tick.dataset.key, index])));
  }
  return tickIndexes.get(first);
}

/// A row and its tick are the same message, never the same count from an end:
/// the ticks reach over everything the bridge holds, and the rows are what is
/// loaded and drawn of it. A row drawn without a sequence has no name, and
/// stands where it does from the end.
const tickIndexOfRow = (source, rows, position) => {
  const { key, sequence } = rows[position].dataset;
  const indexes = tickIndexesOf(source);
  return indexes.get(key) ?? indexes.get(sequence) ?? source.childElementCount - rows.length + position;
};

/// The tick the reader is at: the nearest row's, or above every drawn row the
/// tick before the first of them. With none drawn, they are all above.
function activeUserTick(source, rows, nearest) {
  if (!rows.length) return source.childElementCount - 1;
  return nearest < 0 ? tickIndexOfRow(source, rows, 0) - 1 : tickIndexOfRow(source, rows, nearest);
}

const pendingTickSyncs = new WeakSet();

/** A scroll burst needs one layout read and one tick update per browser frame. */
export function scheduleUserMessageTickSync(scroller) {
  if (!scroller || pendingTickSyncs.has(scroller)) return;
  const browser = scroller.ownerDocument?.defaultView;
  if (!browser?.requestAnimationFrame) {
    syncUserMessageTicks(scroller);
    return;
  }
  pendingTickSyncs.add(scroller);
  browser.requestAnimationFrame(() => {
    pendingTickSyncs.delete(scroller);
    syncUserMessageTicks(scroller);
  });
}

/// The drawn row of the reader's message a tick stands for, if it is drawn.
function userMessageRowOf(thread, key) {
  const source = thread.querySelector(".thread-user-nav-source")?.content;
  const index = source && tickIndexesOf(source).get(key);
  if (index === undefined) return null;
  const rows = [...thread.querySelectorAll(".thread-items > .thread-message.user")];
  return rows.find((row, position) => tickIndexOfRow(source, rows, position) === index) || null;
}

/** Called by the rail's delegated click handler so a repainted tick needs no
 * per-node listener. The button remains keyboard-operable by the browser.
 *
 * A tick for a message above the drawn slice has no row yet: `reveal(key)` is
 * the caller drawing the slice down to that message, after which the row is
 * there to go to. One that is not loaded has nothing to draw, and
 * `load(sequence)` is the caller fetching it. `arrived()` is told of a jump
 * that needed no loading. */
export function jumpToUserMessage(event, { reveal, load, arrived } = {}) {
  const tick = event.target.closest?.(".thread-user-tick");
  const thread = tick?.closest(".review-thread");
  if (!thread) return false;
  const { key } = tick.dataset;
  if (goToUserMessage(thread, key, { reveal })) {
    arrived?.();
    return true;
  }
  return loadUserMessage(key, load);
}

/// Only a message the bridge has numbered can be fetched.
function loadUserMessage(key, load) {
  const sequence = Number(key);
  if (!load || !Number.isFinite(sequence)) return false;
  load(sequence);
  return true;
}

/** Bring the reader's message a tick is keyed by to the top. False when it
 *  has no row to go to. */
export function goToUserMessage(within, key, { reveal = null, behavior = "smooth" } = {}) {
  const thread = within?.closest(".review-thread") || within?.querySelector(".review-thread");
  const row = thread && userMessageRowDrawn(thread, key, reveal);
  if (!row) return false;
  scrollToUserMessage(thread, row, behavior);
  return true;
}

function scrollToUserMessage(thread, row, behavior, room = 0) {
  const scroller = thread.closest(".rail-body, #tabbody") || thread.parentElement;
  if (scroller) scrollWithin(scroller, row, { behavior, insets: { top: userMessageTopInset(scroller) + room, bottom: 0 } });
}

/** Bring any message to the top, by its place in the thread (#538). Answers
 *  its row, or null when it has none. */
export function goToMessage(within, sequence, { reveal } = {}) {
  const thread = within?.querySelector(".review-thread");
  const selector = `:is(article.thread-message, ${COMPACT_MESSAGE_SELECTOR}):not([data-exiting])[data-sequence="${Number(sequence)}"]`;
  const drawn = () => thread?.querySelector(`.thread-items ${selector}`);
  if (thread && !drawn()) reveal?.(sequence);
  const row = compactMessageBody(drawn());
  if (!row) return null;
  openAround(row, thread);
  scrollToUserMessage(thread, row, "auto", MESSAGE_ROOM);
  return row;
}

/// Room above a message gone to, for the outline that marks it.
const MESSAGE_ROOM = 12;

const compactMessageBody = (row) => row?.matches(COMPACT_MESSAGE_SELECTOR) ? row.querySelector("article.thread-message") : row;

function openAround(row, within) {
  const compact = row.closest(COMPACT_MESSAGE_SELECTOR);
  if (compact) showCompactMessage(compact, true);
  for (let node = row; node && node !== within; node = node.parentElement) {
    if (node.tagName === "DETAILS") node.open = true;
  }
  const list = compact?.closest(".thread-activity-group-list");
  if (list && list.scrollHeight > list.clientHeight) scrollWithin(list, row, { behavior: "auto" });
}

/// A tick's row, drawn down to first when it is above the slice and the caller
/// can draw it.
function userMessageRowDrawn(thread, key, reveal) {
  const row = userMessageRowOf(thread, key);
  if (row || !reveal) return row;
  reveal(key);
  return userMessageRowOf(thread, key);
}


/// What a tool call's answer reported, as a mark on the call's own row.
///
/// The call and the answer are one row, so the row has three states to say and
/// says them here rather than as a second row underneath. Only the error mark
/// takes a colour, and only the MARK does: the row stays toneless, because
/// activity asks the reader for nothing and a tool call that failed still
/// doesn't — the agent was told, and the agent calling the human is what a
/// blocker is for.
const TOOL_OUTCOME_MARKS = {
  ok: { mark: "ok", label: "The tool answered" },
  error: { mark: "error", label: "The tool reported an error" },
  unanswered: { mark: "unanswered", label: "No answer arrived" },
};

/// The mark, or nothing at all.
///
/// Nothing is the PENDING state — the call is still running — and it is what an
/// unanswered-so-far row carries, what every row written before calls and
/// answers were one row carries, and what a state this build has no name for
/// carries: the additive wire read in the client's direction, where the safe
/// reading of a token from a newer daemon is the one that claims nothing.
function toolOutcomeHtml(outcome) {
  const entry = TOOL_OUTCOME_MARKS[outcome];
  if (!entry) return "";
  return outcomeMarkHtml(entry.mark, entry.label);
}

/// Activity, folded.
///
/// Reasoning, tool calls, tool results, narration and background tasks are the
/// agent working, not the agent addressing anyone — the daemon classes them all
/// as status, so they move no unread count and pull nobody in, and the timeline
/// says the same thing in the way it draws them: a dim single line, shut,
/// opening onto the whole of what was said only when the reader asks.
///
/// A row with nothing behind it is not a fold. An event carrying neither a
/// summary nor links would otherwise offer a disclosure triangle onto an empty
/// box, which is a worse answer than the plain line it has always been.
///
/// A tool call's row is completed in place when its answer arrives, so the head
/// gains a state mark and the summary gains the answer as a second line. The
/// preview is the FIRST line either way, which is what keeps the head still
/// under a reader watching the call run.
///
/// The row carries no label. "Claude Code called a tool Bas…" spends the line
/// announcing a category and truncates the only part worth reading, so the row
/// IS its content — the same line the collapsed run shows, through the same
/// `activityMeat` — with the kind on the icon for a reader who cannot see it,
/// and the mark riding the content it is a fact about.
function activityHtml(event, meta, { agentLabel, foldedChildrenHtml, place, now }) {
  const summary = String(event.summary || "").trim();
  // markdownHtml escapes all input before adding its fixed safe tag set.
  const detail = summary ? /* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ markdownHtml(summary, { place, taskLabelScope: `event:${messageKey(event)}` }) : "";
  return eventRowHtml(event, "thread-activity", {
    icon: eventIcon(event.event), iconLabel: eventLabel(meta, agentLabel), now,
    textHtml: `<span class="thread-activity-preview">${esc(activityMeat(event, meta, agentLabel))}</span>`,
    outcomeHtml: toolOutcomeHtml(event.outcome),
  }, `${eventDetailHtml(detail)}${linksHtml(event.links)}${foldedChildrenHtml}`);
}

const eventDetailHtml = (detail) => (detail ? `<div class="thread-event-detail">${detail}</div>` : "");

/// One event's row: its line, opening onto `body` when there is one.
function eventRowHtml(event, look, line, body) {
  const open = `class="thread-event ${look} thread-quiet-row"${sequenceAttribute(event)}`;
  const lineHtml = (tag) => activityLineHtml({ tag, createdAt: event.created_at, ...line });
  if (!body) return `<div ${open}>${lineHtml("div")}</div>`;
  return `<details ${open}>
    ${lineHtml("summary")}
    ${body}
  </details>`;
}

function sequenceAttribute(event) {
  if (!Number.isFinite(event.sequence)) return "";
  const local = isProvisionalMessage(event) ? " data-thread-provisional" : "";
  return ` data-sequence="${esc(event.sequence)}"${local}`;
}

/// The activity meta for an event kind, or nothing for a kind that is not
/// activity.
///
/// A kind this client has never heard of is deliberately NOT activity: it
/// renders as the plain lifecycle row it always did. The five kinds are a
/// closed set the daemon and this client agree on, and they are what a digest
/// counts. Folding is a wider rule: every event joins the run around it.
const activityMetaOf = (event) => {
  const meta = EVENT_META[event.event];
  return meta && meta.activity ? meta : null;
};

/// The line an activity row shows: the first line of what the agent actually
/// did, with no label in front of it. An item that carried no summary at all
/// has only its label to show, and showing the label is better than showing a
/// blank line.
///
/// One implementation for both places a row's line is drawn — the row's own
/// head and the collapsed run's — so an open run and the line that folds it can
/// never disagree about what a row says.
function activityMeat(event, meta, agentLabel) {
  const summary = String(event.summary || "").trim();
  return summary ? firstLine(summary) : eventLabel(meta, agentLabel);
}

/// How a folded run names itself in the document: the sequence it starts at,
/// and the newest sequence it stands for. Together they are the whole of what a
/// shut run says about what is inside it.
const ACTIVITY_RUN_ATTRIBUTE = "data-activity-run";
const ACTIVITY_RUN_FROM_ATTRIBUTE = "data-activity-from";
const ACTIVITY_RUN_THROUGH_ATTRIBUTE = "data-activity-through";
const ACTIVITY_RUN_DIGESTS_ATTRIBUTE = "data-activity-digests";
const ACTIVITY_RUN_OPEN_KEYS_ATTRIBUTE = "data-activity-open-keys";
const ACTIVITY_TOGGLE = ".thread-activity-group-toggle";

/// Any press on the head opens its run. The button holds focus while the pane
/// paints the new state and fetches any rows missing from the cache.
export function pressedActivityRun(target) {
  const head = target?.closest?.(".thread-activity-group-head");
  const run = head?.closest(`[${ACTIVITY_RUN_ATTRIBUTE}]`);
  return run ? { key: run.getAttribute(ACTIVITY_RUN_ATTRIBUTE), toggle: head.querySelector(ACTIVITY_TOGGLE) } : null;
}

const runSpanAttribute = (run, name) => Number(run.getAttribute(name) ?? NaN);

/// The run whose cut half reaches over a sequence the window never held, or
/// nothing.
///
/// A reference from elsewhere in the app (a subagent row naming the call that
/// spawned it) can point into the half of a run a page cut away, and no item in
/// hand says what owns it: the parent link is on the item that never travelled.
/// The run's DIGEST is the only word on it, and its span reaches back from the
/// run's key, the oldest sequence the window holds, to where the run started.
/// That stretch is all this matches. The bridge cuts runs from consecutive
/// sequences, so no two runs' cut halves overlap.
///
/// A sequence the window does hold is found by what owns it (`entryKeyOf` on
/// `timelineEntries`), never by which run's numbers cover it: a subagent's calls
/// fold under the call that spawned them wherever they land, so one run's span
/// can reach across another's (#158).
export function cutRunKeyAt(scroller, sequence) {
  const wanted = Number(sequence ?? NaN);
  if (!scroller || !Number.isFinite(wanted)) return null;
  const run = [...scroller.querySelectorAll(`[${ACTIVITY_RUN_ATTRIBUTE}]`)].find((element) => {
    const key = runSpanAttribute(element, ACTIVITY_RUN_ATTRIBUTE);
    if (key === wanted) return false;
    return (runSpanAttribute(element, ACTIVITY_RUN_FROM_ATTRIBUTE) <= wanted && wanted < key)
      || runDigestSpans(element).some(([from, through]) => from <= wanted && wanted <= through);
  });
  return run ? run.getAttribute(ACTIVITY_RUN_ATTRIBUTE) : null;
}

/// Whether the run keyed `runKey` has a box on the timeline.
export const activityRunDrawn = (scroller, runKey) =>
  !!(scroller && scroller.querySelector(`[${ACTIVITY_RUN_ATTRIBUTE}="${runKey}"]`));

/// The newest sequence a run's box stands for — its own rows and the calls they
/// fold — read back off the document, and 0 for a run that is not drawn.
///
/// This is what the client holds about a run, as against what the daemon last
/// said about it in a digest: a delta lands rows on the live tail run without
/// ever refreshing its digest, so the box is the only thing that knows the run
/// has grown.
export function activityRunThroughAt(scroller, runKey) {
  const run = scroller ? scroller.querySelector(`[${ACTIVITY_RUN_ATTRIBUTE}="${runKey}"]`) : null;
  return run ? runSpanAttribute(run, ACTIVITY_RUN_THROUGH_ATTRIBUTE) : 0;
}

const runDigestSpans = (run) => (run?.getAttribute(ACTIVITY_RUN_DIGESTS_ATTRIBUTE) || "")
  .split(" ").filter(Boolean).map((span) => span.split(":").map(Number));

/// A mixed run can cover several bridge runs, each paged independently.
export function activityRunDigestsAt(scroller, runKey) {
  const run = scroller?.querySelector(`[${ACTIVITY_RUN_ATTRIBUTE}="${runKey}"]`);
  return runDigestSpans(run).map(([from]) => from);
}

/// A page prepended to the window can move a fold's first held row.
export function activityRunOpenKeysAt(scroller, runKey) {
  const run = scroller?.querySelector(`[${ACTIVITY_RUN_ATTRIBUTE}="${runKey}"]`);
  return (run?.getAttribute(ACTIVITY_RUN_OPEN_KEYS_ATTRIBUTE) || "").split(" ").filter(Boolean);
}

/// How much of the conversation the reader has read, as a sequence.
///
/// Reading is per MESSAGE: a row counts once its bottom edge has come into
/// view, which is the moment the reader could have finished it. Everything
/// above the viewport counts too — they scrolled past it.
///
/// Only the timeline's own rows are asked. A run's box stands for every call
/// folded inside it, including the half a page cut away, so reaching the bottom
/// of the box reads the whole span it names; the rows inside it scroll in their
/// own little window and answer for nothing.
///
/// 0 means nothing has been read yet, which is what the daemon's cursor calls
/// never — so a report of 0 is one that moves nothing.
export function readThroughSequence(scroller) {
  const timeline = scroller && scroller.querySelector(".thread-items");
  if (!timeline) return 0;
  const floor = readingBottom(scroller);
  return [...timeline.children].reduce((read, row) => {
    const reaches = rowReachesSequence(row);
    if (!reaches || row.getBoundingClientRect().bottom > floor) return read;
    return Math.max(read, reaches);
  }, 0);
}

/// The oldest sequence on screen: the first timeline row with any part inside
/// the viewport (a run's box answers with the first call it folds), or null
/// when no row is in view.
///
/// A read report whose cursor the client does not know starts here (#1211), so
/// the daemon's guard — not the client — decides whether anything above the
/// viewport the reader never saw is still unread.
export function firstSequenceInView(scroller) {
  const timeline = scroller && scroller.querySelector(".thread-items");
  if (!timeline) return null;
  const view = scroller.getBoundingClientRect();
  for (const row of timeline.children) {
    if (row.hasAttribute("data-thread-provisional")) continue;
    const box = row.getBoundingClientRect();
    if (box.bottom <= view.top || box.top >= view.bottom) continue;
    const own = Number(row.getAttribute("data-sequence") ?? NaN);
    const first = Number.isFinite(own) ? own : runSpanAttribute(row, ACTIVITY_RUN_FROM_ATTRIBUTE);
    if (Number.isFinite(first)) return first;
  }
  return null;
}

/// The newest sequence one timeline row stands for: its own for a message,
/// the whole folded span for a run, and nothing for a row
/// nobody said (the unread line).
function rowReachesSequence(row) {
  if (row.hasAttribute("data-thread-provisional")) return 0;
  const own = Number(row.getAttribute("data-sequence") ?? NaN);
  if (Number.isFinite(own)) return own;
  return runSpanAttribute(row, ACTIVITY_RUN_THROUGH_ATTRIBUTE) || 0;
}

function activityToggleLabel(count, open) {
  if (open) return "Show fewer past actions";
  return `See ${count} past ${count === 1 ? "action" : "actions"}`;
}

/// Every row prints the time it has stored.
const printsTime = (row) => Boolean(row.item?.data?.created_at);

/// A group with every row in view needs no line of its own. It says only the
/// time, and only for rows that say none themselves.
const shownGroupMetaHtml = (summary, rows) =>
  `<div class="thread-activity-group-meta">${rows.some(printsTime) ? "" : timeHtml(summary.createdAt)}</div>`;

const troubleOfRun = (run) => run.flatMap((row) => row.activity.troubles);

function activityRunHeaderHtml(summary, hiddenCount, open, rows, troubles) {
  if (hiddenCount === 0) return shownGroupMetaHtml(summary, rows);
  const metadata = `${toolOutcomeHtml(summary.outcome)}${timeHtml(summary.createdAt)}`;
  const preview = !open && !rows.length ? `<span class="thread-activity-preview">${esc(summary.meat)}</span>` : "";
  return `<div class="thread-activity-group-head">
    <button type="button" class="thread-activity-group-toggle" aria-expanded="${open}">${activityToggleLabel(hiddenCount, open)}</button>${troubleMarkHtml(troubles)}${preview}${metadata}
  </div>`;
}

/// The same keyed slot holds the trailing preview and the full list, so an
/// action already in view keeps its element when the button opens the run.
function activityRunHtml(span, head, rows, open) {
  const listClass = open ? "thread-activity-group-list" : "thread-activity-run-preview";
  return `<div class="thread-activity-run thread-activity-group thread-quiet-row" ${ACTIVITY_RUN_ATTRIBUTE}="${esc(String(span.key))}" ${ACTIVITY_RUN_FROM_ATTRIBUTE}="${esc(String(span.from))}" ${ACTIVITY_RUN_THROUGH_ATTRIBUTE}="${esc(String(span.through))}" ${ACTIVITY_RUN_DIGESTS_ATTRIBUTE}="${span.digestSpans}" ${ACTIVITY_RUN_OPEN_KEYS_ATTRIBUTE}="${esc(span.openKeys.join(" "))}">
  ${head}
  <div class="thread-activity-run-list ${listClass}" ${KEYED_LIST_ATTRIBUTE}>${runRowsHtml(rows)}</div>
</div>`;
}

/// The newest sequence a run stands for: its own rows, and the rows they fold.
const runThroughSequence = (run) =>
  run.reduce(
    (newest, row) =>
      (row.activity.rows || []).reduce(
        (highest, folded) => Math.max(highest, folded.sequence || 0),
        Math.max(newest, row.activity.sequence || 0),
      ),
    0,
  );

/// Window copies belonging to this run, including folded descendants. Their
/// creation span can cross messages and other runs, so membership follows the
/// run's owned rows and fetched keys rather than an interval of sequences.
function heldRunItems(run, fetched, view) {
  const owned = new Set(run.flatMap((row) => row.activity.rows).map((row) => row.sequence));
  const fetchedKeys = new Set(fetched.map(threadItemKey));
  return view.sourceItems.filter((item) => owned.has(item.data?.sequence) || fetchedKeys.has(threadItemKey(item)));
}

/// Fetched bodies fill gaps, but a result can still update an existing row.
/// Merge raw copies by their update sequence before rebuilding child folds,
/// so the newest copy paints whether it came from the window or the fetch.
function mergeRunRows(run, fetched, view) {
  if (!fetched?.length) return run;
  const items = mergeThreadItems(fetched, heldRunItems(run, fetched, view));
  return timelineRowsOf(items, view.agentLabel, view.threadId, view);
}

const runRowsHtml = (rows) => rows.map((row) => row.html).join("");

/// The bridge runs a stretch of a fold reaches. The bridge ends a run at every
/// stored message and lifecycle event, so one fold can span several of them,
/// and a page may have shipped no row at all of one in the middle.
function digestsUnder(rows, digests) {
  const sequences = rows.map((row) => Number(row.key)).filter(Number.isFinite);
  if (!sequences.length) return [];
  return digestsOver(digests, { oldest: Math.min(...sequences), newest: Math.max(...sequences) });
}

/// The first held row supplies the DOM key. A digest can reach behind that
/// row, and the held rows can reach past a digest as new activity lands.
function runSpan(run, digests) {
  const key = run[0].key;
  const covered = digestsUnder(run, digests);
  const digestStarts = covered.map((digest) => digest.from_sequence);
  const digestSpans = covered.map((digest) => `${digest.from_sequence}:${digest.through_sequence}`).join(" ");
  const from = Math.min(Number(key), ...digestStarts);
  return { key, from: Number.isFinite(from) ? from : key, through: runThroughSequence(run), digestStarts, digestSpans };
}

const previewDigestsOf = (run, digests, sourceItems, limit) =>
  digestsUnder(run.slice(-limit), digests).filter((digest) => !heldRunComplete(digest, sourceItems));

// Compact messages can join several bridge runs. The expanded group can
// show those runs together, while automatic previews only read the live tail.
function automaticPreviewDigestsOf(run, digests, sourceItems, previewDigests) {
  const lastCompact = run.findLastIndex((row) => row.activity.compact);
  if (lastCompact < 0) return previewDigests;
  const tail = run.slice(lastCompact + 1);
  const limit = activityRunSummary(digests, tail).count <= FULL_ACTIVITY_PREVIEW_ROWS
    ? FULL_ACTIVITY_PREVIEW_ROWS : ACTIVITY_PREVIEW_ROWS;
  return previewDigestsOf(tail, digests, sourceItems, limit);
}

// A previewed parent already carries the actions in its own detail fold.
const actionRowCount = (rows) => rows.reduce((count, row) => count + (row.activity?.rows.length ?? 0), 0);

function runEntry(run, digests, view, trailing) {
  const span = runSpan(run, digests);
  span.openKeys = run.map((row) => row.key).filter((key) => view.openRuns.has(key));
  const open = span.openKeys.length > 0;
  let summary;
  const readSummary = () => summary ??= activityRunSummary(digests, run);
  const showAll = trailing && readSummary().count <= FULL_ACTIVITY_PREVIEW_ROWS;
  const limit = showAll ? FULL_ACTIVITY_PREVIEW_ROWS : ACTIVITY_PREVIEW_ROWS;
  const previewDigests = trailing || open ? previewDigestsOf(run, digests, view.sourceItems, limit) : [];
  const automaticDigests = trailing && !open ? automaticPreviewDigestsOf(run, digests, view.sourceItems, previewDigests) : [];
  const agentSequences = run.flatMap((row) => row.agentSequences ?? (isAgentMessage(row.item) ? [Number(row.key)] : []));
  let rows;
  const collapsedRows = () => trailing ? runPreviewRows(run, previewDigests, view, limit, readSummary().count) : [];
  const runRows = () => rows ??= open ? openRunRows(run, span, previewDigests, view) : collapsedRows();
  const createdAt = run[0].item?.data?.created_at;
  const entry = withLazyHtml({ key: span.key, createdAt, agentSequences, open, previewDigests: automaticDigests }, () => {
    const summary = readSummary();
    const preview = open ? collapsedRows() : runRows();
    const hiddenCount = summary.count - actionRowCount(preview);
    const hasDisclosure = trailing ? !showAll && hiddenCount > 1 : hiddenCount > 0;
    const head = activityRunHeaderHtml(summary, hasDisclosure ? hiddenCount : 0, open, preview, troubleOfRun(run));
    return activityRunHtml(span, head, runRows(), open);
  });
  return Object.defineProperty(entry, "runRows", { value: runRows });
}

function openRunRows(run, span, previewDigests, view) {
  const state = runLoadStateHtml(span.key, view.runStateOf(span.key, span.digestStarts));
  const fetched = mergeThreadItems(previewItems(view, previewDigests), view.runItemsOf(span.key, span.digestStarts) || []);
  const rows = mergeRunRows(run, fetched, view);
  return state ? [{ key: "activity-state", html: state }, ...rows] : rows;
}

const previewItems = (view, digests) => view.previewItemsOf?.(digests) || [];

function runPreviewRows(run, digests, view, limit, count) {
  const rows = mergeRunRows(run, previewItems(view, digests), view);
  const preview = rows.slice(-limit);
  // A previewed parent can carry several actions. Use the spare slot if
  // those folded children leave only one action outside the preview.
  if (limit === ACTIVITY_PREVIEW_ROWS && count - actionRowCount(preview) === 1) {
    return rows.slice(-FULL_ACTIVITY_PREVIEW_ROWS);
  }
  return preview;
}

function runLoadStateHtml(key, state) {
  if (state?.loading) return '<div class="thread-activity-state" role="status"><span class="throbber" aria-hidden="true"></span>Loading activity…</div>';
  if (!state?.error) return "";
  return `<div class="thread-activity-state" role="alert">Could not load this activity. <button class="btn" data-activity-retry="${esc(key)}">Retry</button></div>`;
}

/// Fold each stretch of quiet rows into one entry, between full messages.
function foldActivityRuns(rows, digests, view) {
  const entries = [];
  let run = [];
  const closeRun = (trailing = false) => {
    if (!run.length) return;
    entries.push(runEntry(run, digests, view, trailing));
    run = [];
  };
  for (const row of rows) {
    if (row.activity) {
      run.push(row);
      continue;
    }
    closeRun();
    entries.push(row);
  }
  closeRun(true);
  return entries;
}

/// An event kind this client has never heard of still has a name to show.
const eventMetaOf = (event) =>
  EVENT_META[event.event] || { label: String(event.event || "event").replaceAll("_", " "), icon: "•" };

const lifecycleLabel = (event, meta, agentLabel) =>
  event.event === "compaction" && event.summary ? event.summary : eventLabel(meta, agentLabel);

/// The kinds whose name already says all their summary does here.
const NAMED_WHOLE = new Set(["done", "compaction"]);

function lifecycleDetailHtml(event, label, place) {
  if (event.revision_id) {
    return `<button class="thread-revision-link" data-revision="${esc(event.revision_id)}">${esc(event.revision_id)}</button>`;
  }
  // The line can be cut off, so what it says is always there to read whole.
  if (NAMED_WHOLE.has(event.event) || !event.summary) return esc(label);
  return markdownHtml(event.summary, { place, taskLabelScope: `event:${messageKey(event)}` });
}

function eventHtml(event, { agentLabel = "Agent", foldedChildrenHtml = "", place = null, now } = {}) {
  const meta = eventMetaOf(event);
  if (meta.activity) return activityHtml(event, meta, { agentLabel, foldedChildrenHtml, place, now });
  return eventRowHtml(event, meta.tone || "", {
    icon: eventIcon(event.event), textHtml: `<span>${esc(lifecycleMeat(event, meta, agentLabel))}</span>`, now,
    outcomeHtml: meta.trouble ? outcomeMarkHtml(meta.trouble === "failed" ? "error" : "blocked") : "",
  }, `${eventDetailHtml(lifecycleDetailHtml(event, lifecycleLabel(event, meta, agentLabel), place))}${linksHtml(event.links)}`);
}

const TOOL_CALL_KIND = "tool_use";

/// How a run of activity folds: which rows hide under which, and what a row
/// stands for.
///
/// A tool call that spawns a subagent owns everything the subagent did — those
/// rows are drawn inside its fold rather than beside it — so the row a reader
/// sees is one row and several. Every reading comes from the same parent map:
/// the html of what folds under a row, the rows that row stands for, and the
/// calls among them.
function threadFolding(items, agentLabel, { place, now }) {
  const eventItems = items.filter((item) => item.type !== "message");
  const sequenceOf = (item) => (item.data || {}).sequence;
  const parentSequenceOf = (item) => (item.data || {}).parent_sequence;
  const activitySequences = new Set(
    eventItems
      .filter((item) => activityMetaOf(item.data || {}))
      .map(sequenceOf)
      .filter((sequence) => Number.isFinite(sequence)),
  );
  const foldingChildren = eventItems.filter((item) => activitySequences.has(parentSequenceOf(item)));
  const foldedItems = new Set(foldingChildren);
  const childrenByParent = new Map();
  for (const item of foldingChildren) {
    const parent = parentSequenceOf(item);
    childrenByParent.set(parent, [...(childrenByParent.get(parent) || []), item]);
  }
  const foldedChildrenHtmlOf = (sequence, alreadyDrawn = new Set()) => {
    const children = childrenByParent.get(sequence);
    if (!children || alreadyDrawn.has(sequence)) return "";
    const drawn = new Set([...alreadyDrawn, sequence]);
    return `<div class="thread-activity-children">${children
      .map((child) => rowHtmlOf(child, drawn))
      .join("")}</div>`;
  };
  const rowHtmlOf = (item, alreadyDrawn) =>
    eventHtml(item.data || {}, { agentLabel, foldedChildrenHtml: foldedChildrenHtmlOf(sequenceOf(item), alreadyDrawn), place, now });
  /// A row and everything folded under it, at every depth, each visited once
  /// however the parent links happen to loop.
  const standingFor = (item, alreadyWalked) => {
    const sequence = sequenceOf(item);
    if (alreadyWalked.has(sequence)) return [];
    const walked = new Set([...alreadyWalked, sequence]);
    const children = childrenByParent.get(sequence) || [];
    return [item, ...children.flatMap((child) => standingFor(child, walked))];
  };
  const callOf = (item) => {
    const event = item.data || {};
    return {
      sequence: sequenceOf(item),
      meat: activityMeat(event, EVENT_META[TOOL_CALL_KIND], agentLabel),
      outcome: event.outcome,
      createdAt: event.created_at,
    };
  };
  const rowsUnder = (item) => standingFor(item, new Set()).map((held) => ({ sequence: sequenceOf(held) }));
  const troublesUnder = (item) => standingFor(item, new Set())
    .map((held) => EVENT_META[held.data?.event]?.trouble).filter(Boolean);
  const toolCallsUnder = (item) =>
    standingFor(item, new Set())
      .filter((held) => (held.data || {}).event === TOOL_CALL_KIND)
      .map(callOf);
  const parentBySequence = new Map(foldingChildren
    .filter((item) => Number.isFinite(sequenceOf(item)))
    .map((item) => [sequenceOf(item), parentSequenceOf(item)]));
  /// The sequence of the row a sequence is drawn under: its own, unless it is
  /// folded under a call, and then that call's row, at whatever depth.
  const ownerSequenceOf = (sequence) => {
    const walked = new Set();
    let at = sequence;
    while (parentBySequence.has(at) && !walked.has(at)) {
      walked.add(at);
      at = parentBySequence.get(at);
    }
    return at;
  };
  return { foldedItems, rowHtmlOf, rowsUnder, troublesUnder, toolCallsUnder, ownerSequenceOf };
}

export function revealThreadSequence(scroller, sequence) {
  const wanted = Number(sequence ?? NaN);
  if (!scroller || !Number.isFinite(wanted)) return false;
  const target = scroller.querySelector(`:is([data-sequence="${wanted}"], [data-thread-task-aliases~="${wanted}"]):not([data-exiting])`);
  const row = compactMessageBody(target);
  if (!row) return false;
  openAround(row, scroller);
  scrollWithin(scroller, row, { block: target === row ? "center" : "start" });
  return true;
}

/// One row of the timeline, before the runs are folded: its key, the item it
/// was drawn from, its html, and — for activity — what the fold reads off it.
///
/// Keyed by the item's own sequence, which is what makes a row's identity (and
/// a run's, which is its first row's) stable while the conversation grows. A
/// conversation rendered without sequences (the tests, and the initial-message
/// row) falls back to where the item sits. A message still being sent has no
/// sequence, or a made-up one, and is named by its operation: where it sits
/// changes under it when a reply lands first.
const operationKey = (operationId) => `operation:${operationId}`;
const isUnacknowledged = (data) => Boolean(data.operation_id) && !Number.isFinite(Number(data.sequence ?? NaN));
const rowKey = (data, index) =>
  isUnacknowledged(data) ? operationKey(data.operation_id) : String(data.sequence ?? `at-${index}`);

/// A row whose html is written the first time something reads it.
///
/// A long conversation is thousands of rows and the panel draws the newest few
/// dozen of them (core/timelineSlice.js), and a shut run draws none of the rows
/// it folds — so the markup, which is most of what a row costs, is only built
/// for the rows a paint actually shows (#158). Read once, it is kept.
function withLazyHtml(row, build) {
  let html = null;
  return Object.defineProperty(row, "html", {
    enumerable: true,
    get: () => (html ??= build()),
  });
}

/// What happened, and the first line of why when the event says.
function lifecycleMeat(event, meta, agentLabel) {
  const label = lifecycleLabel(event, meta, agentLabel);
  const reason = event.event === "done" ? "" : firstLine(event.summary);
  return reason && reason !== label ? `${label}: ${reason}` : firstLine(label);
}

function activityRow(item, index, agentLabel, folding) {
  const event = item.data || {};
  const meta = eventMetaOf(event);
  const row = withLazyHtml(
    { key: rowKey(event, index), item },
    () => folding.rowHtmlOf(item),
  );
  return Object.assign(row, {
    activity: {
      icon: meta.icon ?? eventIcon(event.event),
      statusLine: !meta.activity,
      sequence: event.sequence,
      meat: meta.activity ? activityMeat(event, meta, agentLabel) : lifecycleMeat(event, meta, agentLabel),
      outcome: event.outcome,
      createdAt: event.created_at,
      // What this row stands for, which is not always itself: a call that
      // spawned a subagent stands for every row the subagent made, and the
      // calls among them are what the head's line is drawn from.
      rows: folding.rowsUnder(item),
      toolCalls: folding.toolCallsUnder(item),
      troubles: folding.troublesUnder(item),
    },
  });
}

/// A message's row, or no row at all for the two the timeline does not draw.
///
/// `spoken` is whether this is the last thing said, which is the whole of
/// whether its offer can still be answered.
/// The two messages the timeline does not draw.
export const drawsNoRow = (message) =>
  // Old bridges persisted the noisy structured handoff as a chat message.
  (message.source === "completion" && String(message.body || "").includes("Completion report"))
  // A choice is drawn on the chips that offered it, so the message it sent
  // would be the same words a second time.
  || !!message.answers_options_of;

/// Whether a stored message is a status line: a task notice of any kind, an
/// action this agent took on a task, or a notice of Build's own. Everything
/// else is somebody speaking, which is the only thing that ends a run. The
/// order is `messageHtml`'s, so a message folds as the thing it is drawn as.
const isStatusLine = (message, notice) => Boolean(notice || message.task_action
  || (!message.sent_to && message.from_build));

function statusLineText(message, notice, reading) {
  if (notice) return noticeLineText(notice, reading);
  return message.task_action ? taskActionLineText(message.task_action, reading) : buildNoticeLine(message, reading).text;
}

function statusLineActivity(message, context) {
  const { place, agentLabels, notice, compact } = context;
  const reading = { agentLabels, projectName: place?.projectName || "" };
  const { sequence } = message;
  let meat;
  return {
    sequence,
    compact,
    statusLine: true,
    get meat() {
      return meat ??= compact ? compactMessagePreview(message, context) : statusLineText(message, notice, reading);
    },
    icon: compact ? ICON_CHAT : undefined,
    createdAt: message.created_at,
    rows: [{ sequence }],
    toolCalls: [],
    troubles: [noticeTrouble(notice)].filter(Boolean),
  };
}

function messageRow(item, index, agentLabel, { threadId, spoken, continues, view }) {
  const message = item.data || {};
  if (drawsNoRow(message)) return [];
  const answer = view.answerNotices.get(item);
  if (answer) return [withLazyHtml({ key: rowKey(message, index), item, createdAt: answer.at },
    () => answerRowHtml(answer, { tag: "div", now: view.now }))];
  const { threadState, place, agentLabels, agentModels, secretMetadata, canDismissFailed, speakers, now } = view;
  const offer = offerKey(threadId, message.id);
  const event = view.taskEvents.events.get(item);
  const { notice, aliases, agentSequences } = event || {};
  const compact = compactAgentMessage(item, view.detail);
  const context = {
    ...view.replies,
    spoken, offer, threadState, place, agentLabels, agentModels, secretMetadata, canDismissFailed, speakers, now, continues, notice, aliases, compact,
  };
  const activity = compact || isStatusLine(message, notice) ? statusLineActivity(message, context) : undefined;
  return [withLazyHtml({ key: rowKey(message, index), item, agentSequences, activity }, () => compact
    ? compactMessageHtml(message, agentLabel, context, activity)
    : messageHtml(message, agentLabel, context))];
}

/// Every top-level row a set of items draws, in order.
///
/// The one reading of what a row is: startup noise is not one, a row folded
/// under the call that spawned it is not one of its own, and two kinds of
/// message are drawn on other rows instead. Used for the conversation itself
/// and for the children of an open run, so a fetched run's rows are the rows
/// the window would have drawn for the same items.
function timelineRowsOf(sourceItems, agentLabel, threadId, view) {
  return rowsOfTimeline(timelineOf(sourceItems, agentLabel, view), 0, threadId, view);
}

/// The items that stand as rows of their own, read without drawing any: what
/// is left once startup noise is dropped and the rows folded under the call
/// that spawned them are taken out.
function timelineOf(sourceItems, agentLabel, { place, now, taskEvents }) {
  const items = sourceItems.filter((item) => !isStartupEvent(item) && !isDismissedPost(item));
  const folding = threadFolding(items, agentLabel, { place, now });
  const topLevelItems = items.filter((item) => !folding.foldedItems.has(item) && !taskEvents.duplicates.has(item));
  // Which message may still be answered with a chip: the last one said, and
  // only that one. An event between it and now changes nothing — a commit
  // landing is not somebody speaking. A recovery row from a previous thread
  // does not answer an offer in this thread.
  const lastSpoken = topLevelItems.indexOf(items.findLast((item) => item.type === "message" && !item.data?.retired_post_thread_id));
  return { agentLabel, folding, topLevelItems, lastSpoken };
}

/// The rows of a timeline from its top-level item `from` on. Keyed by where
/// each item sits in the whole timeline, so a row drawn from a slice is the row
/// the whole would have drawn.
function rowsOfTimeline({ agentLabel, folding, topLevelItems, lastSpoken }, from, threadId, view) {
  return topLevelItems.slice(from).flatMap((item, offset) => {
    const index = from + offset;
    if (item.type !== "message") return [activityRow(item, index, agentLabel, folding)];
    // A speaker going on is read against what was drawn before this row,
    // which is there to read even when the slice starts below it.
    const continues = continuesRunAt(topLevelItems, index, view);
    return messageRow(item, index, agentLabel, { threadId, spoken: index === lastSpoken, continues, view });
  });
}

/// The item that draws the row above this one: the one before it, past any
/// message that draws no row of its own. `pastActivity` also looks past what
/// the agent did, which is part of the agent's own turn and of nobody else's.
function drawnBefore(topLevelItems, index, pastActivity = false) {
  const looksPast = (item) => (item.type === "message" ? drawsNoRow(item.data || {}) : pastActivity);
  for (let before = index - 1; before >= 0; before -= 1) {
    if (!looksPast(topLevelItems[before])) return topLevelItems[before];
  }
  return null;
}

/// A pending row's paint identity survives its acknowledgement and real echo.
const sliceAnchor = (data, index) => {
  if (data.operation_id) return operationKey(data.operation_id);
  if (data.id) return `message:${data.id}`;
  return rowKey(data, index);
};

/// Where each entry of a timeline starts, and the span of the conversation it
/// stands for, read off the items without drawing any of them — the same
/// entries `foldActivityRuns` makes of the rows: a full message is one, and
/// each stretch of quiet rows is one. Also how many rows the
/// whole of it draws, which is what the title counts.
const itemIsFoldable = (item, { detail, taskEvents, answerNotices }) =>
  item.type !== "message" || (!answerNotices.has(item)
    && (compactAgentMessage(item, detail) || isStatusLine(item.data || {}, taskEvents.events.get(item)?.notice)));

function entrySpansOf(topLevelItems, view) {
  const spans = [];
  let rows = 0;
  let run = null;
  topLevelItems.forEach((item, index) => {
    const data = item.data || {};
    const message = item.type === "message";
    if (message && drawsNoRow(data)) return;
    rows += 1;
    const sequence = isWireItem(item) ? Number(data.sequence ?? NaN) : NaN;
    const activity = itemIsFoldable(item, view);
    if (activity && run) {
      if (Number.isFinite(sequence)) run.through = sequence;
      return;
    }
    const span = { start: index, from: sequence, through: sequence, anchor: sliceAnchor(data, index) };
    spans.push(span);
    run = activity ? span : null;
  });
  return { spans, rows };
}

/// Which entry draws a sequence: the key of its own row, or of the run it is
/// folded into. Found by what the held items say owns it (`ownerSequenceOf`),
/// then the top-level entry that owner stands in, whose spans never overlap.
/// Never by the numbers a run's box covers, which do (#158). Null for a
/// sequence the items do not hold, or one no row draws.
function entryKeyOfTimeline({ folding, topLevelItems }, spans, duplicateOf) {
  let held = null;
  return (sequence) => {
    held ??= new Set(
      topLevelItems
        .filter((item) => !(item.type === "message" && drawsNoRow(item.data || {})))
        .map((item) => Number(item.data?.sequence ?? NaN)).filter(Number.isFinite),
    );
    const key = Number(sequence ?? NaN);
    const owner = folding.ownerSequenceOf(duplicateOf.get(key) ?? key);
    if (!held.has(owner)) return null;
    const span = spans.find((entry) => entry.from <= owner && owner <= entry.through);
    return span ? String(span.from) : null;
  };
}

/// Every message of the reader's, as ticks for the column that maps them: the
/// ones the timeline holds, drawn or not, under the ones listed above it. Keyed
/// as rows are, so a message in both has one tick.
function userMessageTicksOf(topLevelItems, marksAbove = []) {
  const held = topLevelItems
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.type === "message" && !drawsNoRow(item.data || {}) && isReaderMessage(item.data))
    .map(({ item, index }) => ({ key: rowKey(item.data, index), message: item.data }));
  const heldKeys = new Set(held.map(({ key }) => key));
  const above = marksAbove
    .map((mark) => ({ key: rowKey(mark), message: mark }))
    .filter(({ key }) => !heldKeys.has(key));
  return [...above, ...held].map((tick, index) => ({ ...tick, index }));
}

/// The timeline: what was said, and what happened, as keyed entries.
///
/// Working time and the diffstat are NOT here. They are facts about the branch
/// or task rather than about anything anyone said, they are true wherever you
/// are standing in the work, and they change every second — so they live on the
/// toolbar (core/toolbar.js) and the conversation keeps its own record: the
/// messages, the events, and whether the agent has read you.
///
/// One entry per top-level row, keyed so the reconciler can leave a row nobody
/// changed alone: a message under its sequence, a folded run under the sequence
/// it starts at. `openRuns` says which runs draw what they stand for, and
/// `runItemsOf(key)` answers the items fetched for one — both the pane's (core/activityRuns.js).
///
/// `itemCount` is how many conversation items the entries were drawn from,
/// which is not how many entries there are: a run of activity is many items
/// and one row, and the count on the conversation's title counts what was said
/// and done rather than how it fell into runs.
export function timelineEntries(
  sourceItems,
  agentLabel,
  threadId,
  digests,
  {
    openRuns,
    runItemsOf,
    runStateOf,
    previewItemsOf,
    threadState = createThreadState(),
    unreadFrom,
    place = NOWHERE_IN_PARTICULAR,
    // Names from the project's roster for task notices and correspondence.
    agentLabels = {},
    agentModels = {},
    secretMetadata,
    workspaces,
    canDismissFailed,
    canReply,
    detail,
    hiddenByLevel = 0,
    // How much of the conversation to draw (core/timelineSlice.js): none draws
    // all of it, which is what every surface but the agent panel asks for.
    slice,
    // Whether the bridge holds conversation above everything passed in, which
    // keeps the row that shows more standing once the held entries run out.
    olderOnBridge,
    // Where the reader's messages above everything passed in are
    // (core/userMessageMarks.js), so they have ticks before they are loaded.
    userMarksAbove,
    // The row that says why the conversation starts where it does, once there
    // is nothing above to show (core/historyStart.js), or nothing.
    historyStartEntry,
    // Who the two sides are (`speakersOf`), and the moment the times and day
    // names are read against: now, unless a caller holds the clock.
    speakers,
    now,
  } = {},
) {
  const view = {
    replies: replyContext(sourceItems, canReply, olderOnBridge),
    taskEvents: threadTaskEvents(sourceItems),
    ...threadAnswers(sourceItems, place),
    sourceItems,
    agentLabel,
    ...speakingAt(speakers, agentLabel, place, now),
    unreadFrom,
    agentLabels,
    agentModels,
    secretMetadata,
    workspaces,
    canDismissFailed,
    detail,
    threadId,
    threadState,
    place,
    openRuns: openRuns || NO_RUNS_OPEN,
    runItemsOf: runItemsOf || noRunItems,
    runStateOf: runStateOf || noRunItems,
    previewItemsOf,
  };
  const timeline = timelineOf(sourceItems, agentLabel, view);
  const { spans, rows } = entrySpansOf(timeline.topLevelItems, view);
  // The slice is cut before anything is drawn, so the rows above it cost
  // nothing: no markup, and no reading of what each one says (#158).
  const { duplicateOf } = view.taskEvents;
  const sliced = slicedSpans(spans, slice, unreadFrom, timeline.folding, duplicateOf);
  const entries = foldActivityRuns(rowsOfTimeline(timeline, firstItemOf(sliced), threadId, view), digests, view);
  const shown = withAnswerRows(entries, view);
  return {
    entries: [
      ...topRow(slice, sliced, olderOnBridge, historyStartEntry),
      ...withDateLines(withUnreadLine(shown, unreadFrom, sourceItems), view.now),
    ],
    userTicks: userMessageTicksOf(timeline.topLevelItems, userMarksAbove),
    previewDigests: trailingPreviewDigests(entries),
    threadState,
    sliced: { hidden: sliced.hidden, floor: sliced.floor, topThrough: sliced.topThrough, anchors: sliced.anchors, tail: sliced.tail },
    entryKeyOf: entryKeyOfTimeline(timeline, spans, duplicateOf),
    itemCount: rows,
    // How many items the caller's detail level kept OUT of `sourceItems` —
    // which is the whole of whether an empty timeline means nothing was said.
    hiddenByLevel,
  };
}

const trailingPreviewDigests = (entries) => entries.at(-1)?.previewDigests || [];

/// The entries of a timeline a paint draws: every one, unless a slice was
/// asked for, and then down to the unread line wherever the slice would stop.
///
/// A sequence reached for may be folded under a call (a subagent's row), and
/// the slice reaches the call's row, which is the entry that draws it.
function slicedSpans(spans, slice, unreadFrom, folding, duplicateOf) {
  if (!slice) return { entries: spans, hidden: 0, floor: null };
  const reach = Number.isFinite(slice.reach) ? folding.ownerSequenceOf(duplicateOf.get(slice.reach) ?? slice.reach) : slice.reach;
  const unreadRow = duplicateOf.get(unreadFrom) ?? unreadFrom;
  return sliceTimeline(spans, { ...slice, reach: minFinite(reach, unreadRow) });
}

/// Where in the timeline's items the drawn entries start.
const firstItemOf = (sliced) => sliced.entries[0]?.start ?? 0;

/// The row over a slice: the one that shows more while there is more above it,
/// and then whatever there is to say about where the conversation starts.
function topRow(slice, sliced, olderOnBridge, historyStartEntry) {
  if (!slice) return [];
  if (sliced.hidden || olderOnBridge) return [EARLIER_ENTRY];
  return historyStartEntry ? [historyStartEntry] : [];
}

const minFinite = (...values) => {
  const finite = values.filter((value) => value != null).map(Number).filter(Number.isFinite);
  return finite.length ? Math.min(...finite) : null;
};

/** The class the unread line is drawn with, and how the scroll finds it. */
export const UNREAD_LINE_SELECTOR = ".thread-unread-line";

/// The one line in the timeline nobody said: everything below it is what the
/// reader has not read yet.
///
/// Keyed like any other entry, so the reconciler rules it once and takes it
/// away once — a line redrawn on every tick would flicker down a conversation
/// an agent is writing into.
const UNREAD_LINE_ENTRY = { key: "unread", html: chatUnreadDividerHtml() };

/// The entries with the unread line ruled into them.
///
/// Only agent message rows can carry the divider. If its original message
/// is outside the window, the first agent reply after it is the visible anchor.
function withUnreadLine(entries, unreadFrom, items) {
  if (!Number.isFinite(unreadFrom)) return entries;
  const agentSequences = new Set(items.filter(isAgentMessage).map((item) => Number(item.data.sequence)));
  const at = firstUnreadEntry(entries, agentSequences, unreadFrom);
  if (at < 0) return entries;
  return [...entries.slice(0, at), UNREAD_LINE_ENTRY, ...entries.slice(at)];
}

/// A duplicate can put a later delivery on an earlier row. Choose by message
/// sequence so a newly unread delivery cannot move the divider above an older
/// unread message the reader still needs to see.
function firstUnreadEntry(entries, agentSequences, unreadFrom) {
  let at = -1;
  let first = Infinity;
  for (const [index, entry] of entries.entries()) {
    const sequence = Number(entry.key);
    const owned = entry.agentSequences ?? (agentSequences.has(sequence) ? [sequence] : []);
    for (const candidate of owned) {
      if (candidate === unreadFrom) return index;
      if (candidate >= unreadFrom && candidate < first) {
        at = index;
        first = candidate;
      }
    }
  }
  return at;
}

/// When an entry happened: a message or an event by its own record, a run of
/// activity by the first thing in it.
const entryCreatedAt = (entry) => entry.createdAt ?? entry.item?.data?.created_at;

// A reply is drawn between entries, after slicing and folding the actual
// history. It owns no sequence, activity, user tick or unread marker.
function withAnswerRows(entries, { answers, agentLabels, now }) {
  if (!answers.length || !entries.length) return entries;
  // A reset can reuse this agent's message numbers. Keep only answers in
  // the drawn window or attached to a question we actually drew.
  const floor = Date.parse(entryCreatedAt(entries[0]));
  const attached = new Set(entries.map((entry) => entry.item?.data?.alert?.id));
  const visible = answers.filter(({ time, alert }) => !Number.isFinite(floor) || time >= floor || attached.has(alert.id));
  return interleaveAnswers(entries, visible, entryCreatedAt, (answer) =>
    withLazyHtml({ key: answer.key, createdAt: answer.at }, () => answerRowHtml(answer, { agentLabels, tag: "div", now })));
}

/// The entries with a line ruled above the first of each day.
///
/// Keyed by the day, so the reconciler rules it once and it stays put while the
/// conversation grows under it. Days only move forward: an entry stamped
/// before the one above it starts no day, so no day is ever ruled twice. An
/// entry nobody stamped rules nothing. The line stands above the unread line
/// when both fall in one place, because the unread line belongs against the
/// message it marks.
function withDateLines(entries, now) {
  const ruled = [];
  let day = "";
  for (const entry of entries) {
    const entryDay = chatDayKey(entryCreatedAt(entry));
    if (entryDay > day) {
      day = entryDay;
      const above = ruled.at(-1) === UNREAD_LINE_ENTRY ? ruled.length - 1 : ruled.length;
      ruled.splice(above, 0, { key: `date:${day}`, html: chatDateDividerHtml(day, now) });
    }
    ruled.push(entry);
  }
  return ruled;
}

const NO_RUNS_OPEN = new Set();

/// The page a conversation is drawn on, for a caller that names none: a link
/// out to another agent's conversation needs the reader's own project and
/// machine to write a workspace route from, and a render given neither points
/// at whatever the sender alone can name.
const NOWHERE_IN_PARTICULAR = Object.freeze({ deviceId: null, projectId: null });
const noRunItems = () => undefined;

// The plan composer's historical ids/copy, kept as the `composer: true`
// defaults so existing callers are unchanged.
const PLAN_COMPOSER_DEFAULTS = {
  inputId: "planthreadinput",
  sendId: "planthreadsend",
  hintId: "planthreadhint",
  placeholder: "Send a message to the planning agent…",
};

// `composer` is falsy (no composer), `true` (plan defaults), or an object
// overriding ids/placeholder/attachable — caller-scoped ids let two thread
// surfaces (the plan review and the run diff) each mount a composer on one page
// without colliding.
function threadComposerHtml(composer) {
  if (!composer) return "";
  return composerHtml({
    ...PLAN_COMPOSER_DEFAULTS,
    ...(composer === true ? {} : composer),
  });
}

/// The conversation's own status + lifecycle strip.
///
/// The surface bar carries tabs and a branch and nothing else, so where a run or
/// a task STANDS, and what you can do about it, belong to the thread that
/// records how it got there: the chip rides the conversation's title, and the
/// verbs sit at the end of the timeline, right above the box you would reply in.
function statusChipHtml(status) {
  if (!status || !status.label) return "";
  return `<span class="chip thread-state ${esc(status.cls || "")}">${esc(status.label)}</span>`;
}

function threadActionsHtml(actionsId) {
  return actionsId ? `<div class="thread-actions" id="${esc(actionsId)}"></div>` : "";
}

/// What the daemon said each activity run over this window totals. A thread
/// rendered straight off the wire (a first paint, a test) carries none, and a
/// run with no digest counts what is in hand.
///
/// The one reader, so a pane that draws a timeline and a pane that decides what
/// to fetch for it can never be reading two different answers.
export const digestsOf = (thread) => (thread && thread.activityDigests) || [];

/// The rows a timeline holds: its entries, with an empty-state row when no
/// conversation items are shown. Keep paging controls so a fully filtered
/// window still offers the older conversation the cache says remains.
/// Keyed like any other, so the reconciler takes it away the moment there is
/// something to say.
///
/// A timeline can be empty two ways, and they are not the same news. Nothing
/// was ever said — or the detail level the reader chose
/// (core/conversationDetail.js) admits none of what WAS said, which is a
/// conversation they can have back by asking for more of it. Two keys rather
/// than two bodies under one, so the reconciler swaps the row instead of
/// leaving the first answer standing.
const EMPTY_TIMELINE_ENTRY = { key: "empty", html: '<div class="thread-empty">No conversation yet.</div>' };
const NOTHING_AT_LEVEL_ENTRY = { key: "empty-level", html: '<div class="thread-empty">No messages match these settings.</div>' };

const timelineRows = ({ entries, itemCount, hiddenByLevel }) =>
  itemCount ? entries : [...entries, hiddenByLevel ? NOTHING_AT_LEVEL_ENTRY : EMPTY_TIMELINE_ENTRY];

/// The conversation's own head: what it is, how much of it there is, and where
/// the work it records stands.
const threadTitleHtml = (itemCount, status) =>
  `<span class="thread-title-text">Conversation${itemCount ? ` <span>${itemCount}</span>` : ""}</span>${statusChipHtml(status)}`;

/// The initial message a surface opened the conversation with, ahead of the
/// items, until the conversation itself holds it.
function itemsWithInitialMessage(sourceItems, initialMessage) {
  const body = String(initialMessage || "").trim();
  const alreadySaid = sourceItems.some(
    (item) => item.type === "message" && item.data?.role === "user" && String(item.data.body || "").trim() === body,
  );
  if (!body || alreadySaid) return sourceItems;
  return [{ type: "message", data: { role: "user", body, seen_at: "initial" } }, ...sourceItems];
}

export function threadHtml(thread, options = {}) {
  const agentLabel = harnessLabel(thread, options.agentLabel);
  const items = itemsWithInitialMessage((thread && thread.items) || [], options.initialMessage);
  const built = timelineEntries(items, agentLabel, thread && thread.id, digestsOf(thread), options);
  // The timeline draws the avatar spine, and the messages sit in the gutter it
  // runs down. With nothing on the record there is neither, so the empty case
  // says so and the CSS drops both rather than ruling a line beside a sentence.
  const empty = built.itemCount ? "" : " is-empty";
  return `<section class="review-thread pane-col${empty}">
    <div class="thread-title">${threadTitleHtml(built.itemCount, options.status)}</div>
    ${userMessageNavHtml(built)}
    <div class="thread-items thread-timeline${empty}">${timelineRows(built).map((row) => row.html).join("")}</div>
    <div class="thread-revision-view" hidden></div>
    ${threadActionsHtml(options.actionsId)}
    ${threadComposerHtml(options.composer)}
  </section>`;
}

/// What the paint is drawn from, as one string.
///
/// The conversation repaints on a poll and on every event, and most of those
/// ticks resolve exactly what the last one did. This is the one place the
/// inputs of a paint are named, so a tick that moved none of them can build
/// nothing at all: the window's delivery point and how many items it holds,
/// what the daemon said each run totals, which runs are open and which of them
/// have their items in hand, whose conversation it is and what that agent is
/// called, the offer state riding the last message, where the unread line is
/// ruled, and how much of the conversation the reader asked to see
/// (core/conversationDetail.js) — a level is a different timeline off the same
/// items, so a tick that changes only the level still has to build.
export function chatPaintFingerprint({
  deliveredSequence,
  itemCount,
  digests,
  openRunKeys,
  fetchedRunKeys,
  selectedAgentId,
  agentLabel,
  sending,
  choiceState,
  unreadFrom,
  detail,
  agentLabels,
  secretMetadata,
  slice,
}) {
  return [
    deliveredSequence,
    itemCount,
    digestsSignature(digests),
    keysSignature(openRunKeys),
    keysSignature(fetchedRunKeys),
    selectedAgentId || "",
    agentLabel || "",
    sending || "",
    choiceState || "",
    unreadFrom ?? "",
    detailSignature(detail),
    // A tracking notice names an agent, and that name comes off the feed: a
    // rename has to repaint a line that is already on screen.
    agentLabels || "",
    secretMetadata || "",
    // What the reference index can answer for (#229). A list lands after the
    // first paint, and when it does, prose becomes links; the version covers
    // every project, so a reference to another project's workspace repaints.
    referenceIndexVersion(),
    // How much of the conversation the panel draws (core/timelineSlice.js): a
    // reader asking for more changes nothing else here.
    slice || "",
  ].join("|");
}

const detailSignature = (detail) => detail ? `${detail.activity}:${detail.otherAgents}` : "";

const lastCallSignature = (call) => (call ? `${call.sequence}:${call.outcome || ""}` : "");

const digestsSignature = (digests) =>
  (digests || [])
    .map(
      (digest) =>
        `${digest.from_sequence}-${digest.through_sequence}:${digest.rows}:${digest.tool_calls}:${lastCallSignature(digest.last_tool_call)}`,
    )
    .join(",");

const keysSignature = (keys) => [...(keys || [])].sort().join(",");

/// The offers in hand as the paint sees them: what has been picked and not yet
/// sent, and what is being sent right now. Both are this module's own state —
/// the chips write it and the timeline reads it — so a paint that skips has to
/// be able to see it move.
export function threadOfferState(threadState = createThreadState()) {
  return threadState.snapshot();
}

const NOTHING_SAID_YET = { items: [] };

/// Whether the conversation is drawn as one that has nothing on the record —
/// the timeline draws the avatar spine, and with nothing to hang on it there is
/// neither spine nor gutter.
function showEmptyThread(section, empty) {
  section.classList.toggle("is-empty", empty);
  section.querySelector(".thread-items").classList.toggle("is-empty", empty);
}

/** The tick markup each nav source was last written with. Rewriting it resets
 *  the tick window, which re-patches every tick even when no message moved. */
const paintedTicks = new WeakMap();

/// Draw a conversation into `container` as keyed rows.
///
/// The frame — the title, the timeline, the revision viewer, whatever composer
/// the caller asked for — is written once, from the same builder `threadHtml`
/// is; the rows inside it are the reconciler's from then on, so a row nobody
/// changed keeps its element and everything the browser hangs off it: the
/// selection in it, the fold the reader opened, the picture it had fetched, and
/// the place scroll anchoring was holding.
///
/// Answers whether the frame was written this time, which is when the caller
/// has to wire what is in it.
export function paintThreadEntries(container, built, options = {}) {
  const framed = !container.querySelector(".thread-items");
  if (framed) {
    writeThreadKeepingComposer(container, threadHtml(NOTHING_SAID_YET, options));
    container.querySelector(".thread-items").replaceChildren();
  }
  const section = container.querySelector(".review-thread");
  patchInnerHtml(section.querySelector(".thread-title"), threadTitleHtml(built.itemCount, options.status));
  showEmptyThread(section, !built.itemCount);
  const timeline = section.querySelector(".thread-items");
  paintTimelineRows(timeline, timelineRows(built), options.activityMotion);
  wireCompactMessages(timeline, built.threadState);
  const source = section.querySelector(".thread-user-nav-source");
  const ticks = built.userTicks.map(userMessageTickHtml).join("");
  if (paintedTicks.get(source) !== ticks) {
    source.innerHTML = ticks;
    paintedTicks.set(source, ticks);
    section.querySelector(".thread-user-nav-list").removeAttribute("data-window-start");
  }
  syncUserMessageTicks(container);
  return framed;
}

const rowOfOperation = (rows, operationId) => rows.find((row) => row.item?.data?.operation_id === operationId);

/// The element that draws an operation's message, whichever key it stands
/// under by now, or null while nothing drawn carries it.
export function operationRowElement(container, built, operationId) {
  const row = rowOfOperation(built.entries, operationId);
  if (!row) return null;
  const drawn = container.querySelectorAll(".thread-items > [data-key]");
  return [...drawn].find((element) => element.getAttribute("data-key") === row.key) ?? null;
}

/// A receipt gives a message being sent its sequence, and with it another key.
/// The row moves to that key first, so it is patched rather than made again,
/// which would play it in a second time.
function carryAcknowledgedRows(timeline, rows) {
  for (const element of timeline.querySelectorAll(`:scope > [data-key^="${operationKey("")}"]`)) {
    const key = element.getAttribute("data-key");
    const row = rowOfOperation(rows, key.slice(operationKey("").length));
    if (row && row.key !== key) rekeyEntry(timeline, key, row.key);
  }
}

function paintTimelineRows(timeline, rows, motion) {
  carryAcknowledgedRows(timeline, rows);
  const arrivals = watchArrivals(timeline);
  const painted = patchList(timeline, rows, {
    keyOf: (row) => row.key, render: (row) => row.html, signatureOf: (row) => row.html, onEnter: arrivals.onEnter,
  });
  arrivals.settle();
  painted.forEach((element, index) => {
    const row = rows[index];
    if (!row.runRows) return;
    const list = element.querySelector(".thread-activity-run-list");
    paintActivityPreview(list, row.runRows(), row.open, motion);
  });
}

/// The parts of a rendered thread a repaint may overwrite. The composer is
/// deliberately not among them, and neither is the revision viewer — both are
/// state the reader put there, and the poll knows nothing about either.
const REPAINTED_PARTS = [".thread-title", ".thread-user-nav", ".thread-items", ".thread-actions"];

/// What makes two composers the same box: the input it writes into, and
/// whether it takes files. Anything else about it (the placeholder) is moved
/// onto the live one rather than rebuilt.
const composerSignature = (composer) => {
  const input = composer.querySelector("textarea");
  return `${input ? input.id : ""}:${composer.querySelector(".composer.attachable") ? "files" : "text"}`;
};

/// Whether the live composer can stay: the same box on both sides, or no box on
/// either — a surface that pins its composer OUTSIDE the thread (the agent
/// rail) renders none here, and two renders that both carry none agree.
const composerSurvives = (live, next) => {
  const liveComposer = live.querySelector(".thread-composer");
  const nextComposer = next.querySelector(".thread-composer");
  if (!liveComposer || !nextComposer) return !liveComposer && !nextComposer;
  return composerSignature(liveComposer) === composerSignature(nextComposer);
};

/// Write a freshly rendered thread into `container`, keeping what is live.
///
/// Every conversation surface re-renders the whole section on its poll, and
/// writing that string in replaces every element under it. Two things cannot
/// survive that. A composer inside the container loses the words, the caret and
/// the FOCUS — on a touch device the software keyboard opens and then shuts a
/// tick and a half later, so a message cannot be typed at all. And a timeline
/// that says exactly what it said a tick ago collapses any selection being made
/// in it and sends every inline image back for a re-fetch.
///
/// So only the parts that actually changed are written, and a composer the
/// render carries is matched against the live one rather than replaced:
/// everything the browser hangs off it (focus, selection, the keyboard, the
/// IME's composition) simply stays.
///
/// Returns whether the container was rewritten wholesale. True means the caller
/// must wire everything in it again, including any composer this render
/// created; false means the wired one is still there and re-wiring it would
/// throw away the tray's uploads.
// eslint-disable-next-line complexity -- ratchet: writeThreadKeepingComposer is at 11, cap 10 — reduce it, then drop this line
export function writeThreadKeepingComposer(container, html) {
  const live = container.querySelector(".review-thread");
  const rendered = container.ownerDocument.createElement("div");
  rendered.innerHTML = html;
  const next = rendered.querySelector(".review-thread");
  if (!live || !next || !composerSurvives(live, next)) {
    container.innerHTML = html;
    return true;
  }
  if (live.className !== next.className) live.className = next.className;
  for (const selector of REPAINTED_PARTS) {
    const target = live.querySelector(selector);
    const source = next.querySelector(selector);
    if (!target || !source) continue;
    // Most ticks resolve the same conversation, and the ones that do not
    // usually change a single message — the newest, while an agent writes it.
    // Writing the whole part in would collapse a selection being made in a
    // message, send every inline image back for a re-fetch, and leave the
    // browser's scroll anchoring with nothing to hold on to under a reader who
    // is mid-scroll. So the two are walked together and only the words that
    // actually changed are written; a part that says what it already said is
    // left untouched down to the last attribute.
    patchElement(target, source);
  }
  const liveInput = live.querySelector(".thread-composer textarea");
  const nextInput = next.querySelector(".thread-composer textarea");
  if (liveInput && nextInput && liveInput.placeholder !== nextInput.placeholder) {
    liveInput.placeholder = nextInput.placeholder;
  }
  return false;
}

function holdActivityToggle(scroller) {
  const button = scroller.ownerDocument.activeElement;
  if (!button?.matches(ACTIVITY_TOGGLE) || !scroller.contains(button)) return null;
  const { top, bottom } = button.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  return bottom > viewport.top && top < viewport.bottom ? { button, top } : null;
}

function restoreActivityToggle(scroller, anchor) {
  if (!anchor || scroller.ownerDocument.activeElement !== anchor.button || readerIsMoving(scroller)) return false;
  writeScrollTop(scroller, scroller.scrollTop + anchor.button.getBoundingClientRect().top - anchor.top);
  return true;
}

/// Repaint a conversation without moving anything the reader is holding onto:
/// their place in the timeline (core/paintKeepingPlace.js) and their place
/// inside every open activity run (core/activityRunScroll.js).
export function paintThreadKeepingPlace(scroller, paint, { olderItemsPrepended = false, opening = null, canLand, onLand, unreadTop, fallbackToStart = false, activityChanged = true } = {}) {
  const opens = (element) => opening ?? !element.querySelector(".review-thread");
  const policy = followConversation({ olderItemsPrepended, unreadSelector: UNREAD_LINE_SELECTOR, canLand, onLand, unreadTop, fallbackToStart });
  let motion;
  paintKeepingPlace(scroller, () => paintRunsShowingLatest(scroller, () => paint(motion)), {
    opening: opens,
    policy: {
      hold(element, isOpening) {
        const toggle = !isOpening && !olderItemsPrepended ? holdActivityToggle(element) : null;
        const held = policy.hold(element, isOpening);
        if (toggle) held.atBottom = false;
        if (!isOpening && !olderItemsPrepended) {
          motion = createActivityPreviewMotion(element, held, activityChanged, () => {
            if (!restoreActivityToggle(element, toggle)) policy.restore(element, held, true);
          });
        }
        return { held, toggle };
      },
      restore(element, { held, toggle }, changed) {
        motion?.prepare();
        if (!restoreActivityToggle(element, toggle)) policy.restore(element, held, changed);
        motion?.holdScroll();
      },
    },
  });
}

export function wireThreadRevisionLinks(root, loadRevision) {
  if (!root) return;
  root.querySelectorAll(".thread-revision-link").forEach((button) => {
    button.onclick = async () => {
      const thread = button.closest(".review-thread");
      const viewer = thread && thread.querySelector(".thread-revision-view");
      if (!viewer) return;
      viewer.hidden = false;
      viewer.innerHTML = `<div class="thread-revision-head">Loading ${esc(button.dataset.revision)}…</div>`;
      try {
        const revision = await loadRevision(button.dataset.revision);
        viewer.innerHTML = `<div class="thread-revision-head"><strong>${esc(revision.revision_id)}</strong><button type="button" aria-label="Close revision">×</button></div><pre>${esc(revision.contents || "")}</pre>`;
        viewer.querySelector("button").onclick = () => {
          viewer.hidden = true;
          viewer.innerHTML = "";
        };
      } catch (error) {
        viewer.innerHTML = `<div class="thread-revision-head selectable">Could not load revision: ${esc(error.message || String(error))}</div>`;
      }
    };
  });
}

/// Fill the images a rendered timeline is waiting on, and make the file chips
/// download what they name.
///
/// `load(path)` resolves `{mime, pages}` from the thread or task attachment
/// reader. Each page carries only its own base64 wire bytes.
/// Wire the suggested actions: the picking, and the one press that sends them.
///
/// `submit` takes `{ messageId, optionIds }`. A rejected promise or a resolved
/// `false` gives the offer back with the same chips marked. While the send is
/// pending, the offer stays shut so the choice can only be sent once.
export function wireThreadOptions(root, submit, threadState = createThreadState(), repaint) {
  if (!root) return;
  root.querySelectorAll(".thread-options").forEach((group) => {
    const messageId = group.dataset.message;
    const key = group.dataset.offer;
    const chips = [...group.querySelectorAll(".thread-option")];
    const send = group.querySelector(".thread-options-send");
    const picked = () => chips.filter((chip) => chip.classList.contains("chosen")).map((chip) => chip.dataset.optionId);
    const markPicked = (chip, chosen) => {
      chip.classList.toggle("chosen", chosen);
      chip.setAttribute("aria-pressed", String(chosen));
    };
    const shut = (closed) => {
      chips.forEach((chip) => {
        chip.disabled = closed;
      });
      if (send) send.disabled = closed || !picked().length;
    };
    const finish = (accepted) => {
      if (!threadState.finishSending(key, accepted) || accepted) return;
      // The last rendered markup may already describe the idle offer, so a
      // repaint can skip the row and leave its temporary disabled state.
      if (root.contains(group) && group.dataset.offer === key && group.dataset.offerClosed !== "true") {
        const chosen = threadState.choice(key);
        chips.forEach((chip) => markPicked(chip, chosen.has(chip.dataset.optionId)));
        shut(false);
      }
      repaint?.();
    };

    chips.forEach((chip) => {
      chip.onclick = () => {
        if (chip.disabled) return;
        markPicked(chip, !chip.classList.contains("chosen"));
        // Remembered outside the markup, so the next repaint of the
        // conversation draws the selection back rather than clearing it.
        threadState.choose(key, picked());
        if (send) send.disabled = !picked().length;
      };
    });

    if (!send) return;
    send.onclick = async () => {
      const optionIds = picked();
      if (!optionIds.length || send.disabled) return;
      threadState.beginSending(key);
      shut(true);
      let accepted;
      try {
        accepted = await submit({ messageId, optionIds });
      } catch {
        accepted = false;
      }
      finish(accepted !== false);
    };
  });
}

async function actOnLocalPost(button, perform, payload, onError) {
  if (button.disabled) return false;
  button.disabled = true;
  try {
    return await perform(payload) !== false;
  } catch (error) {
    onError?.(error);
    return false;
  } finally {
    button.disabled = false;
  }
}

/** Read dirty editors before a cache paint removes their controls. An edit
 * already submitted is handled by its transaction result. */
export function displacedPostEdits(root, items) {
  const displaced = [];
  for (const input of root.querySelectorAll(".thread-post-editor[open] textarea")) {
    if (input.value === input.defaultValue || input.form.querySelector('[type="submit"]').disabled) continue;
    const { threadLocalPost: operationId } = input.closest("[data-thread-local-post]").dataset;
    const message = items.find((item) => item.data?.operation_id === operationId)?.data;
    if (message && !editablePost(message)) displaced.push({ operationId, body: input.value });
  }
  return displaced;
}

function wireLocalPostEditor(editor, operationId, perform, onError) {
  const summary = editor.querySelector("summary");
  const form = editor.querySelector("form");
  const input = form.querySelector("textarea");
  const save = form.querySelector('[type="submit"]');
  const close = () => {
    editor.open = false;
    summary.focus({ preventScroll: true });
  };
  editor.ontoggle = () => {
    if (!editor.open) return;
    input.value = input.defaultValue;
    input.setCustomValidity("");
    input.focus({ preventScroll: true });
  };
  input.oninput = () => input.setCustomValidity("");
  form.querySelector("[data-thread-post-cancel]").onclick = close;
  form.onkeydown = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (input.required && !body) {
      input.setCustomValidity("Enter a message.");
      input.reportValidity();
      return;
    }
    if (await actOnLocalPost(save, perform, { action: "edit", operationId, body }, onError)) close();
  };
}

/** Wire actions for cached local posts. The caller owns the cache mutation and
 * checks that the operation still permits the requested action. */
export function wireThreadPostActions(root, perform, onError) {
  root?.querySelectorAll("[data-thread-local-post]").forEach((group) => {
    const operationId = group.dataset.threadLocalPost;
    const sequence = group.dataset.threadFailedSequence;
    const identity = sequence === undefined ? { operationId } : { operationId, sequence: Number(sequence) };
    const editor = group.querySelector(".thread-post-editor");
    if (editor) wireLocalPostEditor(editor, operationId, perform, onError);
    group.querySelectorAll("button[data-thread-post-action]").forEach((button) => {
      button.onclick = (event) => {
        // The first press can move another message under the pointer, and the
        // second press of a double click is not meant for that one.
        if (event.detail > 1) return;
        actOnLocalPost(button, perform, { action: button.dataset.threadPostAction, ...identity }, onError);
      };
    });
  });
}

/// Wire the sent-message lines: one press opens the whole of what was sent.
///
/// The line is a button, so the press is the browser's own — a pointer, a tap,
/// Enter, Space. The keys are taken on the way down and the browser's own
/// activation cancelled, so one press is one toggle however it arrived.
///
/// What is open is remembered outside the markup, so the next repaint of the
/// conversation draws it open rather than shutting it under the reader.
export function wireThreadSentMessages(root, threadState = createThreadState()) {
  if (!root) return;
  root.querySelectorAll(".thread-sent-preview").forEach((line) => {
    const item = line.closest(".thread-sent");
    const body = item && item.querySelector(".thread-body");
    const show = (open) => {
      line.setAttribute("aria-expanded", open ? "true" : "false");
      if (body) body.hidden = !open;
      threadState.openSentMessage(line.dataset.sentMessage, open);
    };
    const shut = () => line.getAttribute("aria-expanded") !== "true";
    line.onclick = () => show(shut());
    line.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      show(shut());
    };
  });
}

/// Wire the press under a folded arrival: one press unfolds the report, a
/// second folds it back.
///
/// The fold itself is a class on the card, so opening one costs no reflow of
/// anything else and the whole report was in the markup all along. What is
/// open is remembered outside the markup, so the next repaint draws it open
/// rather than shutting it under the reader mid-read.
export function wireThreadArrivals(root, threadState = createThreadState()) {
  if (!root) return;
  root.querySelectorAll(".thread-arrival-press").forEach((press) => {
    // What the press toggles is what it says it controls: the arrival's card
    // for a report, and the task's own body for a handed-over task. Reading
    // it off `aria-controls` is how one press serves both without either
    // knowing about the other.
    const card = root.ownerDocument?.getElementById(press.getAttribute("aria-controls"))
      || press.closest(".thread-message")?.querySelector(".thread-comment-card");
    const show = (open) => {
      press.setAttribute("aria-expanded", open ? "true" : "false");
      card?.classList.toggle("thread-arrival-folded", !open);
      threadState.openArrival(press.dataset.arrivalMessage, open);
    };
    const folded = () => press.getAttribute("aria-expanded") !== "true";
    press.onclick = () => show(folded());
    press.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      show(folded());
    };
  });
}

const compactMessageStates = new WeakMap();

function showCompactMessage(row, open) {
  row.open = open;
  compactMessageStates.get(row)?.openCompactMessage(row.dataset.compactMessage, open);
}

function wireCompactMessages(timeline, threadState) {
  for (const row of timeline.querySelectorAll(COMPACT_MESSAGE_SELECTOR)) {
    compactMessageStates.set(row, threadState);
    row.firstElementChild.onclick = (event) => {
      event.preventDefault();
      showCompactMessage(row, !row.open);
    };
  }
}

/// Fill and open the attachment tiles under `root` (core/threadAttachments.js).
export function wireThreadAttachments(root, load, threadState = createThreadState(), options = {}) {
  wireAttachmentTiles(root, load, threadState, { ...options, deferredDetails: COMPACT_MESSAGE_SELECTOR });
}

/// Whether a press is the browser's rather than the app's. A middle click, or
/// a click held with a modifier, means "open this somewhere else" — another
/// tab, another window — and a real link already knows how.
export const pressIsTheBrowsers = (event) =>
  event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;

/**
 * Wire the reference chips under the messages of a conversation.
 * `openLink(link)` navigates the app to the work item a chip names.
 */
export function wireThreadLinks(root, openLink) {
  if (!root) return;
  root.querySelectorAll(".thread-reference").forEach((chip) => {
    const link = linkFromDataset(chip.dataset);
    chip.onclick = (event) => {
      event.preventDefault();
      openLink(link);
    };
  });
}

/// Wire a thread composer's submit path: draft restore, re-entry guard,
/// in-place button restore, and Cmd/Ctrl+Enter.
///
/// Shared because the plan and diff composers are the same gesture and drifted
/// apart once: Cmd+Enter reaches submit without the button's native disabled
/// gate, so a composer that only disables the button double-posts on the retry
/// a wedged-looking box invites. Restoring the button here — before any
/// repaint — keeps that true even when the caller's rebuild is frozen.
///
/// `onSubmit(body, attachments)` does the transport. `onInterrupt` stops the
/// active turn when the empty composer is showing its stop control. `upload` (with the
/// `readAttachments`/`writeAttachments` draft pair) turns the box into one that
/// takes files; without it the composer is the plain text box it always was.
///
/// Returns a controller: `setCanInterrupt(flag)` moves the send between its two
/// shapes in place, for a surface whose poll can change the answer under a box
/// somebody is typing in.
function mountViewingContext(root, inputId, viewingContext) {
  const tray = root.querySelector(`#${composerPartIds(inputId).context}`);
  // Rail stamp refreshes can announce unchanged context. Keep its nodes and
  // any legitimate transition already in flight; the live DOM may include
  // expanded disclosures or a motion snapshot, so compare the render input.
  let paintedHtml = null;
  const paint = (context = viewingContext?.snapshot?.()) => {
    if (!tray) return;
    const chips = viewingContextChipsHtml(context, { removable: true });
    // Whether this place is the conversation's at all (core/chatContextGate.js)
    // leads the line; the surface re-announces when the reader moves.
    const html = contextGateHtml(viewingContext?.share?.(), Boolean(chips)) + chips;
    if (html === paintedHtml) return;
    paintedHtml = html;
    const expanded = new Set([...tray.querySelectorAll("details[data-context-group][open]")].map((detail) => detail.dataset.contextGroup));
    const holder = document.createElement("div");
    holder.innerHTML = html;
    holder.querySelectorAll("details[data-context-group]").forEach((detail) => { detail.open = expanded.has(detail.dataset.contextGroup); });
    setMotionRowHtml(tray, holder.innerHTML);
    tray.querySelectorAll("details[data-context-group]").forEach((detail) => { detail.open = expanded.has(detail.dataset.contextGroup); });
    tray.querySelectorAll(":scope > :not([data-motion-snapshot]) button").forEach((button) => {
      button.onclick = () => {
        const group = button.closest("[data-context-indices]");
        if (group) viewingContext.removeMany(group.dataset.contextIndices.split(",").map(Number));
        else viewingContext?.remove?.(Number(button.closest("[data-context-index]").dataset.contextIndex));
      };
    });
  };
  const unsubscribe = viewingContext?.subscribe?.(paint);
  paint();
  return unsubscribe;
}

const EMPTY_SECRET_COMPOSER = Object.freeze({
  open() {},
  chipsHtml: () => "",
  wire() {},
  entries: () => [],
});

const activeSecretComposer = (secretComposer) => secretComposer || EMPTY_SECRET_COMPOSER;

const mountThreadAttachments = (root, upload, options) => {
  if (!upload) return null;
  return mountComposerAttachments(root, { ...options, upload });
};

/** The composer region's own opening and closing. A surface that mounts a
 *  plain field has none, only the field's own fit and focus. */
function mountThreadExpansion(input, fit) {
  const region = input.closest(".thread-composer");
  const box = input.closest(".composer");
  if (!region || !box) return { fit, focus: () => input.focus(), dispose() {} };
  return mountComposerExpansion(region, { box, input, fit });
}

/// Wire a conversation's composer. `onSubmit(body, attachments, options)` sends;
/// `submissionOwnsDraft` says it takes the draft itself. A recording goes
/// through the same call with no words and `{ standalone: true }`: what is
/// typed is not part of it and must stay. `voice` is `{ key, deviceId,
/// availability }` as `core/voiceMessage.js` takes them, or null for none.
export function wireThreadComposer(root, {
  ids,
  onSubmit,
  onInterrupt,
  readDraft,
  writeDraft,
  writeDraftInput,
  onError = () => {},
  upload,
  readAttachments,
  writeAttachments,
  submissionOwnsDraft = false,
  viewingContext,
  secretComposer,
  secretAttachable = false,
  voice: voiceOptions,
}) {
  if (!root) return null;
  const input = root.querySelector(`#${ids.input}`);
  const send = root.querySelector(`#${ids.send}`);
  if (!input || !send) return null;
  const control = root.querySelector(`#${composerPartIds(ids.input).sendControl}`);
  const hint = ids.hint ? root.querySelector(`#${ids.hint}`) : null;
  const unsubscribeContext = mountViewingContext(root, ids.input, viewingContext);
  const secrets = activeSecretComposer(secretComposer);

  const say = (message) => {
    if (hint && hint.textContent !== message) hint.textContent = message;
  };
  let canInterrupt = send.dataset.action === "stop-agent";
  let submitting = false;
  let blocked = false;
  let blockingNote = "";
  let tray = null;
  let voice = null;
  const hasText = () => input.value.trim() !== "";
  const hasAttachments = () => Boolean(tray && !tray.isEmpty());
  const paintWithoutVoice = (button, { busy, ...holds }) => {
    const next = primaryAction({ voice: "idle", ...holds });
    paintPrimaryButton(button, { ...next, disabled: next.disabled || (next.action === "send" && busy) });
  };
  // Every keystroke asks, and only what changed is written.
  const paintAction = () => {
    if (submitting || !control) {
      send.disabled = submitting || blocked;
      return;
    }
    (voice?.paintSend || paintWithoutVoice)(send, {
      label: "Send message", busy: blocked, agentRunning: canInterrupt,
      hasText: hasText(), hasAttachments: hasAttachments(),
    });
  };
  const uploadingNote = "A file is still attaching. Press Send again when it finishes.";
  let failedUploadNote = "";
  const attachmentsChanged = () => {
    if (failedUploadNote && !tray?.hasFailed()) {
      if (hint?.textContent === failedUploadNote) say("");
      failedUploadNote = "";
    }
    if (hint?.textContent === uploadingNote && !tray?.busy()) say("");
    queueMicrotask(paintAction);
  };
  tray = mountThreadAttachments(root, upload, {
    ids,
    readAttachments,
    writeAttachments,
    onError: (message) => {
      if (tray?.hasFailed()) failedUploadNote = message;
      say(message);
    },
    onChange: attachmentsChanged,
    secretAttachable,
    onSecret: () => secrets.open(),
    extraChipsHtml: () => secrets.chipsHtml(),
    wireExtraChips: (trayRoot) => secrets.wire(trayRoot),
    hasExtra: () => Boolean(secrets.entries().length),
  });

  input.value = readDraft();
  const inputRange = writeDraftInput && trackDraftInput(input);
  input.oninput = (event) => {
    if (writeDraftInput) writeDraftInput(input.value, inputRange(event));
    else writeDraft(input.value);
    if (!blocked) say("");
    paintAction();
  };
  const grow = autoGrow(input);
  const expansion = mountThreadExpansion(input, grow);
  const fitToText = expansion.fit;
  /** A send that owns the draft has already cleared it. Clearing it again would
   *  count as a newer edit, and a refused message could not be put back. */
  const clearTray = () => {
    if (submissionOwnsDraft) tray?.replaceDraft(readAttachments?.() || []);
    else tray?.clear();
  };
  voice = voiceOptions && mountVoiceMessage(root, {
    ...voiceOptions, inputId: ids.input, noun: "message", upload,
    tray: () => tray && { ...tray, clear: clearTray },
    deliver: (files) => onSubmit("", files, { standalone: true }),
    onChange: () => paintAction(),
  });

  /** Run one press of the button to its end. A second press waits for it: the
   *  keyboard path has no disabled gate of its own. Work handed over at once
   *  ends within the press, so the next message is never turned away. */
  const attempt = async (work) => {
    submitting = true;
    paintAction();
    let failed = () => {};
    try {
      const pending = work();
      if (pending) await pending;
    } catch (error) {
      // The text and the files stay put: a failed send must never cost the user
      // their words, and re-picking the files would be worse.
      failed = () => onError(error);
    }
    submitting = false;
    paintAction();
    failed();
  };

  const clearDraft = () => {
    if (!submissionOwnsDraft) writeDraft("");
    input.value = "";
    fitToText();
    clearTray();
  };

  const sendDraft = () => {
    const words = input.value;
    const sent = onSubmit(words.trim(), tray ? tray.attachments() : []);
    return sent?.then ? sent.then((saved) => {
      if (saved === false || !input.isConnected) return;
      if (submissionOwnsDraft) {
        input.value = readDraft();
        fitToText();
        clearTray();
      } else if (input.value === words) clearDraft();
    }) : clearDraft();
  };

  const attachmentProblem = () => {
    if (tray?.busy()) return uploadingNote;
    return tray?.failure() || "";
  };

  const submit = () => {
    // The message names its files by path, so posting before they land would
    // hand the agent a reference to bytes that do not exist yet.
    const fileProblem = attachmentProblem();
    if (fileProblem) return say(fileProblem);
    if (voice?.ready()) return attempt(() => voice.send());
    // A file on its own is a message; words are only required when there is
    // nothing else being sent.
    if (hasText() || hasAttachments()) return attempt(sendDraft);
    say("Type a message first.");
    return input.focus();
  };

  const presses = { "stop-agent": () => onInterrupt && attempt(onInterrupt) };
  keepFieldFocusOnSend(send, input);
  focusFieldFromRuntime(root, input);
  send.onclick = () => (send.disabled ? undefined : (presses[send.dataset.action] || submit)());

  /// Record whether the active turn can be stopped. A request already in
  /// flight keeps its disabled control until it settles, then paints the latest
  /// turn and draft state.
  const setCanInterrupt = (wanted) => {
    if (!control || Boolean(wanted) === canInterrupt) return;
    canInterrupt = Boolean(wanted);
    paintAction();
  };

  paintAction();
  input.onkeydown = (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!send.disabled) submit();
    }
  };

  const setBlocked = (wanted, message = "") => {
    blocked = !!wanted;
    paintAction();
    if (submitting) return;
    const next = blocked ? message : "";
    if (next !== blockingNote && (blocked || hint?.textContent === blockingNote)) say(next);
    blockingNote = next;
  };

  return {
    setCanInterrupt,
    setBlocked,
    setSecretAttachable(enabled) {
      tray?.setSecretAttachable(enabled);
    },
    refreshSecrets() {
      tray?.dropSecretPlaceholders(secrets.entries().map(({ name }) => name));
      tray?.refresh();
      paintAction();
    },
    /// The recipient may have changed: whether it can listen is asked again.
    syncDraft() {
      if (!input.value && readDraft()) {
        input.value = readDraft();
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      tray?.restoreDraft();
      paintAction();
    },
    /// Open the box with the caret after the draft.
    focus: () => expansion.focus(),
    /// Whether a recording is being made or waits unsent.
    holdsRecording: () => Boolean(voice?.active()),
    /// Put files in the tray as a drop on the box would — for a drop that
    /// landed somewhere else and was carried here.
    addFiles: (files) => {
      if (tray) tray.addFiles(files);
    },
    dispose: () => {
      unsubscribeContext?.();
      tray?.dispose();
      voice?.dispose();
      expansion.dispose();
    },
  };
}
