// DOM-light controller for the Changes surface: a left rail (— where a view
// plugs one in — the review aggregate at the top, Uncommitted under it with its
// +/− counts, and the commit list under both) driving a right detail pane. Every
// changeset the pane can show renders through ONE renderer: stacked full file
// diffs with line numbers, a per-file header carrying counts, a ✎, and a ⋯ for
// the file's own verbs. There is no staging and no changed-files list — commit
// is commit-all, and per-file discard lives in the ⋯.
//
// What it draws comes off the cache: the `status`, `log` and `unpushed`
// records a push keeps true, and a `patch` record per commit whose patch has
// been read — beside the pages it is kept in where one record cannot hold it. It repaints when one of them moves, under a keyed freeze that
// also holds while the reviewer is mid-comment, has a menu open, or has a git
// action in flight.
//
// Three reads are left on the wire and all three write what they got back:
// a checkout the cache holds nothing for at all (a project's own directory is
// no entity, and a workspace source is not one the sync layer walks), an older
// page of history the reader asked for, and the patch behind a commit they
// opened that nothing holds one for. The pure helpers (the repaint key, the
// option lists) are exported for unit tests; mountGitPane is the only
// DOM-touching entry point.

import { applyMountedGitChanges, applyProjectSourceChanges } from "./cacheSync.js";
import { workspaceCommentMessages } from "./workspaceCommentMessages.js";
import { reviewCommentContext } from "./reviewCommentContext.js";
import { esc } from "./text.js";
import { directoryCacheId, syncWalksCheckout } from "./directoryScope.js";
import { gitToolbarHtml, AGENT_COMMIT_MESSAGE } from "./gitRender.js";
import {
  changesRailEntries,
  uncommittedHeaderHtml,
  commitHeaderHtml,
  changesetPlaceholderHtml,
} from "./changesRender.js";
import {
  changesSelectionSummary,
  defaultChangesSelection,
  selectionAfterPoll,
  commitBoxVisible,
  commitAllPaths,
  commentsSupported,
  hasUncommittedChanges,
} from "./changesModel.js";
import { createAgentSelection } from "./agentSelection.js";
import { createCommentLayer } from "./changesComments.js";
import { changedSinceChangeset, stampChangeset } from "./reviewMemory.js";
import { createFileFolds, fileKey, pathOf } from "./diff.js";
import { fileFoldOf, pagesNoticeHtml, stackClaims } from "./diffRender.js";
import { fileStackEntries, fileViewFromStatus } from "./fileEntries.js";
import { watchEditedTimes } from "./editedTime.js";
import { createFileDiffs } from "./fileDiffs.js";
import { timedPaint } from "./paintTiming.js";
import { DIFF_PLACE_KEEPING, createChangesetPaint } from "./diffPlace.js";
import { initPaneDrawer, paneDrawerHtml } from "./paneDrawer.js";
import { closeSplitMenusWithin, mountSplitButton } from "./splitButton.js";
import { mountChangesComposer } from "./changesComposer.js";
import { commitPaths, createReviewMarks } from "./reviewMarks.js";
import { toggleSecretSpoiler } from "./secrets.js";
import { onBridgeGreeted, watchChanges } from "./changeEvents.js";
import { lazyViewReadsEnabled } from "./scopedSyncRuntime.js";
import { chooseFilePushKind } from "./directoryPages.js";
import { writeDirectoryGit } from "./directoryGitCache.js";
import { completeGitStatus } from "./gitPushCache.js";
import { cachedSubKeys, mergeCached, mergeCachedRecordsTogether, readCached, readCachedMany, recordWriteOf, subscribeCache, writeCached } from "./localCache.js";
import { COMMIT_PATCH_MAX_BYTES, PATCH_RECORD_KIND } from "./cacheThresholds.js";
import { withinBytes } from "./cacheLifetime.js";
import { WHOLE_ANSWER } from "./cachedBodies.js";
import {
  BODY_PAGE_BYTES,
  joinedText,
  pageFollows,
  pageFromAnswer,
  readBodyPages,
  textPagesOf,
  writeBodyPage,
  writeBodyPages,
} from "./bodyPages.js";
import { patchList } from "./patchList.js";
import { paintKeepingPlace } from "./paintKeepingPlace.js";
import { MUTATION_THREAD_PAGE } from "./thread.js";
import { el } from "../dom.js";
import { createParsedDiffCache } from "./parsedDiffCache.js";
import { createDiffViewport } from "./diffViewport.js";
import { createReviewPlug } from "./changesReview.js";
import { mountMeasuredHeight } from "./measuredInset.js";
import { DIFF_SORT_LATEST } from "./diffSort.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { watchUiState } from "./localUiState.js";
import { registerSyncRead, syncPaneShown } from "./syncVisibleScopes.js";
import { App } from "../appState.js";
import { commitPatchParams, createCommitDiffTarget, filteredCommitPatchKey } from "./commitDiffTarget.js";
const projectSourceWatchScope = (scope) => scope.project_id && scope.source_id && scope.source_path
  ? { kind: "project_source", project_id: scope.project_id, source_id: scope.source_id, source_path: scope.source_path } : undefined;
const needsLegacySourceWatch = (source, capabilities) => Boolean(source)
  && !(capabilities.changes?.projectSources && capabilities.changes?.filesHints);
const alwaysActive = () => true;
const workspaceDiffKeyFields = (ifDiffKey, address, before) =>
  ifDiffKey && (!address || before?.value) ? { if_diff_key: ifDiffKey } : {};

/** The unpushed answer a source read for itself, kept where the next mount of
 *  this source reads it — which is what puts the base on the rail on the first
 *  frame rather than one round trip later.
 *
 *  Written here because nothing else writes one for a source: the sync pass
 *  files its unpushed records under the board's entities, and a workspace
 *  source is not one of them. The shape is the pass's own — the base, the
 *  commit list and the diff key — with the body left out, which the diff
 *  record holds under its own cap. */
async function keepUnpushed(cacheScope, scope, payload, before, active, refreshLog = true) {
  const entityId = directoryCacheId(scope);
  const address = entityId ? cacheScope?.address({ entityId, kind: "unpushed" }) || null : null;
  if (!address) return false;
  const { patch, ...record } = payload;
  const changed = !before?.value || before.value.diff_key !== record.diff_key;
  await writeDirectoryGit(address, record, { before, active, staleKinds: changed && refreshLog ? ["log"] : [] });
  return true;
}

/** Workspace directories review everything not represented by their push
 * destination. The plug is created here so every workspace Git pane gets the
 * aggregate without each hosting view having to remember special wiring. */
export function createWorkspaceReview({ scope, callRpc, cacheScope = null, navigate = null, viewingContext = null, onBaseChange = () => {}, submit = null }) {
  let base = { kind: "empty", label: null };
  let lifetime = 0;
  /** Whether this device's bridge answers hunks per file (`git.changeset_diff`,
   *  API 1.4) — read off the greeting, never by trying the verb. */
  const perFileDiffs = () => bridgeCapabilities(cacheScope?.deviceId)?.diffs?.perFile === true;
  const plug = createReviewPlug({
    navigate,
    viewingContext,
    submit,
    cacheScope,
    entity: scope.workspace_id,
    // A workspace source is not an entity the sync layer walks — its records
    // are filed under the source, which only this side names — so this plug's
    // diff is the one it reads for itself, kept where the next mount of this
    // source will find it. Checkout invalidations refresh it explicitly.
    cacheEntity: directoryCacheId(scope),
    checkOnMount: true,
    fetchDiff: async (ifDiffKey, { active = alwaysActive } = {}) => {
      const readLifetime = lifetime;
      const address = cacheScope?.address({ entityId: directoryCacheId(scope), kind: "unpushed" });
      const before = address ? await readCached(address) : undefined;
      if (!active()) return null;
      const payload = await callRpc("git.unpushed", {
        ...scope,
        // The commit list, the base and the key, and — of a bridge that can
        // answer per file — none of the hunks. The aggregate patch of a
        // workspace with real work in it is most of a megabyte, and pulling
        // it on arrival is what a phone's first seconds went on. A bridge
        // that cannot is asked for the whole thing, exactly as before.
        ...(perFileDiffs() ? { patch: false } : {}),
        ...workspaceDiffKeyFields(ifDiffKey, address, before),
      });
      if (!active() || readLifetime !== lifetime) return null;
      if (!payload.unchanged) await keepUnpushed(cacheScope, scope, payload, before, () => active() && readLifetime === lifetime);
      return { ...payload, commentable: Boolean(submit) };
    },
    /** The hunks of the files the reader has open, out of the same
     *  unpublished changeset `git.unpushed` just described. A `range` asks
     *  for one page of one file's body (#95). */
    fetchFiles: (paths, { range } = {}) =>
      callRpc("git.changeset_diff", { ...scope, paths, ...(range ? { range } : {}) }),
  });
  return {
    ...plug,
    mount(...args) {
      lifetime += 1;
      return plug.mount(...args);
    },
    unmount() {
      lifetime += 1;
      plug.unmount();
    },
    /** What the cache already knows this diff is measured against, so the
     *  rail's subtitle is not a round trip late. */
    seedBase(next) {
      if (!next || (next.kind === base.kind && next.label === base.label)) return;
      base = next;
      onBaseChange();
    },
    getBase: () => base.label || (base.kind === "published_ancestor" ? "published history" : "Not pushed yet"),
    getRailSubtitle: () =>
      base.label ? `vs ${base.label}` : base.kind === "published_ancestor" ? "since published history" : "Not pushed yet",
  };
}

// ---- repo-management decision helpers (v2) -----------------------------
// Pure, exported, and load-bearing in the controller below. Every one tolerates
// the additive git.status fields being ABSENT on an older bridge.

/** The v2 repo-management surface (toolbar/banner/discard) only exists once the
 *  bridge reports repo_state — an older bridge omits it, and every new control
 *  degrades to hidden rather than rendering NaN/undefined text. */
export function supportsRepoManagement(status) {
  return Boolean(status && typeof status.repo_state === "string");
}

/** The ahead/behind chip data, or null when there is nothing meaningful to show:
 *  an older bridge (no repo_state), a detached/upstream-less branch (null
 *  upstream), or non-numeric counts. */
export function syncChipState(status) {
  if (!supportsRepoManagement(status)) return null;
  if (typeof status.upstream !== "string" || !status.upstream) return null;
  const ahead = Number(status.ahead);
  const behind = Number(status.behind);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
  return { ahead, behind };
}

/** Every toolbar verb is disabled while any action RPC is in flight (the same
 *  freeze that suppresses poll repaints), so a mid-action repaint never revives
 *  a live button to double-fire. */
export function toolbarControlsDisabled(inFlightCount) {
  return inFlightCount > 0;
}

/** The re-enable decision for the shared settle path: only once the LAST
 *  in-flight action settles do the controls come back (a nested/overlapping
 *  action must not revive a live button early). */
export function actionSettleReenables(inFlightCount) {
  return inFlightCount === 0;
}

/** The button vocabulary the git bar's verbs wear. The bar is a dense toolbar
 *  of secondary actions, so Fetch and the Pull/Push/Stash split buttons are all
 *  the app's mini button — no look of its own. */
export const TOOLBAR_BUTTON_VARIANT = "mini";

/** The controls one settled action re-enables — every toolbar verb PLUS the box
 *  under the diff. This is the single source S1 unifies on: a toolbar action's
 *  repaint disables that box's button (render() disables it while any action is
 *  in flight), so the SAME settle that re-enables the toolbar must also re-enable
 *  it, or a Fetch/Push leaves it stuck disabled. */
export function settleReenableSelectors() {
  return [".gtfetch", ".gtsync .btn", ".gtstash .btn", ".csbox-actions .btn:not(.caret)"];
}

/** Pull split button: fast-forward primary, then merge / rebase in the menu. */
export function pullSplitOptions() {
  return [
    { id: "pull", label: "Pull", description: "fast-forward only", busyLabel: "Pulling…" },
    { id: "pull_merge", menuLabel: "Pull (merge)", description: "merge the upstream changes", busyLabel: "Pulling…" },
    { id: "pull_rebase", menuLabel: "Pull (rebase)", description: "rebase onto the upstream", busyLabel: "Pulling…" },
  ];
}

/** Push split button: plain push, then a danger-styled force-push-with-lease
 *  (never a bare --force) gated behind an inline confirm in the controller. When
 *  `armed`, the force-push item reads "Confirm force push?" so the pending
 *  two-click confirm is VISIBLE in the menu (S2a) — not just a transient hint. */
export function pushSplitOptions(armed = false) {
  return [
    { id: "push", label: "Push", description: "push to the upstream", busyLabel: "Pushing…" },
    {
      id: "force_push",
      menuLabel: armed ? "Confirm force push?" : "Force push (with lease)",
      description: "overwrite remote history — safely",
      busyLabel: "Force pushing…",
      danger: true,
    },
  ];
}

/** Stash split button: stash everything (incl. untracked), then pop — the pop
 *  option carries the stash count as a badge only when there is a stash. */
export function stashSplitOptions(stashCount = 0) {
  const count = Number(stashCount) || 0;
  return [
    { id: "stash", label: "Stash", description: "stash all changes, including untracked", busyLabel: "Stashing…" },
    { id: "stash_pop", menuLabel: count > 0 ? `Pop stash (${count})` : "Pop stash", description: "apply and drop the latest stash", busyLabel: "Popping…" },
  ];
}

// The one place option ids become wire calls. Fresh params per call so a caller
// can never mutate the shared template.
const SYNC_RPC = {
  fetch: { method: "git.fetch", params: {} },
  pull: { method: "git.pull", params: {} },
  pull_merge: { method: "git.pull", params: { mode: "merge" } },
  pull_rebase: { method: "git.pull", params: { mode: "rebase" } },
  push: { method: "git.push", params: {} },
  force_push: { method: "git.push", params: { force: true } },
  stash: { method: "git.stash", params: {} },
  stash_pop: { method: "git.stash_pop", params: {} },
};

/** Map a sync/stash option id onto its RPC { method, params }. Throws on an
 *  unknown id (fail fast — a typo must not silently no-op). */
export function syncActionRpc(optionId) {
  const entry = SYNC_RPC[optionId];
  if (!entry) throw new Error(`unknown sync action ${optionId}`);
  return { method: entry.method, params: { ...entry.params } };
}

/** The inline two-click confirm machine shared by every destructive verb
 *  (discard, force push, merge abort): a first touch arms the control (returns
 *  its key as the new pending); a second touch of the SAME control fires and
 *  disarms; touching a different control re-arms that one. */
export function resolveInlineConfirm(pending, key) {
  if (pending === key) return { fire: true, pending: null };
  return { fire: false, pending: key };
}

/** How long an armed inline confirm stays live before it auto-disarms.
 *  A destructive verb (force push / discard / abort) armed and then abandoned
 *  must not stay one click from firing indefinitely. */
export const INLINE_CONFIRM_TTL_MS = 10000;

/** True when an armed confirm (stamped at `armedAt`) has aged past the TTL, so
 *  it should be disarmed and the pane repainted. `armedAt` null/undefined →
 *  nothing is armed → never expired. */
export function confirmExpired(armedAt, now, ttlMs = INLINE_CONFIRM_TTL_MS) {
  if (armedAt === null || armedAt === undefined) return false;
  return now - armedAt >= ttlMs;
}

// The destructive sync-menu options that require the inline confirm before they
// fire (the primary Pull/Push/Stash/Pop actions fire immediately).
const SYNC_CONFIRM_OPTIONS = new Set(["force_push"]);

/** True when a sync option must be confirmed once before it runs. */
export function syncActionNeedsConfirm(optionId) {
  return SYNC_CONFIRM_OPTIONS.has(optionId);
}

// The operation label for every abortable in-progress state (each maps to a
// state-appropriate `git … --abort` on the bridge). Kept as the single copy of
// the noun so the banner reads "<Op> in progress …" without a per-state string.
const REPO_STATE_OP_LABEL = {
  merging: "Merge",
  rebasing: "Rebase",
  "cherry-picking": "Cherry-pick",
  reverting: "Revert",
  bisecting: "Bisect",
};

/** The state banner decision for a non-clean repo, or null when clean/absent.
 *  This is the SINGLE source of the banner copy + `abortable` flag; gitRender's
 *  gitStateBannerHtml only renders what this returns. `abortable` gates the
 *  Abort button: only the in-progress ops (merge/rebase/cherry-pick/revert/
 *  bisect) can be aborted — merge_abort rejects "conflicted"/"other"/"clean",
 *  so offering Abort there would only produce errors. */
export function repoStateBanner(repoState) {
  const op = REPO_STATE_OP_LABEL[repoState];
  if (op) return { message: `${op} in progress — resolve conflicts, then continue.`, abortable: true };
  if (repoState === "conflicted")
    return { message: "Conflicts in the working tree — resolve them, then commit (or discard the files).", abortable: false };
  if (repoState === "other") return { message: "Repository is in an unusual state.", abortable: false };
  return null;
}

/** The repaint-freeze key for one reading of the records: the bridge's own status_key
 *  — a hash over everything a repaint depends on, branch and HEAD and repo state
 *  and every file's stage state and content key — plus the visible commit page.
 *  Unchanged key → the repaint leaves the DOM (and the user's caret) alone.
 *
 *  The status carries no patch any more: a file's body is fetched on its own and
 *  keyed by its content key, so what moved in the working tree reaches the key
 *  through the shape rather than through a megabyte of diff. */
export function gitPollKey(status, log, nowSeconds = Date.now() / 1000) {
  const commits = ((log && log.commits) || []).map((c) => c.hash).join(",");
  // A coarse minute bucket. With no poll behind it, this no longer forces a
  // repaint of its own: nothing re-reads the key on a quiet checkout, so
  // relative commit ages hold whatever they said until something moves. What
  // it does is keep a reading of records that are byte-for-byte what they
  // were from being frozen as unchanged once the minute has turned, so the
  // ages come forward with the next thing that does move.
  const minuteBucket = Math.floor(nowSeconds / 60);
  return [Boolean(status), status?.status_key, commits, Boolean(log && log.more), String(log?.highlight_key || ""), minuteBucket].join("\x03");
}

/** What to ask `git.status` with when this pane re-reads a checkout nobody
 *  else reads for it: the key it already holds, so a checkout that has not
 *  moved answers `{ unchanged: true }` and the bridge never serializes a shape
 *  nobody needed. A pane holding no status asks for the whole thing. */
export function ifStatusKey(status) {
  return status && status.status_key ? { if_status_key: status.status_key } : {};
}

/** The status the pane holds after such a read: the shape it was handed, or
 *  the one it already had when the bridge says the key it was sent still
 *  stands. */
export function statusAfterRead(answer, held) {
  if (answer?.unchanged && held?.stale) {
    const { stale, ...confirmed } = held;
    return confirmed;
  }
  return answer && answer.unchanged ? held : answer;
}

const statusInvalidations = (answer, before) => {
  if (!answer || answer.unchanged || !before?.value) return [];
  return answer.status_key && answer.status_key === before.value.status_key ? [] : ["log", "refs"];
};

/** The commit record after a page of older history: the page's commits behind
 *  the ones already held, and what that page said about there being more.
 *
 *  Written into the record rather than kept beside it, so the history the
 *  reader paged in is there on the next mount — and so a forward read, which
 *  puts new commits in front, cannot lose it. */
export function olderLogPage(held, page) {
  const known = new Set((held?.commits || []).map((commit) => commit.hash));
  const older = (page.commits || []).filter((commit) => !known.has(commit.hash));
  return { ...(held || {}), commits: [...(held?.commits || []), ...older], more: Boolean(page.more) };
}

/** A short or full SHA names a commit only when its prefix is unambiguous in
 *  the history currently held. */
export function commitInLog(log, sha) {
  if (!/^[0-9a-f]{4,40}$/i.test(sha || "")) return null;
  const matches = (log?.commits || []).filter((commit) => commit.hash.toLowerCase().startsWith(sha.toLowerCase()));
  return matches.length === 1 ? matches[0].hash : null;
}

/** The commit record after a fresh first page — what a mount of a checkout
 *  nobody else reads, and every mutation that answers with a log, comes back
 *  with.
 *
 *  A first page is the newest commits, never the whole history, so putting it
 *  over the record wholesale would throw away the older commits the reader
 *  paged in and the record was written to keep. Where the page names a commit
 *  the record already holds, the two histories are the same one and what the
 *  record holds behind the page stays behind it. Where it names none — a
 *  rebase, a reset, or more new commits than a page holds — the page is a
 *  history this record's commits are not part of, and it replaces them.
 *
 *  What the record says about there being MORE is about the history it holds;
 *  only where nothing is left behind the page does the page answer that. */
export function freshLogPage(held, page) {
  const arrived = new Set((page.commits || []).map((commit) => commit.hash));
  const heldCommits = held?.commits || [];
  const behind = heldCommits.filter((commit) => !arrived.has(commit.hash));
  // Nothing behind the page to keep, or nothing in common with it: the page is
  // the record either way.
  if (!behind.length || behind.length === heldCommits.length) return page;
  return { ...page, commits: [...(page.commits || []), ...behind], more: held.more ?? page.more };
}

/** The persisted namespace for a scope's in-progress commit-message draft.
 *  The memory stash adds its device/account ownership to this same namespace
 *  so tab switches and view-shell rebuilds restore drafts transparently.
 *  Keyed on the narrowest id the
 *  scope carries — a worktree scope names its project too, and keying on that
 *  would pool every worktree's draft with the project's own. */
export function gitDraftKey(scope) {
  if (scope.workspace_id || (scope.project_id && scope.source_id)) return directoryCacheId(scope);
  if (scope.run_id) return `run:${scope.run_id}`;
  if (scope.worktree_id) return `worktree:${scope.worktree_id}`;
  return `project:${scope.project_id || ""}`;
}

// Account/device/scope draft key -> the commit message typed so far.
// Persisted UI addresses still use gitDraftKey, for reload compatibility.
// Module-level on purpose:
// the pane is disposed and remounted on every tab switch and shell rebuild.
const commitDraftStash = new Map();
let commitDraftEpoch = App.accountEpoch;

function commitDraftStashKey(cacheScope, scope) {
  if (commitDraftEpoch !== App.accountEpoch) {
    commitDraftStash.clear();
    commitDraftEpoch = App.accountEpoch;
  }
  return JSON.stringify([App.accountEpoch, cacheScope?.deviceId || "", gitDraftKey(scope)]);
}

/** The draft a fresh render should show: a live box is the freshest truth (even
 *  when deliberately cleared); only a remount with no box falls back to the stash. */
export function resolveCommitDraft(liveBoxValue, stash, draftKey) {
  return liveBoxValue !== null ? liveBoxValue : stash.get(draftKey) || "";
}

/** Mirror a draft into the stash: non-empty persists, emptied frees the slot. */
export function syncCommitDraft(stash, draftKey, draft) {
  if (draft) stash.set(draftKey, draft);
  else stash.delete(draftKey);
}

/** Every commit variant leaves the tree committed, so all of them retire the
 *  scope's draft on success — including the bridge-side auto commit. */
export function commitVariantClearsDraft(optionId) {
  return optionId === "commit" || optionId === "agent_commit" || optionId === "auto_commit";
}

// The bridge's terminal git-scope rejections: a pane reading with one of these
// will never recover, so it must show the error instead of "loading..." forever.
const PERMANENT_GIT_SCOPE_ERRORS = [
  "unknown project_id",
  "unknown run_id",
  "unknown worktree_id",
  "provide exactly one of project_id",
];

/** True only for the bridge's permanent scope errors — every other read
 *  failure stays silent, and the next push or press asks again. */
export function isPermanentGitScopeError(message) {
  const text = String(message || "");
  return PERMANENT_GIT_SCOPE_ERRORS.some((known) => text.includes(known));
}

/** The poll's repaint-freeze decision: any in-flight action RPC suppresses the
 *  repaint outright (a repaint would remount the busy split button enabled and
 *  recreate checkboxes mid-RPC); otherwise a rendered pane is left alone while
 *  the key is unchanged, a commit draft is active, or an interaction is live
 *  (an armed inline confirm or an open file menu a repaint would clobber). */
export function pollRenderFrozen({ paneRendered, keyUnchanged, draftActive, actionInFlight, interactionActive = false }) {
  if (actionInFlight) return true;
  return Boolean(paneRendered && (keyUnchanged || draftActive || interactionActive));
}

/** Whether a document-level pointerdown should dismiss the pane's live
 *  interaction: a press OUTSIDE the pane disarms a pending confirm or closes an
 *  open file menu (an inside press never does — the pane's own handlers own
 *  it). Without this, an abandoned menu/confirm freezes the poll indefinitely
 *  (S5), since interactionActive stays true until a click inside disarms it. */
export function outsidePressDismisses({ inside, hasPendingConfirm, fileMenuOpen = false }) {
  if (inside) return false;
  return Boolean(hasPendingConfirm || fileMenuOpen);
}

/** The commit split-button option list: the plain Commit action first (primary),
 *  then whatever agent options the mounting view offers (task scope only).
 *  Commit is commit-all — there is no staged set for it to mean anything else. */
// Run states with a live/parked agent to reach — the states where the
// conversation on this surface can still dispatch work ("Ask agent to commit"
// below). The header button this list was once shared with is gone: talking to
// an agent belongs to the conversation, on the surfaces that host one.
const AGENT_MESSAGEABLE_STATES = ["building", "blocked", "failed", "idle_unreported", "interrupted"];

/** The task-scope agent-commit options for a task's state + goal: "Ask agent to
 *  commit" (run.message) only while the task is messageable, then the Build
 *  auto-commit (run.git_action commit) always. */
export function taskAgentCommitOptions(state, goal) {
  const options = [];
  if (AGENT_MESSAGEABLE_STATES.includes(state))
    options.push({
      id: "agent_commit",
      menuLabel: "Ask agent to commit",
      description: "The agent writes the message",
      busyLabel: "asking agent…",
    });
  options.push({
    id: "auto_commit",
    menuLabel: "Commit all (Build message)",
    description: `Stage everything and commit as Build: ${goal || ""}`,
    busyLabel: "committing…",
  });
  return options;
}

/** Mount the git pane into `container`. Returns { dispose }. `scope` is exactly
 *  one of { project_id } / { run_id }; `callRpc(method, params)` is the RPC
 *  channel; `agentCommitOptions` (run scope) appends to the commit button;
 *  `review` (task/worktree surfaces) plugs the surface's aggregate review diff
 *  in as the rail's "All changes" entry — the rail's top row, and where a
 *  surface that has one opens: { getBase(), mount(host), unmount() }, and the
 *  plug owns the detail pane's DOM while selected (this pane never repaints
 *  over it).
 *  `revisionId()` names the diff revision this surface's comments anchor to. */
// eslint-disable-next-line complexity -- ratchet: mountGitPane is at 21, cap 10 — reduce it, then drop this line
export function mountGitPane(
  container,
  {
    scope,
    callRpc,
    // The cache of the machine this checkout is on: the view hands it down.
    cacheScope,
    agentCommitOptions = [],
    review = null,
    revisionId = () => null,
    // Whose conversation the comments written here belong in: the agent whose
    // bubble is open in the rail beside this pane. Mounted without one (the
    // standalone Files/Changes hosts), the daemon answers with the entity's
    // first agent, which is what this surface always meant.
    agentSelection = createAgentSelection(),
    navigate = null,
    viewingContext = null,
    requestedCommit = null,
    requestedDiff,
    onCommitSelection = null,
  } = {},
) {
  // The local cache's address for this checkout. Workspace sources and bare
  // project directories use synthetic ids; runs/worktrees use their entity id.
  const cacheEntityId = directoryCacheId(scope);
  const cacheAddress = (kind, sub) =>
    cacheEntityId ? cacheScope?.address({ entityId: cacheEntityId, kind, sub }) || null : null;

  /** The workspace this pane's checkout is a source of, off the machine's own
   *  workspace list — which is the only record that says where each source is
   *  mounted, and what this pane needs to write a comment's path against the
   *  workspace root rather than against the source. */
  const cachedWorkspace = async () => {
    const address = cacheScope?.address({ entityId: "", kind: "workspaces" });
    const workspaces = (address ? (await readCached(address))?.value : null) || [];
    return workspaces.find((workspace) => (workspace.id || workspace.workspace_id) === scope.workspace_id) || null;
  };

  const submitComments = async (messages) => {
    const destination = agentSelection.scope();
    if (scope.workspace_id) {
      const workspace = await cachedWorkspace();
      if (!workspace) throw new Error("Workspace source directory is unavailable");
      messages = workspaceCommentMessages(messages, workspace, scope.source_id);
      const { entity_id } = await callRpc("workspace.ensure_conversation", { workspace_id: scope.workspace_id });
      if (!entity_id) throw new Error("Workspace conversation is unavailable");
      await callRpc("thread.post", { entity_id, ...destination, messages, ...MUTATION_THREAD_PAGE });
    } else {
      await callRpc("run.request_changes", { run_id: scope.run_id, ...destination, messages, ...MUTATION_THREAD_PAGE });
    }
  };
  if (!review && scope?.workspace_id && scope?.source_id) {
    review = createWorkspaceReview({ scope, callRpc, cacheScope, navigate, viewingContext, submit: submitComments, onBaseChange: () => render() });
  }
  const parsedDiffs = createParsedDiffCache();
  const viewport = createDiffViewport({
    repaint: () => renderAndFetch(),
    commentLayerBusy: () => commentLayer?.repaintBusy(),
    onNeedMore: (key) => readMoreOf(key),
  });
  const openFile = (navigate && navigate.openFile) || null;
  let disposed = false;
  let visible = true;
  let needsPaint = false;
  let checkoutRefreshPending = false;
  const checkoutShown = () => visible && syncPaneShown(container);
  const checkoutReadsAllowed = () => !lazyViewReadsEnabled(cacheScope?.deviceId) || checkoutShown();
  const refreshAllowed = (active) => !disposed && active() && checkoutReadsAllowed();
  let renderedKey = null; // gitPollKey of the last painted payloads
  let bodiesUnpainted = false; // a body the pane draws landed unpainted: a file's, or a commit's patch
  let lastStatus = null;
  let cachedHistoryOpened = false;
  let lastLog = null; // the poll's first page (limit default)
  let lastHighlightKey = null; // the remote-publication boundary used to highlight commits
  let lastUnpushed = null; // the unpushed record, for what the review is against
  // Rail selection, survives repaints. undefined until the first status lands:
  // where the surface opens depends on whether the tree is dirty (a clean branch
  // opens at the commit list with nothing selected and no commit box).
  let selected;
  let missingCommit = false;
  let reviewMounted = false; // the review plug currently owns the detail host
  let hint = ""; // sticky action hint/error, re-applied after each repaint
  // hash → the git.show payload held for that commit. A commit is immutable,
  // so a patch once read is the patch: this is the `patch` records, a patch
  // too big for one joined back from the pages it is kept in (#95).
  const patches = new Map();
  const diffTarget = createCommitDiffTarget(requestedCommit, requestedDiff);
  const filteredKey = (hash) => filteredCommitPatchKey(hash, diffTarget.pathFor(hash));
  const heldPatchKey = (hash) => patches.has(hash) && !headersOnly.has(hash) ? hash : filteredKey(hash);
  const patchOf = (hash) => patches.get(heldPatchKey(hash));
  const readableShowSource = (key) => !key.startsWith("[") || bridgeCapabilities(cacheScope?.deviceId)?.git?.showPaths === true;
  const showKey = (hash) => diffTarget.pathFor(hash) && bridgeCapabilities(cacheScope?.deviceId)?.git?.showPaths
    ? filteredKey(hash) : hash;
  // The hashes among those whose payload is the file headers rather than the
  // diff. A `patch` record written by an older client under a cap held what
  // `git.show` answers past it: which files moved without saying how — enough
  // to know the commit by, never enough to read it. The reader opening one is
  // what asks for the patch itself.
  const headersOnly = new Set();
  /** Whether what is held for a commit is the commit's own diff. */
  const patchHeld = (hash) => patches.has(heldPatchKey(hash)) && !headersOnly.has(heldPatchKey(hash));
  // The uncommitted changeset's bodies: git.status names the files and what each
  // one holds, and each file's diff is fetched, cached and answered on its own.
  const fileDiffs = createFileDiffs({
    deviceId: cacheScope?.deviceId,
    entityId: cacheEntityId,
    scope,
    call: callRpc,
    requestScope: cacheScope || callRpc,
    onChange: () => {
      if (disposed) return;
      bodiesUnpainted = repaintHeld({ keyUnchanged: false });
      if (!bodiesUnpainted) render();
    },
  });
  const draftKey = gitDraftKey(scope); // persisted address, kept across reloads
  const stashKey = commitDraftStashKey(cacheScope, scope);
  const draftEpoch = App.accountEpoch;
  const draftActive = () => draftEpoch === App.accountEpoch && cacheScope?.active?.() !== false;
  const draftAddress = cacheAddress("ui-draft", draftKey);
  const draftRecord = draftAddress ? watchUiState(draftAddress, (saved) => {
    if (disposed || !draftActive() || typeof saved?.text !== "string") return;
    syncCommitDraft(commitDraftStash, stashKey, saved.text);
    const field = messageBox();
    if (field && field !== field.ownerDocument.activeElement) field.value = saved.text;
  }, { debounceMs: 180, active: draftActive }) : null;
  let composer = null; // the one box under the diff, mounted once
  // What the reviewer has approved and selected on this surface's files. One
  // set of marks for every changeset it draws, its own and the review plug's,
  // so a file ticked on one is ticked on the other.
  const marks = createReviewMarks();
  let inFlightActions = 0; // commit/discard/sync RPCs currently awaited
  let scopeErrorShown = null; // the terminal scope error currently rendered
  let fileMenuPath = null; // the file whose header ⋯ is open
  const noiseExpanded = new Set(); // changesets whose collapsed noise group is open
  const fileFolds = new Map();
  const uiAddress = cacheAddress("ui-presentation", "changes");
  let uiRecord = null;
  const uiSnapshot = () => ({
    fileMenuPath,
    noiseExpanded: [...noiseExpanded],
    fileFolds: Object.fromEntries([...fileFolds].map(([key, folds]) => [key, folds.snapshot()])),
    sortOrder,
  });
  const saveUi = () => { if (uiRecord) void uiRecord.write(uiSnapshot()); };
  // Re-review memory, per changeset: what the reviewer saw when they last sent
  // comments on it, so the next pass can mark what moved. renderedViews is the
  // OPEN changeset's files as the stack draws them, which is what a stamp is of.
  let reviewStamps = new Map();
  let renderedViews = [];
  let sortOrder = DIFF_SORT_LATEST;
  let uncommittedSource = null;
  let uncommittedSourceViews = [];
  let pendingConfirm = null; // the armed inline-confirm key (discard/force/abort)
  let armedAt = null; // Date.now() when pendingConfirm was armed (for TTL expiry)
  let drawer = null; // the rail's narrow-viewport drop-down, re-wired per skeleton
  let stopCommitMeasurement = () => {};
  let stopToolbarMeasurement = () => {};
  // What the rail was last drawn from — the same parts its trigger names.
  let checkoutSubscriptionRefused = false;
  let railParts = { status: null, log: null, selected: null, review: null };
  let paintChangesetInto = null;
  let contextFrame = 0;
  let contextCommit = null;

  const measureCommitHost = (host) => {
    stopCommitMeasurement();
    stopCommitMeasurement = mountMeasuredHeight(host, host?.closest(".cdetail"), "--git-commit-height");
  };

  const measureToolbar = (toolbar) => {
    stopToolbarMeasurement();
    stopToolbarMeasurement = mountMeasuredHeight(toolbar, toolbar?.closest(".cdetail"), "--git-toolbar-height");
  };

  container.innerHTML = '<div class="gitpane"><div class="empty">loading…</div></div>';

  const contextScroller = () => container.querySelector(".cdetail-host");
  const selectionInsideContext = () => {
    const selection = document.getSelection?.();
    const root = contextScroller();
    return Boolean(
      root && selection && !selection.isCollapsed &&
      (root.contains(selection.anchorNode) || root.contains(selection.focusNode)),
    );
  };
  let contextForce = false;
  const composerFocused = () => {
    const active = document.activeElement;
    return Boolean(active && active.closest(".composer"));
  };
  const paintSelectedContext = () => {
    if (selected === "review") {
      contextCommit = null;
      return;
    }
    if (selected === "uncommitted") {
      contextCommit = null;
      const scroller = contextScroller();
      if (scroller) viewingContext.setVisibleDiffs(scroller, "uncommitted");
      return;
    }
    if (typeof selected === "string" && selected) {
      if (contextCommit !== selected) viewingContext.set({ kind: "commit", sha: selected });
      contextCommit = selected;
      return;
    }
    contextCommit = null;
    viewingContext.clear();
  };
  const syncViewingContext = () => {
    contextFrame = 0;
    if (!viewingContext || disposed || !visible) return;
    const forced = contextForce;
    contextForce = false;
    if (!forced && composerFocused()) return;
    paintSelectedContext();
  };
  const scheduleViewingContext = (force = false) => {
    contextForce = contextForce || force;
    if (!visible || !viewingContext || contextFrame) return;
    const view = container.ownerDocument.defaultView || globalThis;
    const schedule = view.requestAnimationFrame || ((callback) => view.setTimeout(callback, 0));
    contextFrame = schedule(syncViewingContext);
  };
  const cancelViewingContextFrame = () => {
    if (!contextFrame) return;
    const view = container.ownerDocument.defaultView || globalThis;
    (view.cancelAnimationFrame || view.clearTimeout).call(view, contextFrame);
    contextFrame = 0;
  };
  const captureViewingSelection = () => {
    if (!viewingContext || selected === "review") return;
    if (selectionInsideContext()) viewingContext.captureDomSelection(contextScroller());
    else {
      const selection = document.getSelection?.();
      if (selection?.isCollapsed && contextScroller()?.contains(selection.anchorNode)) viewingContext.clearSelection();
    }
  };
  const onContextScroll = (event) => {
    if (selected === "uncommitted" && contextScroller()?.contains(event.target)) scheduleViewingContext(true);
  };
  container.addEventListener("scroll", onContextScroll, true);
  document.addEventListener("selectionchange", captureViewingSelection);

  const messageBox = () => container.querySelector(".csinput");
  const draftBusy = () => {
    const box = messageBox();
    return Boolean(box && (box.value.trim() || document.activeElement === box));
  };
  const setHint = (text) => {
    hint = text || "";
    if (!visible) return;
    container.querySelectorAll(".githint").forEach((el) => (el.textContent = hint));
  };
  const actionError = (e) => setHint("error: " + ((e && e.message) || "error").slice(0, 70));

  // ---- the ONE inline-confirm arm/disarm path (force push / discard / abort).
  // Every armed confirm is stamped so the poll can auto-expire it, and any
  // other action disarms it — no verb keeps its own bookkeeping.
  let confirmTimer = null; // the one-shot that expires an abandoned confirm
  const disarmTimer = () => {
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = null;
  };
  const clearConfirm = () => {
    pendingConfirm = null;
    armedAt = null;
    disarmTimer();
  };
  /** An armed confirm that is walked away from stops being one click from
   *  firing. A press outside disarms it at once; this is the case where
   *  nothing is pressed at all. */
  const expireConfirmLater = () => {
    disarmTimer();
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      if (disposed || !visible || !confirmExpired(armedAt, Date.now())) return;
      clearConfirm();
      render();
    }, INLINE_CONFIRM_TTL_MS);
  };
  /** Arm `key` (first touch) or fire it (second touch of the same key). Returns
   *  true only on fire; stamps armedAt when it arms so it can be expired. */
  const armConfirm = (key) => {
    const decision = resolveInlineConfirm(pendingConfirm, key);
    pendingConfirm = decision.pending;
    armedAt = decision.fire ? null : Date.now();
    if (decision.fire) disarmTimer();
    else expireConfirmLater();
    return decision.fire;
  };
  /** Disarm any pending confirm; returns whether one was actually cleared so the
   *  caller can decide to repaint. */
  const disarmConfirm = () => {
    if (pendingConfirm === null) return false;
    clearConfirm();
    return true;
  };

  // The persistent skeleton: a left rail drives a right pane whose toolbar and
  // measured composer float over the full-height scrolling detail host. The row is the shell's two-column
  // primitive, so its width and gutters match every other tab. Each region
  // updates
  // independently so a poll repaint never clobbers the review plug's DOM.
  const paintSubscriptionNotice = () => {
    const notice = container.querySelector(".gp-subscription-status");
    const message = checkoutSubscriptionRefused ? "Live updates are unavailable for this checkout." : "";
    if (notice && notice.textContent !== message) notice.textContent = message;
  };
  const paintSkeleton = () => {
    container.innerHTML = `<div class="gitpane">
      <div class="gp-subscription-status" role="status"></div>
      <div class="changes2 pane-split">
        <aside class="crail-host pane-list"></aside>
        <section class="cdetail">
          <div class="gp-toolbar"></div>
          <div class="cdetail-host"></div>
          <div class="gp-commit"></div>
        </section>
      </div></div>`;
    paintSubscriptionNotice();
    measureCommitHost(container.querySelector(".gp-commit"));
    measureToolbar(container.querySelector(".gp-toolbar"));
    // The rail is the drawer on a narrow viewport. Both kinds of row it holds —
    // a set of changes, a commit — put something in the detail column behind
    // it, so both close it; the "show more" row, which only lengthens the rail,
    // does not. The trigger over it reads from the same parts the rail is drawn
    // from, so the line above a shut drawer and the selected row inside it can
    // never say different things.
    paintChangesetInto = createChangesetPaint(container.querySelector(".cdetail-host"));
    const split = container.querySelector(".changes2");
    split.insertAdjacentHTML("beforeend", paneDrawerHtml("commits"));
    if (drawer) drawer.dispose();
    drawer = initPaneDrawer(split, {
      list: split.querySelector(".crail-host"),
      closeOnSelect: ".rrow, .crow",
      summary: () => changesSelectionSummary(railParts),
    });
    container.onclick = handleClick;
    container.onchange = handleChange;
    container.onkeydown = (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target.closest(".gitmore")) {
        event.preventDefault();
        showMore();
      }
    };
  };

  const defaultSelection = () => defaultChangesSelection({ status: lastStatus, review });

  const recordSelection = () => {
    if (selected === undefined) return requestedCommit ? commitInLog(lastLog, requestedCommit) : defaultSelection();
    if (selected === null && requestedCommit) return null;
    return selectionAfterPoll(selected, lastStatus, { review });
  };

  const foldsOfOpenChangeset = () => {
    const key = String(selected);
    if (!fileFolds.has(key)) fileFolds.set(key, createFileFolds(saveUi));
    return fileFolds.get(key);
  };

  // Comments are a conversation post, so they exist where there is an agent to
  // post to. One layer serves every changeset: switching selection keeps the
  // pending set (they name their own files), and the tray renders under
  // whichever changeset is open.
  const commentable = commentsSupported(scope);
  const commentLayer = commentable
    ? createCommentLayer({
        readNote: () => (messageBox() ? messageBox().value : ""),
        submit: async (messages) => {
          const reviewedChangeset = selected;
          const reviewedViews = renderedViews;
          const context = reviewCommentContext({
            paths: renderedViews.map((file) => file.path), selected: marks.selected,
            mode: selected === "uncommitted" ? "uncommitted" : null,
            commit: selected === "uncommitted" ? null : selected,
            snapshot: viewingContext?.snapshot?.(),
          });
          await submitComments(messages.map((message) => ({ ...message, viewing_context: context })));
          viewingContext?.clearSelectionIfMatches?.(context);
          // Stamp what was just reviewed, per changeset: the next pass marks
          // which of ITS files moved since the comments went out.
          reviewStamps = stampChangeset(reviewStamps, reviewedChangeset, reviewedViews);
        },
        revisionId,
        // The aggregate review plug has its own pending set at
        // changes:comments; this layer follows Uncommitted/commit selection.
        cacheAddressOf: () => cacheAddress("ui-draft", "changes:inline-comments"),
        onChange: () => {
          render();
          renderComposer();
        },
      })
    : null;

  /** The uncommitted changeset's files as the stack draws them: shape from the
   *  status, bodies from the per-file cache. */
  const uncommittedViews = () => {
    const files = lastStatus.files || [];
    if (files === uncommittedSource) return uncommittedSourceViews;
    uncommittedSource = files;
    uncommittedSourceViews = files.map(fileViewFromStatus);
    return uncommittedSourceViews;
  };

  /** The one renderer for every changeset: a header, the stacked file diffs in
   *  the folds the reader put them in (noise collapsed into its group at the
   *  bottom), and — where the surface can talk to an agent — the pending-comment
   *  tray. */
  const renderChangeset = (detailHost) => {
    const folds = foldsOfOpenChangeset();
    // Every stack carries the same re-review chip: a file that moved since the
    // reviewer last sent comments on THIS changeset says so.
    const stackFor = (views) => ({
      commentable,
      openable: Boolean(openFile),
      approvable: true,
      approved: marks.approved,
      selectable: true,
      selected: marks.selected,
      noiseExpanded: noiseExpanded.has(String(selected)),
      folds,
      changedSince: changedSinceChangeset(reviewStamps, selected, views),
      ...viewport.renderOptions(),
    });
    if (selected === "uncommitted") {
      renderedViews = hasUncommittedChanges(lastStatus) ? uncommittedViews() : [];
      // The file's own destructive verb lives behind the header ⋯ — the stage
      // checkboxes it replaced are gone with the staged set.
      const fileMenu = supportsRepoManagement(lastStatus) ? { openPath: fileMenuPath, pendingConfirm } : null;
      paintChangeset(detailHost, {
        bar: uncommittedHeaderHtml(lastStatus, { sortOrder }),
        views: renderedViews,
        stackOptions: {
          ...stackFor(renderedViews),
          sortOrder,
          fileMenu,
          bodyOf: fileDiffs.bodyOf,
          empty: "No uncommitted changes.",
        },
      });
      return;
    }
    const detail = patchHeld(selected) ? patchOf(selected) : null;
    if (!detail) {
      renderedViews = [];
      detailHost.innerHTML = '<div class="empty cdetail-loading">loading…</div>';
      return;
    }
    // A commit's patch comes whole in its payload, so its files carry their own
    // rows and need no body fetched for them. One still arriving in pages is
    // parsed by each file's own text, so a page landing re-reads only the
    // file it grew.
    renderedViews = parsedDiffs.views(detail.patch, {
      revision: detail.paged ? null : heldPatchKey(selected),
      defaultEditedAt: Number(detail.time) * 1000,
    });
    diffTarget.prepare(selected, renderedViews, folds, viewport, noiseExpanded);
    if (diffTarget.needsMore(selected, renderedViews, detail.pages)) void readCommitPage(selected);
    paintChangeset(detailHost, {
      bar: commitHeaderHtml(detail),
      views: renderedViews,
      stackOptions: stackFor(renderedViews),
      trailer: commitPagesTrailer(detail),
    });
  };

  /** What ends a commit's stack while its patch is still arriving in pages:
   *  how much is shown, marked for the viewport to read on at when the reader
   *  reaches the rows of the file the pages end inside — the last the patch
   *  names — not merely the stack's end: a file drawn capped keeps the stack
   *  the same height however many pages land in it. It says so from the pages
   *  alone; a bridge that cannot page answers the read with nothing. */
  const COMMIT_MORE_KEY = "commit";
  const commitPagesTrailer = (detail) => {
    if (!detail.pages || detail.pages.complete) return [];
    const last = renderedViews[renderedViews.length - 1];
    const file = last ? fileKey(last) : null;
    return [{ key: "more-pages", html: pagesNoticeHtml(detail.pages, COMMIT_MORE_KEY, { file }) }];
  };

  const paintChangeset = (detailHost, { bar, views, stackOptions = {}, trailer = [] }) => {
    paintChangesetInto({
      bar,
      entries: [...fileStackEntries(views, stackOptions), ...trailer],
      tray: commentLayer ? commentLayer.trayHtml() : "",
    });
    viewport.attach(detailHost.closest(".cdetail-host") || detailHost);
    if (commentLayer) commentLayer.attach(detailHost);
    diffTarget.paint(selected, detailHost);
  };

  /** Keep the open files' bodies current against the shape the pane holds, and
   *  repaint when any land. Fetching is the pane's job, never the render's. A
   *  body that lands while a repaint is held stays unpainted news until the
   *  next turn the pane is free to paint. */
  const refreshBodies = () => {
    if (disposed || !visible || !lastStatus || selected !== "uncommitted") return;
    if (!checkoutReadsAllowed()) return;
    const views = uncommittedViews();
    const folds = foldsOfOpenChangeset();
    const openPaths = new Set(
      views
        .filter((view) => {
          const fold = fileFoldOf(view, { folds, approved: marks.approved });
          return viewport.shouldLoad(fileKey(view), fold);
        })
        .map((view) => view.path),
    );
    fileDiffs
      .sync({
        status: lastStatus,
        openPaths,
      })
      .then(
        () => {},
        (error) => {
          // A body fetch failure is transient — the next turn asks again; a
          // scope that no longer resolves is the terminal error git.status
          // reports.
          if (!disposed && isPermanentGitScopeError(error && error.message)) renderScopeError(error.message);
        },
      );
  };

  /** Paint what is held, then ask for whatever the paint found missing. */
  const renderAndFetch = () => {
    render();
    refreshBodies();
  };

  /// Whose comments the box under the diff is writing: the review plug's while
  /// its changeset is on screen, this pane's own otherwise. One box, and it
  /// always speaks to the changeset the reviewer is looking at.
  /** This pane's own comment layer, answering the same two questions the review
   *  plug does, so the box below can ask one thing without knowing which. */
  const commentLayerAsPlug = {
    commentOffer: () => ({ commentable: Boolean(commentLayer), pending: commentLayer ? commentLayer.count() : 0 }),
    sendComments: () => (commentLayer ? commentLayer.send() : Promise.resolve()),
  };

  const activeComments = () => (reviewMounted ? review : commentLayerAsPlug);

  const activeCommentOffer = () =>
    activeComments()?.commentOffer?.() || { commentable: false, pending: 0 };

  /// What the box can do right now.
  ///
  /// Committing is offered on the two changesets that SHOW uncommitted work —
  /// the aggregate and Uncommitted itself. On a past commit it would commit the
  /// worktree, which is not what the reviewer is looking at.
  const composerOffer = () => {
    const offer = activeCommentOffer();
    const commitsHere = selected === "uncommitted" || selected === "review";
    return {
      commentable: offer.commentable,
      pendingComments: offer.pending,
      uncommitted: commitsHere && commitBoxVisible(lastStatus),
      commitExtras: agentCommitOptions,
    };
  };

  /// The verb the reviewer picked, with what they wrote in the box.
  const runComposerVerb = (optionId, text) =>
    optionId === "comment" ? activeComments()?.sendComments?.() || Promise.resolve() : runCommitOption(optionId, text);

  /** The one box under the diff: below the scroller, so reading to the bottom of
   *  a long stack never takes it off screen. Mounted once and kept — it holds a
   *  draft, and rebuilding it would take the caret with it. */
  const renderComposer = () => {
    if (!visible) return;
    const commitHost = container.querySelector(".gp-commit");
    if (!commitHost) return;
    if (!composer)
      composer = mountChangesComposer(commitHost, {
        offers: composerOffer,
        run: runComposerVerb,
        readDraft: () => resolveCommitDraft(null, commitDraftStash, stashKey),
        // Every keystroke lands in the stash so tab switches and view-shell
        // rebuilds (which remount the pane from scratch) restore the draft.
        writeDraft: (value) => {
          if (!draftActive()) return;
          syncCommitDraft(commitDraftStash, stashKey, value);
          if (value) draftRecord?.schedule({ text: value });
          else void draftRecord?.write({ text: "" });
          // `runWith` writes the stash before it clears the live textarea; wait
          // one microtask so the plug's busy check sees the final field value.
          queueMicrotask(() => {
            if (!disposed && reviewMounted) review?.resumeRefresh?.();
          });
        },
      });
    else composer.refresh();
    if (reviewMounted) review?.resumeRefresh?.();
    setHint(hint); // the box the refresh may have rebuilt has no hint in it yet
    // A repaint during an in-flight action must not resurrect an enabled button
    // (double-fire) — leave it disabled until the RPC settles.
    if (inFlightActions > 0) {
      const primaryButton = commitHost.querySelector(".btn:not(.caret)");
      if (primaryButton) primaryButton.disabled = true;
    }
  };

  const canRender = () => Boolean(lastLog && (lastStatus || cachedHistoryOpened));

  // eslint-disable-next-line complexity -- ratchet: this callback is at 14, cap 10 — reduce it, then drop this line
  const render = () => {
    if (disposed || !canRender()) return;
    if (!visible) {
      needsPaint = true;
      return;
    }
    needsPaint = false;
    if (!container.querySelector(".changes2")) paintSkeleton();
    const repoControls = supportsRepoManagement(lastStatus);
    // Always drawn, even against a bridge too old to manage the repo: the merge
    // verb the surface hosts here is the surface's own, not the bridge's. One
    // bar carries everything that must survive a scroll — the branch's standing,
    // the verbs, and whatever the selection raises.
    container.querySelector(".gp-toolbar").innerHTML = gitToolbarHtml({
      chips: syncChipState(lastStatus),
      stat: lastStatus?.stat || null,
      selected: marks.selected.size,
      banner: repoControls ? repoStateBanner(lastStatus.repo_state) : null,
      pendingConfirm,
      repo: repoControls,
    });
    paintRail({
      review: review ? { base: review.getBase(), subtitle: review.getRailSubtitle?.() } : null,
      status: lastStatus,
      log: lastLog,
      selected,
    });
    const detailHost = container.querySelector(".cdetail-host");
    if (selected === "review") {
      // The plug owns the detail DOM — mount once, then leave it alone.
      if (!reviewMounted) {
        detailHost.innerHTML = "";
        // The plug's own git verb — merging — goes in the git toolbar above the
        // stack. The toolbar is rewritten on every paint, so the plug is asked
        // for a host each time rather than handed the element.
        review.mount(detailHost, {
          gitActions: () => container.querySelector(".gtmerge"),
          readNote: () => (messageBox() ? messageBox().value : ""),
          // The box's own button says how many comments the send carries.
          onComments: () => renderComposer(),
          reviewMarks: marks,
          // The bar above the stack names what is selected, and the bar is this
          // pane's — a mark made inside the plug has to reach it.
          onMarks: () => render(),
        });
        reviewMounted = true;
      }
      // The toolbar this render just rewrote took the plug's button with it.
      if (review.refreshActions) review.refreshActions();
    } else {
      if (reviewMounted) {
        review.unmount();
        reviewMounted = false;
        detailHost.innerHTML = "";
      }
      timedPaint("changes", () =>
        paintKeepingPlace(
          detailHost,
          () => {
            if (selected === null || selected === undefined) {
              const message = missingCommit
                ? "This commit isn't in this workspace's history."
                : requestedCommit ? "Finding commit in this workspace's history…" : "Pick a commit to see what changed.";
              detailHost.innerHTML = changesetPlaceholderHtml(message);
              return;
            }
            renderChangeset(detailHost);
          },
          DIFF_PLACE_KEEPING,
        ),
      );
    }
    renderComposer();
    setHint(hint);
    mountToolbarControls();
    // Every toolbar verb stays disabled through an in-flight action (a repaint
    // mid-action must not resurrect a live button to double-fire); the action
    // wrapper re-enables them once the RPC settles.
    if (toolbarControlsDisabled(inFlightActions)) disableToolbarControls();
    syncViewingContext();
  };

  /// The rail, reconciled row by row rather than rewritten.
  ///
  /// Every row it holds has a name — "uncommitted", a commit's sha, the labels
  /// and affordances between them — so a poll that added one commit inserts one
  /// row, and the rest of the rail and its scroll position are exactly where
  /// they were. Nothing in the rail is wired to a row: the surface's one click
  /// handler reads which row was pressed off the DOM.
  const paintRail = (parts) => {
    railParts = parts;
    const host = container.querySelector(".crail-host");
    const rail = host.querySelector(".crail") || host.appendChild(el('<div class="crail"></div>'));
    patchList(rail, changesRailEntries(parts), { keyOf: (entry) => entry.key, render: (entry) => entry.html });
    // The drawer's trigger is the rail's selected row, said as a line: below the
    // stacking width that row is behind the trigger, and the trigger is the only
    // thing left saying where the reader is standing.
    drawer.refresh();
  };

  /** Mount the Pull/Push/Stash split buttons into their toolbar hosts. Each host
   *  is absent unless the repo-management toolbar rendered (older bridge → no
   *  hosts, nothing to mount). The git bar is a dense toolbar, so its verbs wear
   *  the mini button — the same one Fetch wears. */
  const mountToolbarControls = () => {
    const pullHost = container.querySelector(".gtpull");
    if (pullHost) mountSplitButton(pullHost, { options: pullSplitOptions(), run: runSyncOption, variant: TOOLBAR_BUTTON_VARIANT });
    const pushHost = container.querySelector(".gtpush");
    // Arming force push re-renders with the armed label so the menu item reads
    // "Confirm force push?" — the pending two-click confirm is visible (S2a).
    if (pushHost)
      mountSplitButton(pushHost, {
        options: pushSplitOptions(pendingConfirm === "force_push"),
        run: runSyncOption,
        variant: TOOLBAR_BUTTON_VARIANT,
      });
    const stashHost = container.querySelector(".gtstash");
    if (stashHost)
      mountSplitButton(stashHost, {
        options: stashSplitOptions(lastStatus && lastStatus.stash_count),
        run: runSyncOption,
        variant: TOOLBAR_BUTTON_VARIANT,
      });
  };

  const toolbarButtons = () => [...container.querySelectorAll(".gtsync .btn, .gtstash .btn")];
  const disableToolbarControls = () => toolbarButtons().forEach((b) => (b.disabled = true));

  /** The ONE settle re-enable, shared by every action wrapper: revive every
   *  toolbar verb AND the commit primary from a single selector list, so no
   *  action can settle leaving another action's button stuck disabled (S1). */
  const reenableAllControls = () =>
    visible && settleReenableSelectors().forEach((selector) =>
      container.querySelectorAll(selector).forEach((button) => (button.disabled = false)),
    );

  /** The ONE settle path: decrement the in-flight counter and, once the last
   *  action settles, re-enable everything. Every action wrapper funnels through
   *  this so their bookkeeping can never diverge. */
  const settleInFlight = () => {
    inFlightActions -= 1;
    if (!disposed && actionSettleReenables(inFlightActions)) reenableAllControls();
  };

  const cacheRecord = (kind, sub) => {
    const address = cacheAddress(kind, sub);
    return address ? readCached(address) : Promise.resolve(undefined);
  };

  const recordStill = async (address, before) =>
    recordWriteOf(await readCached(address)) === recordWriteOf(before);

  const storeStatus = async (status, before, guarded, staleKinds, active = alwaysActive) => {
    if (!status) return true;
    const address = cacheAddress("status");
    if (!address) return false;
    await writeDirectoryGit(address, status, { before, guarded, staleKinds, active: () => active() && !disposed });
    return true;
  };

  const storeLog = async (log, before, guarded, active = alwaysActive) => {
    if (!log) return true;
    const address = cacheAddress("log");
    if (!address) return false;
    // Merged rather than replaced: another tab may hold more history than this
    // latest page, and a first-page pull must not throw the older pages away.
    await mergeCachedRecordsTogether([address], ([current]) => [
      !active() || disposed || (guarded && recordWriteOf(current) !== recordWriteOf(before)) ? null : freshLogPage(current?.value, log),
    ]);
    return true;
  };

  /** Cacheless mounts exist only in low-level fixtures. Production answers are
   *  written first and reach this state through `rereadRecords`. */
  const paintWithoutCache = (status, log) => {
    if (status) lastStatus = status;
    if (log) lastLog = freshLogPage(lastLog, log);
    lastHighlightKey = lastLog?.highlight_key ?? null;
    selected = recordSelection();
    renderedKey = gitPollKey(lastStatus, lastLog);
    renderAndFetch();
  };

  /** Put wire answers into records. The record subscription owns production
   *  state and paint; no pulled object is assigned to the renderer here. */
  const storeFrom = async (status, log, { statusBefore, logBefore, guarded = false, staleKinds = [], active = alwaysActive } = {}) => {
    const [statusStored, logStored] = await Promise.all([
      storeStatus(status, statusBefore, guarded, staleKinds, active),
      storeLog(log, logBefore, guarded, active),
    ]);
    if (!active()) return;
    clearConfirm();
    if (!statusStored || !logStored) {
      paintWithoutCache(status, log);
      return;
    }
    await rereadRecords();
  };

  const readCheckoutRecord = (kind, status = lastStatus) =>
    callRpc(`git.${kind}`, { ...scope, ...(kind === "status" ? ifStatusKey(status) : {}) });

  const showReadError = (error) => {
    if (disposed) return;
    const message = error?.message || "error";
    if (isPermanentGitScopeError(message)) renderScopeError(message);
    else actionError(error);
  };

  /** Read the missing records on mount, or both after an invalidation/action.
   *  Every answer goes through the cache before it can paint. */
  const forceRefresh = async (kinds = ["status", "log"], checkOnly = false, active = alwaysActive) => {
    if (!refreshAllowed(active)) return;
    // Capture the records before the pull without holding the pull behind an
    // IndexedDB turn. Besides keeping a cold mount quick, this matters for a
    // route on another device: its own caller must be reached as soon as the
    // pane stands up. The snapshots still settle before anything is stored,
    // so a record written while the request is in flight wins the late-pull
    // guard below.
    const before = Promise.all([cacheRecord("status"), cacheRecord("log")]);
    let answer, log, statusBefore, logBefore;
    try {
      [[statusBefore, logBefore], [answer, log]] = await Promise.all([
        before,
        Promise.all(["status", "log"].map((kind) => kinds.includes(kind) ? readCheckoutRecord(kind) : null)),
      ]);
    } catch (e) {
      showReadError(e);
      return;
    }
    const status = statusAfterRead(answer, lastStatus);
    if (!refreshAllowed(active)) return;
    scopeErrorShown = null;
    const staleKinds = checkOnly ? statusInvalidations(answer, statusBefore) : [];
    await storeFrom(status, log, { statusBefore, logBefore, guarded: true, staleKinds, active });
    return true;
  };

  /** Drop the scope's draft everywhere it lives: the stash and the live box. */
  const clearCommitDraft = () => {
    if (!draftActive()) return;
    commitDraftStash.delete(stashKey);
    void draftRecord?.write({ text: "" });
    const box = messageBox();
    if (box) box.value = "";
  };

  /** Run a commit variant with the in-flight guard: while any action RPC is
   *  awaited, poll repaints are suppressed and remounted buttons stay disabled.
   *  Once settled, a button remounted disabled mid-action is re-enabled. */
  const runCommitOption = async (optionId, message) => {
    inFlightActions += 1;
    try {
      return await performCommitOption(optionId, String(message || "").trim());
    } finally {
      settleInFlight();
    }
  };

  // eslint-disable-next-line complexity -- ratchet: this callback is at 18, cap 10 — reduce it, then drop this line
  const performCommitOption = async (optionId, message) => {
    setHint("");
    if (optionId === "commit") {
      if (!message) {
        setHint("Enter a commit message first.");
        throw new Error("commit message must not be empty");
      }
      // The files the reviewer ticked, or the whole worktree when they ticked
      // none — staged first, then committed together.
      const paths = commitPaths(commitAllPaths(lastStatus), marks.selected);
      if (!paths.length) {
        setHint("Nothing to commit.");
        throw new Error("nothing to commit");
      }
      let result;
      try {
        await callRpc("git.stage", { ...scope, paths });
        result = await callRpc("git.commit", { ...scope, message });
      } catch (e) {
        actionError(e);
        throw e;
      }
      if (disposed) return;
      if (commitVariantClearsDraft(optionId)) clearCommitDraft();
      await storeFrom(result.status); // write the returned status; its announcement repaints
      try {
        const log = await callRpc("git.log", { ...scope }); // …then write the new commit into history
        if (!disposed) await storeFrom(null, log);
      } catch {
        /* the poll catches the log up */
      }
      return;
    }
    if (optionId === "agent_commit") {
      const context = viewingContext?.snapshot?.();
      try {
        await callRpc("run.message", {
          run_id: scope.run_id,
          message: AGENT_COMMIT_MESSAGE,
          ...(context ? { viewing_context: context } : {}),
          ...MUTATION_THREAD_PAGE,
        });
        viewingContext?.clearSelectionIfMatches?.(context);
      } catch (e) {
        actionError(e);
        throw e;
      }
      if (disposed) return;
      if (commitVariantClearsDraft(optionId)) clearCommitDraft();
      setHint("Asked the agent to commit.");
      render(); // remount the split button so it re-enables
      return;
    }
    if (optionId === "auto_commit") {
      try {
        await callRpc("run.git_action", { run_id: scope.run_id, action: "commit", ...MUTATION_THREAD_PAGE });
      } catch (e) {
        actionError(e);
        throw e;
      }
      if (disposed) return;
      if (commitVariantClearsDraft(optionId)) clearCommitDraft();
      await forceRefresh();
      return;
    }
    throw new Error(`unknown commit option ${optionId}`);
  };

  /** Switch the rail selection. A commit selection paints its cached detail
   *  immediately (or a loading placeholder while git.show is in flight). */
  const selectRail = (sel) => {
    if (selected === sel) return;
    selected = sel;
    diffTarget.select(sel);
    requestedCommit = null;
    missingCommit = false;
    onCommitSelection?.(sel === "review" || sel === "uncommitted" ? null : sel);
    viewingContext?.clearSelection();
    clearConfirm();
    fileMenuPath = null; // a menu belongs to the changeset it was opened on
    saveUi();
    renderAndFetch();
    if (sel !== "review" && sel !== "uncommitted" && !patchHeld(sel)) fetchShow(sel);
  };

  /** The patch behind a commit the reader opened that nothing holds one for —
   *  a commit older than the unpushed window the sync layer fills, or one the
   *  record holds only the file headers of. Read once and kept: a commit is
   *  immutable, so there is no revalidation and never a second ask.
   *
   *  It names no `max_bytes`. The cap is what a caller caching a commit asks
   *  under; this read is a reader with the commit open, so it takes the patch
   *  as the wire will carry it, and keeps what one record cannot hold in
   *  pages. */
  const showReads = new Set(); // the commits whose patch is being read
  const fetchShow = async (hash) => {
    if (showReads.has(hash) || !checkoutReadsAllowed()) return;
    showReads.add(hash);
    try {
      await readShow(hash, showKey(hash));
    } finally {
      showReads.delete(hash);
    }
  };
  const readShow = async (hash, key) => {
    const address = cacheAddress(PATCH_RECORD_KIND, key);
    const before = await cacheRecord(PATCH_RECORD_KIND, key);
    let show;
    try {
      show = await callRpc("git.show", { ...scope, ...commitPatchParams(key) });
    } catch (e) {
      if (disposed) return;
      actionError(e);
      if (selected === hash) {
        selected = defaultSelection();
        render();
      }
      return;
    }
    if (!address) {
      // Cacheless mounts exist only in low-level fixtures: nothing to write.
      patches.set(key, show);
      headersOnly.delete(key);
      if (!disposed && selected === hash) render();
      return;
    }
    const first = keptWhole(show) ? null : await firstCommitPage(key);
    if (await recordStill(address, before)) await storeShow(address, show, first);
    await rereadRecords();
  };

  /** Whether one `git.show` answer is kept as it is, in one record. */
  const keptWhole = (show) => !show.truncated && withinBytes(show.patch, COMMIT_PATCH_MAX_BYTES);

  /** The bridge's own first page of a commit's patch, where it can cut one:
   *  named by the digest of the patch it was cut from, which a commit hash is
   *  not — the same commit renders another patch once attributes or diff
   *  settings change — so only pages of that one patch are ever joined. */
  const firstCommitPage = async (hash) => {
    if (!fileDiffs.canPage() || !readableShowSource(hash)) return null;
    const answer = await callRpc("git.show", { ...scope, ...commitPatchParams(hash), range: { offset: 0, bytes: BODY_PAGE_BYTES } }).catch(() => null);
    const page = answer?.range ? pageFromAnswer(answer, "patch") : null;
    return page?.of && pageFollows(page, 0, page.of) ? page : null;
  };

  /** Keep one commit's `git.show` answer: whole where it fits one record, and
   *  otherwise as a head — the answer without its patch — beside the patch in
   *  pages (#95): the bridge's own from its `first`, where it can cut them,
   *  and otherwise the answer split here, named `WHOLE_ANSWER` so no page a
   *  bridge cuts later is joined to them. A cut answer keeps the whole lines
   *  before its cut and weighs what the bridge said the whole patch does. */
  const storeShow = async (address, show, first) => {
    if (keptWhole(show)) {
      await writeCached(address, show);
      return;
    }
    const total = show.truncated ? show.patch_bytes : undefined;
    const pages = first ? [first] : textPagesOf(show.patch, { of: WHOLE_ANSWER, cut: show.truncated, total });
    await writeBodyPages(address, pages);
    const head = { ...show, paged: true, of: first?.of ?? WHOLE_ANSWER };
    delete head.patch;
    await writeCached(address, head);
  };

  /** The page after the last one held of a commit's paged patch, read off a
   *  bridge that can cut one and kept beside the others. The write moves this
   *  checkout's records, and the repaint follows from there. `range` is never
   *  sent beside `max_bytes`, which the bridge refuses. A page of another
   *  patch than the one held says the commit renders differently now: it is
   *  read again from the top. Answers whether the held pages moved on. */
  const usableCommitPage = (page) => !disposed && Boolean(page?.of);
  const readNextCommitPage = async (hash) => {
    const key = heldPatchKey(hash);
    const held = patches.get(key);
    const address = cacheAddress(PATCH_RECORD_KIND, key);
    if (!commitReadsOn(address, held)) return false;
    if (!readableShowSource(key)) {
      await fetchShow(hash);
      return false;
    }
    const { of } = held;
    const from = held.pages.end;
    const answer = await callRpc("git.show", { ...scope, ...commitPatchParams(key), range: { offset: from, bytes: BODY_PAGE_BYTES } });
    const page = answer?.range ? pageFromAnswer(answer, "patch") : null;
    if (!usableCommitPage(page)) return false;
    if (page.of !== of) {
      await fetchShow(hash);
      return false;
    }
    if (!pageFollows(page, from, of) || !(await stillPagedHead(address, of))) return false;
    await writeBodyPage(address, page);
    // The read stays in flight until the pane holds the page: an ask between
    // the write and the pane taking it up would read this same page again,
    // and a page written twice moves nothing, so no paint would ask on. The
    // paint taking it up asks for the next, a frame on, once this is done.
    await rereadRecords();
    return page.end > from;
  };

  /** Whether a held commit has a page after its last that a bridge here can
   *  cut now. */
  const commitReadsOn = (address, held) =>
    Boolean(address && held?.paged && held.pages && !held.pages.complete && fileDiffs.canPage());

  /** Whether the record is still the paged head of `of`: a page that lands
   *  after the pass let the commit go is not kept without its head. */
  const stillPagedHead = async (address, of) => {
    const head = (await readCached(address))?.value;
    return Boolean(head?.paged) && head.of === of;
  };
  /** One page read of a commit at a time. An ask that lands while one is out
   *  — the paint of the page it brought, or of the patch read again from the
   *  top, still with the reader at the end — is answered by reading on once
   *  it is done: that paint is the only one it causes, so nothing else would
   *  ask. */
  const commitPageReads = new Map(); // hash → { reading, again }
  const readCommitPage = (hash) => {
    const out = commitPageReads.get(hash);
    if (out) {
      out.again = true;
      return out.reading;
    }
    const read = { again: false };
    const of = patchOf(hash)?.of;
    read.reading = readNextCommitPage(hash)
      .catch(() => false)
      .then((moved) => {
        commitPageReads.delete(hash);
        const onward = moved || patchOf(hash)?.of !== of;
        if (onward && read.again && !disposed) void readCommitPage(hash);
        return moved;
      });
    commitPageReads.set(hash, read);
    return read.reading;
  };

  /** The viewport says the reader reached the end of a paged body: a file of
   *  the uncommitted changeset, or the commit on screen. Answers whether a
   *  page landed. */
  const readMoreOf = async (key) => {
    if (selected === "uncommitted") return fileDiffs.more(pathOf(key));
    if (key === COMMIT_MORE_KEY && patchHeld(selected)) return readCommitPage(selected);
    return false;
  };

  /** An older page of history, asked for by the reader. It goes into the
   *  commit record behind what is already there, so the next mount opens on
   *  the history they paged in rather than on the latest twenty again. */
  const showMore = async () => {
    const skip = ((lastLog && lastLog.commits) || []).length;
    const address = cacheAddress("log");
    const before = await cacheRecord("log");
    let page;
    try {
      page = await callRpc("git.log", { ...scope, skip });
    } catch (e) {
      actionError(e);
      return;
    }
    if (disposed) return;
    if (!address) {
      lastLog = olderLogPage(lastLog, page);
      renderedKey = gitPollKey(lastStatus, lastLog);
      render();
      return;
    }
    if (await recordStill(address, before)) await mergeCached(address, (current) => olderLogPage(current, page));
    await rereadRecords();
  };

  const openHeldCommit = () => {
    const hash = commitInLog(lastLog, requestedCommit);
    if (!hash) return false;
    requestedCommit = null;
    missingCommit = false;
    if (selected !== hash) selectRail(hash);
    else {
      onCommitSelection?.(hash);
      if (!patchHeld(hash)) void fetchShow(hash);
    }
    return true;
  };

  const loadNextPage = async () => {
    const length = lastLog.commits?.length || 0;
    await showMore();
    return (lastLog?.commits?.length || 0) > length;
  };

  /** Follow a direct link through cached history, asking for at most twenty
   *  older pages. A page only reaches the pane through its cache record. */
  const requestEnded = () => !requestedCommit || disposed;
  const openRequestedCommit = async () => {
    if (!requestedCommit) return;
    for (let page = 0; page < 20; page += 1) {
      if (requestEnded() || openHeldCommit()) return;
      if (!lastLog?.more || !await loadNextPage()) break;
    }
    if (requestEnded() || openHeldCommit()) return;
    missingCommit = true;
    selected = null;
    render();
  };

  // ---- repo-management actions (v2 toolbar / banner / discard) ----

  /** Run a repo-management mutation under the shared in-flight guard: poll
   *  repaints freeze and every toolbar verb stays disabled while awaited, then
   *  the controls re-enable once the RPC settles. Mirrors runCommitOption. */
  const runGuarded = async (work) => {
    // Attempting ANY guarded action disarms a pending confirm at entry — success
    // or failure (S2b). A firing confirm already cleared itself in armConfirm, so
    // this only bites a *stale* arm from a different verb (e.g. an abandoned
    // force-push arm when the user clicks Fetch), preventing a later single click
    // from firing it without a fresh confirm.
    const disarmed = disarmConfirm();
    inFlightActions += 1;
    disableToolbarControls();
    if (disarmed) render(); // repaint so the armed force-push label reverts
    try {
      return await work();
    } finally {
      settleInFlight();
    }
  };

  /** Apply a status-returning mutation's result: HEAD/paging reset + repaint,
   *  then pull the fresh log in (a sync/checkout can rewrite history). */
  const applyStatusResult = async (status, successHint) => {
    if (disposed) return;
    if (successHint !== undefined) setHint(successHint);
    else setHint("");
    await storeFrom(status);
    try {
      const log = await callRpc("git.log", { ...scope });
      if (!disposed) await storeFrom(null, log);
    } catch {
      /* the next push catches the log up */
    }
  };

  /** Fetch / Pull / Push / Stash / Pop. force_push is gated behind one inline
   *  confirm; the rest fire immediately. Errors set the hint and re-throw so a
   *  split button restores itself. */
  const runSyncOption = async (optionId) => {
    setHint("");
    if (syncActionNeedsConfirm(optionId)) {
      if (!armConfirm(optionId)) {
        setHint("Force push (with lease) — click Force push again to confirm.");
        render(); // re-render with the armed label so the confirm is visible (S2a)
        throw new Error("confirm required");
      }
    }
    const { method, params } = syncActionRpc(optionId);
    return runGuarded(async () => {
      let status;
      try {
        status = await callRpc(method, { ...scope, ...params });
      } catch (e) {
        if (!disposed) actionError(e);
        throw e; // let the split button restore itself
      }
      await applyStatusResult(status);
    });
  };

  const runFetch = () =>
    runGuarded(async () => {
      let status;
      try {
        status = await callRpc("git.fetch", { ...scope });
      } catch (e) {
        if (!disposed) actionError(e);
        return;
      }
      await applyStatusResult(status);
    });

  const runDiscard = (path) =>
    runGuarded(async () => {
      let status;
      try {
        status = await callRpc("git.discard", { ...scope, paths: [path] });
      } catch (e) {
        if (!disposed) actionError(e);
        return;
      }
      // The menu belonged to a file that may not exist any more — and an open
      // menu freezes the poll, so it closes with the action that fired from it.
      fileMenuPath = null;
      saveUi();
      await applyStatusResult(status);
    });

  const runAbort = () =>
    runGuarded(async () => {
      let status;
      try {
        status = await callRpc("git.merge_abort", { ...scope });
      } catch (e) {
        if (!disposed) actionError(e);
        return;
      }
      await applyStatusResult(status);
    });

  /** The inline-confirm gate for a destructive click: a first click arms and
   *  repaints the armed label; a second on the same control fires `action`. */
  const confirmThen = (key, action) => {
    if (inFlightActions > 0) return;
    if (armConfirm(key)) action();
    else render();
  };

  const claimSecret = (event) => toggleSecretSpoiler(event.target);

  const claimFetch = (event) => {
    if (!event.target.closest(".gtfetch")) return false;
    runFetch();
    return true;
  };

  const claimSyncButtonWiredElsewhere = (event) => Boolean(event.target.closest(".gtsync") || event.target.closest(".gtstash"));

  const claimAbort = (event) => {
    if (!event.target.closest(".gitabort")) return false;
    confirmThen("abort", runAbort);
    return true;
  };

  const claimDiscard = (event) => {
    const button = event.target.closest(".gitdiscard");
    if (!button) return false;
    const path = pathOf(button.dataset.key);
    confirmThen(`discard:${path}`, () => runDiscard(path));
    return true;
  };

  const claimFileMenu = (event) => {
    const button = event.target.closest(".fmenu");
    if (!button) return false;
    const path = pathOf(button.dataset.key);
    fileMenuPath = fileMenuPath === path ? null : path;
    clearConfirm();
    if (uiRecord) saveUi();
    else render();
    return true;
  };

  const claimNoiseGroup = (event) => {
    if (!event.target.closest(".noisehead")) return false;
    const key = String(selected);
    if (noiseExpanded.has(key)) noiseExpanded.delete(key);
    else noiseExpanded.add(key);
    if (uiRecord) saveUi();
    else render();
    return true;
  };

  const claimRailRow = (event) => {
    const pinned = event.target.closest(".rrow[data-sel]");
    const commit = event.target.closest(".crow[data-hash]");
    if (!pinned && !commit) return false;
    selectRail(pinned ? pinned.dataset.sel : commit.dataset.hash);
    return true;
  };

  /// A mark made on one of this pane's OWN stacks. The review plug draws its
  /// own and handles its own; the marks themselves are shared, so a file ticked
  /// on either is ticked on both.
  const claimFileMark = (event) => {
    if (reviewMounted) return false;
    const approve = event.target.closest(".fapprove");
    const select = event.target.closest(".fselect-box");
    if (!approve && !select) return false;
    const key = (approve || select).dataset.key;
    if (approve) marks.toggleApproved(pathOf(key));
    else marks.toggleSelected(pathOf(key));
    renderAndFetch();
    renderComposer();
    return true;
  };

  /// The verbs the selection raises, aimed at every file in hand at once.
  const claimSelectionVerb = (event) => {
    const button = event.target.closest(".selapprove, .selclear");
    if (!button) return false;
    if (button.classList.contains("selapprove")) marks.approveSelected();
    else marks.clearSelection();
    // A mark the plug shares has to reach the stack the plug is drawing.
    if (reviewMounted && review.refresh) review.refresh();
    renderAndFetch();
    renderComposer();
    return true;
  };

  const claims = [
    claimSecret,
    claimFileMark,
    claimSelectionVerb,
    claimFetch,
    claimSyncButtonWiredElsewhere,
    claimAbort,
    claimDiscard,
    claimFileMenu,
    claimNoiseGroup,
    claimRailRow,
    ...stackClaims({
      comments: () => (reviewMounted ? null : commentLayer),
      openFile: () => openFile,
      folds: () => (reviewMounted ? null : foldsOfOpenChangeset()),
      approved: () => marks.approved,
      repaint: renderAndFetch,
    }),
  ];

  const handleClick = (event) => {
    const file = event.target.closest?.(".file[data-key]");
    const foldPress = Boolean(
      file &&
      !event.target.closest("button, input, label") &&
      (event.target.closest(".fhead") || file.classList.contains("capped")),
    );
    for (const claim of claims)
      if (claim(event)) {
        if (foldPress) viewport.request(file.dataset.key);
        return;
      }
    if (disarmConfirm()) render();
    if (event.target.closest(".gitmore")) showMore();
  };

  function handleChange(event) {
    const select = event.target.closest?.(".diffsort-select");
    if (!select || reviewMounted) return;
    sortOrder = select.value;
    if (uiRecord) saveUi();
    else renderAndFetch();
  }

  /** Let the review plug go, where it is the one holding the detail host. */
  const unmountReview = () => {
    if (!reviewMounted) return;
    review.unmount();
    reviewMounted = false;
  };

  /** A permanent scope rejection replaces the pane body (there is nothing to
   *  retry: the task/project this scope named no longer resolves). */
  const renderScopeError = (message) => {
    if (!visible) {
      scopeErrorShown = message;
      needsPaint = true;
      return;
    }
    if (scopeErrorShown === message) return;
    scopeErrorShown = message;
    unmountReview(); // its host is about to be wiped with the skeleton
    stopCommitMeasurement();
    stopToolbarMeasurement();
    container.innerHTML = `<div class="gitpane"><div class="empty giterror">${esc(message)}</div></div>`;
  };

  /** An interaction a repaint would clobber: an armed confirm, an open file or
   *  split menu somebody is reaching into, or a review in progress (pending
   *  comments, an open popover, typed general text). Each closes itself on a
   *  press outside, so none can hold a paint longer than the reach. */
  const interactionLive = () =>
    Boolean(pendingConfirm) ||
    fileMenuPath !== null ||
    Boolean(container.querySelector(".splitmenu:not([hidden])")) ||
    Boolean(commentLayer && commentLayer.repaintBusy());

  /** Whether the pane must keep its hands off the DOM right now — asked by every
   *  paint the pane does on its own initiative, not just the poll's. */
  const repaintHeld = ({ keyUnchanged }) =>
    pollRenderFrozen({
      paneRendered: Boolean(container.querySelector(".gitpane .changes2")),
      keyUnchanged,
      draftActive: draftBusy(),
      actionInFlight: inFlightActions > 0,
      interactionActive: interactionLive(),
    });

  // A press anywhere outside the pane dismisses a live interaction (an armed
  // confirm or an open file menu), mirroring splitButton's own outside-close.
  // Without it an abandoned confirm/menu keeps interactionActive true and
  // freezes repainting until the user clicks back inside (S5). Removed on
  // dispose.
  const onOutsidePointerDown = (event) => {
    if (
      !outsidePressDismisses({
        inside: container.contains(event.target),
        hasPendingConfirm: pendingConfirm !== null,
        fileMenuOpen: fileMenuPath !== null,
      })
    )
      return;
    clearConfirm();
    fileMenuPath = null; // an abandoned file menu must not freeze the repaints
    if (uiRecord) saveUi();
    else render();
  };
  document.addEventListener("pointerdown", onOutsidePointerDown);

  // ---- the cache, which is everything this pane draws ------------------------

  /** Every record this pane paints, in one transaction: the status, the
   *  commits, what is unpushed, and the patch behind each commit anybody has
   *  read here. */
  const readRecords = async () => {
    if (!cacheAddress("status")) return null;
    const hashes = await cachedSubKeys(cacheScope.deviceId, cacheEntityId, PATCH_RECORD_KIND);
    const addresses = [
      cacheAddress("status"),
      cacheAddress("log"),
      cacheAddress("unpushed"),
      ...hashes.map((hash) => cacheAddress(PATCH_RECORD_KIND, hash)),
    ];
    // The device can be retired under the read above, and a retired scope
    // answers no address at all. There is nothing to read for a machine this
    // tab has let go of.
    if (addresses.some((address) => !address)) return null;
    const held = await readCachedMany(addresses);
    const [status, log, unpushed] = held;
    const patchValues = await Promise.all(hashes.map((hash, index) => withPatchPages(hash, held[index + 3])));
    return {
      status: status?.value,
      log: log?.value,
      unpushed: unpushed?.value,
      patches: hashes.map((hash, index) => [hash, patchValues[index]]).filter(([, value]) => value),
    };
  };

  /** A commit's patch record as the pane draws it: a head kept beside its
   *  patch in pages (#95) answers with the pages held joined back into
   *  `patch`, and how far they reach in `pages`. */
  const withPatchPages = async (hash, record) => {
    const value = record?.value;
    if (!value?.paged) return value;
    const { found, text } = await joinCommitPages(hash, record);
    const { end, total, complete } = found;
    return { ...value, patch: text, pages: { end, total, complete } };
  };

  // hash → { write, found, text }: a paged commit's pages as last read, under
  // the head that `write` names (recordWriteOf — never its time, which a head
  // written on the same millisecond shares). A head is written after its
  // pages every time they are replaced, so while it stands its pages only
  // grow, and a reread reads on from here rather than every page of every
  // paged commit again.
  const commitPageJoins = new Map();
  const joinCommitPages = async (hash, record) => {
    const before = commitPageJoins.get(hash);
    const known = before?.write === recordWriteOf(record) ? before : null;
    const address = cacheAddress(PATCH_RECORD_KIND, hash);
    const found = await readBodyPages(address, record.value.of, known?.found);
    const onward = known && found.pages.length >= known.found.pages.length;
    const text = onward ? known.text + joinedText(found.pages.slice(known.found.pages.length)) : joinedText(found.pages);
    commitPageJoins.set(hash, { write: recordWriteOf(record), found, text });
    return { found, text };
  };

  /** What the records say, on screen. The freeze is the same one every other
   *  repaint asks about: a record moving under a reviewer mid-comment waits
   *  for them to finish, exactly as a poll's answer used to. */
  /** Take up the records that are not the two the pane cannot draw without:
   *  the patches anybody has read here, and what the review is measured
   *  against. */
  /** One commit's patch record, taken up. A record cut to the headers never
   *  displaces a patch this mount read: one is the commit, the other is its
   *  table of contents.
   *
   *  A commit is immutable, so a record for one already held as completely
   *  says nothing new. One that IS news has to say so here: the freeze key is
   *  over the status and the commit list, and a patch landing moves neither —
   *  the pane would else hold the frame it has, which for the commit the
   *  reader just opened is the loading one. */
  const takeUpPatch = (hash, value) => {
    const headers = headersOnlyRecord(value);
    if (headers && patchHeld(hash)) return;
    if (patchIsNews(hash, value, headers)) bodiesUnpainted = true;
    patches.set(hash, value);
    if (headers) headersOnly.add(hash);
    else headersOnly.delete(hash);
  };

  /** Whether a record holds a commit's file headers and not its diff: cut,
   *  and not kept in pages. A paged head is cut too, and is the diff. */
  const headersOnlyRecord = (value) => Boolean(value.truncated && !value.paged);

  /** Whether taking `value` up changes what the commit draws: a commit not
   *  held before, a diff where only its headers were, or another page. */
  const patchIsNews = (hash, value, headers) =>
    !patches.has(hash) || (headersOnly.has(hash) && !headers) || patches.get(hash).pages?.end !== value.pages?.end;

  /** Let go of every commit whose record is gone — a pass drops a commit's
   *  patch once it is published. Held on, it would still count as read, and
   *  its pages be read on into a head that is no more. The commit on screen
   *  is read again. */
  const forgetGonePatches = (present) => {
    for (const hash of [...patches.keys()]) {
      if (present.has(hash)) continue;
      const wasSelected = hash === heldPatchKey(selected);
      patches.delete(hash);
      headersOnly.delete(hash);
      commitPageJoins.delete(hash);
      if (wasSelected) void fetchShow(selected);
    }
  };

  const takeUpBesides = (held) => {
    forgetGonePatches(new Set(held.patches.map(([hash]) => hash)));
    for (const [hash, value] of held.patches) takeUpPatch(hash, value);
    lastUnpushed = held.unpushed || lastUnpushed;
    if (lastUnpushed?.base) review?.seedBase?.(lastUnpushed.base);
  };

  /** Repaint from the status and commits in hand, unless something on screen
   *  is holding the DOM still — the same freeze every other repaint asks
   *  about, and a record moving under a reviewer mid-comment waits for them. */
  const repaintFromRecords = () => {
    if (!visible) {
      needsPaint = true;
      return;
    }
    const key = gitPollKey(lastStatus, lastLog);
    if (repaintHeld({ keyUnchanged: key === renderedKey && !bodiesUnpainted })) return;
    renderedKey = key;
    bodiesUnpainted = false;
    render();
  };

  // Open a project deep link while status is pending only when this captured
  // source has the exact commit in its log and a drawable patch for it.
  const canOpenCachedHistory = () => {
    if (!scope.project_id || !scope.source_path || requestedCommit?.length !== 40) return false;
    const hash = commitInLog(lastLog, requestedCommit);
    return Boolean(hash && patchHeld(hash));
  };

  const paintRecords = (held) => {
    takeUpBesides(held);
    if (held.status) lastStatus = held.status;
    if (held.log) lastLog = held.log;
    if (!held.log) return false;
    cachedHistoryOpened ||= !held.status && canOpenCachedHistory();
    if (!held.status && !cachedHistoryOpened) return false;
    lastHighlightKey = held.log.highlight_key ?? null;
    selected = recordSelection();
    if (!visible) {
      needsPaint = true;
      return true;
    }
    // A direct link stays pending after a miss. Any log or patch announcement
    // can now answer it, including while this checkout's refresh is still on
    // the wire; the diff is requested from this cached selection immediately.
    openHeldCommit();
    // Asked whatever the freeze says: a body fetch that failed leaves the
    // shape where it was, so a retry gated on the shape moving would never
    // come. A quiet repo asks for nothing.
    refreshBodies();
    repaintFromRecords();
    return true;
  };

  const takeUpRecords = async () => {
    const held = await readRecords();
    if (disposed || !held) return false;
    const painted = paintRecords(held);
    refreshStaleRecords(held);
    return painted;
  };

  // A status or review read can invalidate history after this pane's watcher
  // already started a read. Repair that stale record after the older read
  // settles. A failed read waits for another invalidation rather than spinning.
  let staleRefresh = null;
  const refreshStaleRecords = (held) => {
    if (!visible || staleRefresh) return;
    const kinds = ["status", "log"].filter((kind) => held[kind]?.stale);
    if (!kinds.length) return;
    staleRefresh = forceRefresh(kinds).then((landed) => {
      staleRefresh = null;
      if (landed && !disposed) void rereadRecords();
    });
  };

  // One read at a time, and one more where the records moved while it ran: one
  // push writes a status, a commit list and an unpushed record in a burst.
  let reading = null;
  let readAgain = false;
  const rereadRecords = () => {
    if (reading) {
      readAgain = true;
      return reading;
    }
    reading = (async () => {
      do {
        readAgain = false;
        await takeUpRecords();
      } while (readAgain && !disposed);
    })().finally(() => {
      reading = null;
    });
    return reading;
  };

  /** Everything under this checkout: a push writes several of its records at
   *  once, and the read above takes all of them. */
  const watchRecords = () => {
    const prefix = cacheEntityId ? cacheScope?.address({ entityId: cacheEntityId }) || null : null;
    return prefix ? subscribeCache(prefix, () => void rereadRecords()) : null;
  };

  /**
   * Whether this pane is the only reader of its checkout.
   *
   * A run or a worktree is an entity the board lists, so the sync layer walks
   * it: every record drawn here is kept true without this pane asking anybody
   * anything. Two checkouts are not on that list — a workspace SOURCE, whose
   * records are filed under the source and only this side names one, and a
   * project's own directory, which is no entity at all. For those, and for a
   * pane mounted with no cache to hear from, this IS the reader: it paints
   * held records, then validates status on mount and board notifications.
   * The review plug checks its own key, which can move independently.
   */
  const readsForItself = () => !cacheScope || !syncWalksCheckout(scope, cacheScope.deviceId);
  const refreshSyncRecord = async (kind, store, active, gitPush = false) => {
    const before = await cacheRecord(kind);
    if (!active()) return;
    const held = before?.value;
    const basis = gitPush && kind === "status" && !completeGitStatus(held) ? null : held;
    const payload = await readCheckoutRecord(kind, basis);
    if (!disposed && active()) await store(payload, before);
  };
  const readUnpushedMetadata = async (active, { gitPush } = {}) => {
    const before = await cacheRecord("unpushed");
    if (!active()) return;
    const payload = await callRpc("git.unpushed", { ...scope, patch: false });
    if (active() && !disposed && payload && !payload.unchanged) {
      // The push already supplied the log or scheduled its own log read.
      await keepUnpushed(cacheScope, scope, payload, before, () => active() && !disposed, !gitPush);
    }
  };
  const syncReaders = {
    status: (active, { gitPush, logCovered } = {}) => refreshSyncRecord("status", (payload, before) => {
      const staleKinds = gitPush ? statusInvalidations(payload, before) : [];
      return storeStatus(statusAfterRead(payload, before?.value || lastStatus), before, true,
        logCovered ? staleKinds : staleKinds.filter((kind) => kind === "refs"), active);
    }, active, gitPush),
    log: (active) => refreshSyncRecord("log", (payload, before) => storeLog(payload, before, true, active), active),
    unpushed: readUnpushedMetadata,
  };
  const unregisterSyncReads = Object.entries(syncReaders).map(([kind, read]) => registerSyncRead(
    () => cacheAddress(kind), (active, options) => Promise.resolve().then(() => read(active, options)).catch((error) => {
      if (options?.gitPush && kind === "status" && active()) showReadError(error);
    }),
    () => !disposed && visible && syncPaneShown(container),
  ));

  /** The first paint. Whatever the records say goes on screen at once, so the
   *  reader gets the surface on the first frame. A checkout the cache holds
   *  nothing for is then read off the machine and written down. Uncovered
   *  directories check their status key even if no board push reached them. */
  const standUp = async () => {
    const held = await readRecords();
    if (disposed) return;
    if (held) paintRecords(held);
    const missing = ["status", "log"].filter((kind) => !held?.[kind] || held[kind].stale);
    if (readsForItself() && held?.status) {
      await forceRefresh(["status"], true);
      if (!held.log) await forceRefresh(["log"]);
    } else if (missing.length) await forceRefresh(missing);
    if (visible) await openRequestedCommit();
  };

  /**
   * What the bridge would name this checkout on an item.
   *
   * A run and an external worktree are entities it pushes under. A workspace
   * source is not: its git subjects are runs, projects and external
   * worktrees, a durable workspace id is never one of them, and a write into
   * a workspace source notes no entity at all. Watching that id would be
   * watching for a word that never comes, so this checkout watches the board
   * instead — which the workspace's own agent moves on every turn, and which
   * is what a project's own directory has always watched for the same reason.
   */
  const watchedEntity = scope.entity_id || (scope.workspace_id ? null : scope.run_id || scope.worktree_id || null);

  const deferCheckoutRefresh = (checkOnly) => {
    checkoutRefreshPending = checkoutRefreshPending === "full" || !checkOnly ? "full" : "check";
  };
  const refreshMountedReview = (active) => {
    if (active() && reviewMounted) review?.refreshDiff?.();
  };
  const refreshCheckout = (checkOnly = false, active = alwaysActive) => {
    if (!visible || !checkoutReadsAllowed()) {
      deferCheckoutRefresh(checkOnly);
      return;
    }
    checkoutRefreshPending = false;
    void forceRefresh(checkOnly ? ["status"] : ["status", "log"], checkOnly, active);
    // The plug over a workspace source reads the same uncovered checkout.
    if (scope.workspace_id) refreshMountedReview(active);
  };

  if (uiAddress) uiRecord = watchUiState(uiAddress, (saved) => {
    if (disposed || !saved) return;
    fileMenuPath = visible ? saved.fileMenuPath || null : null;
    noiseExpanded.clear();
    for (const key of saved.noiseExpanded || []) noiseExpanded.add(key);
    fileFolds.clear();
    for (const [key, value] of Object.entries(saved.fileFolds || {})) {
      const folds = createFileFolds(saveUi);
      folds.restore(value);
      fileFolds.set(key, folds);
    }
    sortOrder = saved.sortOrder || DIFF_SORT_LATEST;
    renderAndFetch();
  });
  void Promise.all([draftRecord?.ready, uiRecord?.ready]).then(standUp);
  const unwatchRecords = watchRecords();
  const applyCheckoutChanges = async (items, current, coverage) => {
    const deviceId = cacheScope?.deviceId;
    if (lazyViewReadsEnabled(deviceId)) {
      const active = () => current() && checkoutReadsAllowed() && cacheScope?.active?.() !== false;
      if (await applyMountedGitChanges(items, { deviceId, entityId: cacheEntityId, scope, active, coverage })) return;
    } else if (scope.project_id && scope.source_path) {
      await applyProjectSourceChanges(items, deviceId);
    }
    if (current()) refreshCheckout(true, current);
  };
  let checkoutWatcher = null;
  let checkoutBinding = 0;
  let checkoutBindingCurrent = alwaysActive;
  const bindCheckoutWatcher = () => {
    const binding = ++checkoutBinding;
    const current = () => !disposed && binding === checkoutBinding;
    checkoutBindingCurrent = current;
    checkoutWatcher?.dispose();
    checkoutWatcher = null;
    if (disposed || !readsForItself() || !checkoutReadsAllowed()) {
      checkoutSubscriptionRefused = false;
      paintSubscriptionNotice();
      return;
    }
    const deviceId = cacheScope?.deviceId;
    const source = projectSourceWatchScope(scope);
    const legacyBoardFallback = needsLegacySourceWatch(source, bridgeCapabilities(deviceId));
    const kinds = ["git", chooseFilePushKind(deviceId)];
    if (!source || legacyBoardFallback) kinds.unshift("state");
    checkoutWatcher = watchChanges({
      refresh: refreshCheckout,
      captureCoverage: true,
      onChanges: (items, coverage) => current() && applyCheckoutChanges(items, current, coverage),
      onSubscriptionRefused: (code) => {
        if (!current()) return;
        checkoutSubscriptionRefused = code !== null;
        paintSubscriptionNotice();
      },
      deviceId,
      scope: source,
      // Older bridges announce an original source's checkout through the board.
      legacyBoardFallback,
      entity: watchedEntity,
      kinds,
      mode: "realtime",
    });
  };
  bindCheckoutWatcher();
  const stopCheckoutGreeting = onBridgeGreeted((deviceId) => {
    if (deviceId === cacheScope?.deviceId) bindCheckoutWatcher();
  });
  const refreshVisibleMetadata = async (binding) => {
    const active = () => binding() && checkoutShown() && !disposed;
    await Promise.all(Object.values(syncReaders).map((read) => read(active)));
    refreshMountedReview(active);
  };
  const resumeCheckout = () => {
    if (lazyViewReadsEnabled(cacheScope?.deviceId)) {
      bindCheckoutWatcher();
      checkoutRefreshPending = false;
      void refreshVisibleMetadata(checkoutBindingCurrent).catch(showReadError);
    } else if (checkoutRefreshPending) refreshCheckout(checkoutRefreshPending === "check");
  };
  const checkoutVisibilityChanged = () => {
    if (!lazyViewReadsEnabled(cacheScope?.deviceId)) return;
    if (!checkoutShown()) bindCheckoutWatcher();
    else {
      void rereadRecords();
      resumeCheckout();
    }
  };
  document.addEventListener("visibilitychange", checkoutVisibilityChanged);
  const editedTimeWatcher = watchEditedTimes(container);

  const hidePane = () => {
    if (lazyViewReadsEnabled(cacheScope?.deviceId)) bindCheckoutWatcher();
    needsPaint = true;
    closeSplitMenusWithin(container);
    drawer?.setVisible(false);
    clearConfirm();
    fileMenuPath = null;
    saveUi();
    cancelViewingContextFrame();
    stopCommitMeasurement();
    stopToolbarMeasurement();
    container.removeEventListener("scroll", onContextScroll, true);
    document.removeEventListener("selectionchange", captureViewingSelection);
    document.removeEventListener("pointerdown", onOutsidePointerDown);
    if (container.contains(document.activeElement)) document.activeElement.blur();
    const selection = document.getSelection?.();
    if (selection && (container.contains(selection.anchorNode) || container.contains(selection.focusNode))) selection.removeAllRanges();
  };

  const showPane = () => {
    void rereadRecords();
    drawer?.setVisible(true);
    container.addEventListener("scroll", onContextScroll, true);
    document.addEventListener("selectionchange", captureViewingSelection);
    document.addEventListener("pointerdown", onOutsidePointerDown);
    if (scopeErrorShown) {
      const message = scopeErrorShown;
      scopeErrorShown = null;
      renderScopeError(message);
    } else if (needsPaint) {
      renderAndFetch();
    }
    measureCommitHost(container.querySelector(".gp-commit"));
    measureToolbar(container.querySelector(".gp-toolbar"));
    setHint(hint);
    if (actionSettleReenables(inFlightActions)) reenableAllControls();
    scheduleViewingContext(true);
    if (requestedCommit) void openRequestedCommit();
    resumeCheckout();
  };

  return {
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      commentLayer?.setVisible(next);
      review?.setVisible?.(next);
      viewport.setVisible(next);
      editedTimeWatcher.setVisible(next);
      if (next) showPane();
      else hidePane();
    },
    dispose() {
      disposed = true;
      unregisterSyncReads.forEach((unregister) => unregister());
      draftRecord?.dispose({ flushPending: draftActive() });
      uiRecord?.dispose();
      stopCommitMeasurement();
      stopToolbarMeasurement();
      unwatchRecords?.();
      checkoutBinding += 1;
      stopCheckoutGreeting();
      document.removeEventListener("visibilitychange", checkoutVisibilityChanged);
      checkoutWatcher?.dispose();
      disarmTimer();
      editedTimeWatcher.dispose();
      document.removeEventListener("pointerdown", onOutsidePointerDown);
      unmountReview(); // the view may remount it later
      if (drawer) {
        drawer.dispose();
        drawer = null;
      }
      fileDiffs.dispose();
      parsedDiffs.clear();
      viewport.dispose();
      container.removeEventListener("scroll", onContextScroll, true);
      document.removeEventListener("selectionchange", captureViewingSelection);
      cancelViewingContextFrame();
      if (viewingContext && selected !== "review") viewingContext.clear();
      if (commentLayer) commentLayer.dispose();
      container.onclick = null;
      container.onchange = null;
    },
  };
}
