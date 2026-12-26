import { App, go } from "../../app.js";
import { wantAlert } from "../alertWanted.js";
import { openConversation } from "../conversationHost.js";
import { readCached } from "../localCache.js";
import { navigationSelectionTarget } from "../navigationRoutes.js";
import { projectRoute } from "../projectModel.js";
import { resolveReviewCommitReference } from "../reviewCommitReference.js";
import { resolveReviewFileReference } from "../reviewFileReference.js";
import { reviewCommitsAddress } from "../taskReviewReads.js";
import { reviewAnchorSelection, routeReviewSelection } from "../taskReviewSelection.js";
import { refused } from "./refusals.js";
import { reviewChanges, reviewDirectoryName, reviewMetadata, voiceDeviceCurrent } from "./dataReads.js";
import { namedPlaces } from "./placeFilters.js";

const KINDS = Object.freeze({ project: "projects", workspace: "workspaces", task: "tasks", agent: "agents", review: "tasks" });
const noTarget = (error) => ({ error });

function routeAction(row, route, commit) {
  return Promise.resolve(go(route, { authorize: commit, beforeCommit: () => voiceDeviceCurrent(row.target.deviceId) }))
    .then((result) => result === true ? { status: "opened" } : result || { error: "navigation_cancelled" });
}

/** The place a request was raised in. The alerts panel there opens on its alert. */
async function openRequest(row, commit) {
  const result = await routeAction(row, row.page, commit);
  if (row.alert && result?.status === "opened") wantAlert(row.target.deviceId, row.alert.id);
  return result;
}

async function openTarget(row, commit) {
  const { target } = row;
  if (row.kind === "agent") return commit(async () => {
    if (!voiceDeviceCurrent(target.deviceId)) return noTarget("stale");
    return await openConversation(target) ? { status: "opened" } : noTarget("navigation_cancelled");
  });
  if (row.kind === "request") return openRequest(row, commit);
  if (row.kind === "task") return routeAction(row, target.route, commit);
  if (row.kind === "project") return routeAction(row, projectRoute({ id: target.projectId, deviceId: target.deviceId }), commit);
  const navigation = await navigationSelectionTarget(target, { route: App.route, currentHash: location.hash });
  return navigation.current ? commit(() => ({ status: "opened" })) : routeAction(row, navigation.route, commit);
}

function selectDirectory(snapshot, label) {
  const matches = (snapshot?.directories ?? []).filter((directory) => reviewDirectoryName(directory) === label);
  return matches.length === 1 ? matches[0] : null;
}

function indexComparison(review, snapshot, range) {
  if (range === "all") return { comparison: {}, selection: { mode: "all" } };
  if (range === "since") {
    const previous = review.snapshots.filter(({ number }) => number < snapshot.number).at(-1);
    return previous ? { comparison: { mode: "since", from_snapshot_id: previous.id }, selection: { mode: "since" } } : null;
  }
  if (!/^commit\/[a-f0-9]{4,40}$/iu.test(range)) return null;
  return { comparison: { mode: "commit", commit: range.slice(7) }, selection: { mode: "commit", commit: range.slice(7) } };
}

async function resolveReviewPlace(review, scope, args, place) {
  const { snapshot, directory } = scope;
  const resolved = resolveReviewFileReference(review, { ...place.selection, revision: snapshot.number,
    fileRef: `${directory.id}:${args.path}` });
  if (resolved.missing || resolved.pending || !resolved.selection.path) return null;
  const commitMode = place.selection.mode === "commit";
  const commits = commitMode ? (await readCached(reviewCommitsAddress(scope)))?.value : null;
  const chosen = resolveReviewCommitReference(resolved.selection, commits);
  if (chosen.missing || chosen.pending) return null;
  const anchor = reviewAnchorSelection(review, { snapshot_id: snapshot.id, directory_id: directory.id,
    path: chosen.selection.path, ...(chosen.selection.commit ? { commit: chosen.selection.commit } : {}) },
  { commits, support: { commit: commitMode } });
  return routeReviewSelection({ ...anchor, ...chosen.selection });
}

const hasFile = (list, name) => (list?.files ?? list?.changes)?.some(({ path }) => path === name);

async function reviewFile(row, review, snapshot, args, lifetime, commit) {
  const directory = selectDirectory(snapshot, args.directory);
  const place = indexComparison(review, snapshot, args.range ?? "");
  if (!directory || !place || !args.path) return null;
  const selection = await resolveReviewPlace(review, { ...row.target, snapshot, directory }, args, place);
  if (!selection) return null;
  if (place.comparison.mode === "commit") place.comparison.commit = selection.commit;
  const list = await reviewChanges(row.target, snapshot, directory, place.comparison, lifetime, commit);
  return hasFile(list, selection.path) ? selection : null;
}

async function openReview(row, args, lifetime, commit) {
  const result = await reviewMetadata(row.target, lifetime, commit);
  if (!result) return refused("review_not_read");
  const review = result.value;
  const snapshot = review?.snapshots?.find(({ number }) => args.revision === number);
  if (!snapshot) return noTarget("specify_saved_review_revision");
  const selection = args.path || args.directory || args.range ? await reviewFile(row, review, snapshot, args, lifetime, commit)
    : routeReviewSelection({ revision: snapshot.number, mode: "all" });
  if (!selection) return noTarget("review_destination_unavailable");
  return routeAction(row, { ...row.target.route, review: selection }, commit);
}

function navigationPlan(row, args, directory, lifetime) {
  return {
    title: args.kind === "review" ? "Open saved review" : "Open Build page",
    confirmLabel: args.kind === "review" ? "Open review" : row.kind === "agent" ? "Open chat" : `Open ${row.kind}`,
    target: row.qualified,
    revalidate: () => directory.currentRow(row),
    detail: args.kind === "review" ? [args.revision && `Revision ${args.revision}`, args.directory, args.range, args.path].filter(Boolean).join("\n") : "",
    async execute(commit) {
      if (!await directory.currentRow(row)) return noTarget("stale");
      return args.kind === "review" ? openReview(row, args, lifetime, commit) : openTarget(row, commit);
    },
  };
}

export const NAVIGATION_TOOL_PLANS = {
  async navigate(args, directory, lifetime) {
    if (args.kind && !Object.hasOwn(KINDS, args.kind)) return refused("unknown_page_kind");
    const kinds = args.kind ? [KINDS[args.kind]] : Object.values(KINDS);
    const { within, refusal } = namedPlaces(args, directory);
    if (refusal) return refusal;
    const found = directory.resolve(args.name, [...new Set(kinds)], { within, orOpen: Boolean(args.kind) });
    const row = found.row ?? await directory.choose(found);
    return row ? navigationPlan(row, args, directory, lifetime) : directory.refuse(found);
  },
  async open_request(args, directory, lifetime) {
    const found = await directory.request(args.request, { orOpen: true });
    return found.row ? navigationPlan(found.row, args, directory, lifetime) : directory.refuse(found);
  },
};
