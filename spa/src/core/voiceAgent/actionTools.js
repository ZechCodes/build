import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { captureTaskAction, dispatchTaskAction } from "../taskActionDispatch.js";
import { confirmReviewVerdict, reviewVerdictLabel } from "../taskReviewVerdictConfirm.js";
import { readTaskReviewDraft, submitVoiceReviewBatch } from "../taskReviewBatch.js";
import { isFinished } from "../trackerModel.js";
import { postSubmission } from "../threadSend.js";
import { sameOpenAsk } from "./readTools.js";
import { reviewMetadata, taskDetail, voiceRpc } from "./dataReads.js";
import { refused } from "./refusals.js";
import { watchVoiceSettings } from "./settings.js";

const blocked = (error) => ({ error });
const verdicts = new Set(["approve", "request_changes", "reject"]);
const ACTIVE_REVIEWS = new Set(["open", "changes_requested", "approved"]);

const completeChat = (target) => !target.done && target.threadId && target.conversationId && target.entityId;

function chatTarget(row) {
  const { target } = row;
  if (!completeChat(target)) return null;
  const context = knownDeviceContext(target.deviceId);
  const greeting = captureDeviceGreeting(context);
  if (!canPostInstruction(context, greeting)) return null;
  const controller = context.chatRepository.controller({ ...target, threadGenerationRevision: target.threadGeneration });
  if (controller.identity.threadId !== target.threadId || controller.identity.conversationId !== target.conversationId) return null;
  return { controller, greeting, choice: controller.choice() };
}

/** The bridge must keep each message by its operation, so a lost reply can be
 * looked up instead of the message being sent again. */
const canPostInstruction = (context, greeting) => context?.accountActive()
  && greeting?.capabilities?.threads?.postOperations && context.chatRepository;

const OUTCOMES = Object.freeze({
  failed: blocked("message_not_sent"), uncertain: { status: "unknown" }, unknown: { status: "unknown" }, delivered: { status: "delivered" },
});

/** Where a receipt says its message stands: in the app's own words
 * (`localStatus`), the post's reply (`operation_status`) or a later lookup. */
const standing = (receipt) => receipt.localStatus || receipt.operation_status || receipt.status;

function postState(receipt) {
  if (!receipt || receipt.operation_error) return OUTCOMES.unknown;
  const accepted = { status: receipt.delivery_status === "sent" ? "delivered" : "queued" };
  return OUTCOMES[standing(receipt)] || accepted;
}

/** A send that threw was refused only if the chat recorded a refusal. Anything
 * else, such as an error after the bridge replied, leaves the outcome open. */
function thrownState(controller, { operationId }) {
  const kept = controller.recoveries().find((recovery) => recovery.operationId === operationId);
  return kept?.status === "rejected" ? OUTCOMES.failed : OUTCOMES.unknown;
}

function instructionPlan(row, args, directory) {
  const target = chatTarget(row);
  if (!target) return blocked("agent_cannot_receive_voice_instruction");
  const { controller, choice } = target;
  const revalidate = async () => await directory.currentRow(row) && chatStillCurrent(row, target);
  return {
    title: "Message an agent", target: row.qualified, change: [row.key, args.text],
    detail: [`Model ${choice.requestedModel || "agent default"}`, args.text].join("\n\n"),
    warning: "This message can start work by the coding agent.",
    revalidate,
    async execute(commit) {
      if (!await revalidate()) return blocked("agent_destination_changed");
      const submission = await commit(() => controller.captureSubmission({ body: args.text }, {
        shareContext: false, standalone: true, preserveDraft: true,
      }));
      if (!submission?.operationId) return submission;
      let outcome = blocked("stale");
      try {
        await postSubmission(controller, submission, (receipt) => { outcome = postState(receipt); }, {
          claim: async () => {
            const decision = await commit(() => chatStillCurrent(row, target) ? submission : null);
            return decision?.operationId === submission.operationId ? decision : null;
          },
        });
      } catch {
        outcome = thrownState(controller, submission);
      }
      return sentTo(outcome, row, directory);
    },
  };
}

/** Where a message went, so the model can say it even when nothing was shown. */
function sentTo(outcome, row, directory) {
  if (!outcome?.status) return outcome;
  const { name: agent, project, device } = directory.describe(row);
  return { ...outcome, sent_to: { agent, project, device } };
}

const chatStillCurrent = (row, { controller, choice, greeting }) => greeting.current()
  && controller.identity.threadId === row.target.threadId && controller.choice().revision === choice.revision;

async function replyToRequest(row, args, lifetime, commit) {
  const target = row.target;
  const latest = await taskDetail(target, lifetime, commit, { live: true });
  if (!latest) return refused("request_not_read");
  if (isFinished(latest.value.task) || !sameOpenAsk(latest.value, row)) return refused("request_changed");
  const callRpc = voiceRpc(target, lifetime, commit, (support) => support?.reviews?.comments);
  const authority = captureTaskAction({ ...target, task: latest.value.task, callRpc });
  try {
    const answer = await dispatchTaskAction(authority, "tasks.comment", {
      task_id: target.taskId, reply_to: row.requestId, body: args.text,
    });
    return answer?.comment_id || answer?.comment?.id ? { status: "answered" } : { status: "unknown" };
  } catch {
    // A comment's result can be lost after the bridge commits. Recheck the
    // timeline once. Never replay a reply from the model.
    return findAcceptedReply(row, args, lifetime, commit);
  }
}

async function findAcceptedReply(row, args, lifetime, commit) {
  const observed = await taskDetail(row.target, lifetime, commit, { live: true });
  const matched = observed?.value.timeline.some((entry) => entry.author?.kind === "user"
    && entry.reply_to === row.requestId && entry.body === args.text);
  return { status: matched ? "answered" : "unknown" };
}

function requestPlan(row, args, lifetime, directory) {
  if (row.author !== "agent") return blocked("open_request_in_build");
  return {
    title: "Answer an approval request", target: row.qualified, detail: `${row.text}\n\nReply\n${args.text}`,
    change: [row.key, args.text],
    warning: row.pendingSet.length > 1 ? `This reply also clears ${row.pendingSet.length - 1} earlier pending requests on this task.` : "",
    revalidate: () => directory.currentRow(row),
    execute: (commit) => replyToRequest(row, args, lifetime, commit),
  };
}

function publishedSnapshot(review) {
  const id = review?.pull_request?.latest_published_snapshot_id;
  return id && review.snapshots?.find((snapshot) => snapshot.id === id);
}

/** The authenticated device user is a deciding reviewer. The bridge applies
 * that same rule again when it records an opinion. */
const openForVerdict = (review, task) => !isFinished(task)
  && review?.mode === "pull_request" && ACTIVE_REVIEWS.has(review.pull_request.status);

/** The published revision a verdict would be on, or why there can be none. */
function reviewForVerdict(metadata, detail, revision) {
  if (!metadata || !detail) return refused("review_not_read");
  const snapshot = publishedSnapshot(metadata.value);
  if (!snapshot || !openForVerdict(metadata.value, detail.value.task)) return refused("review_not_open");
  return snapshot.number === revision ? { snapshot } : refused("not_the_latest_revision", snapshot.number);
}

/** What only a change can cause, once the user has seen the review. */
const CHANGED_REVIEW = new Set(["review_not_open", "not_the_latest_revision"]);

async function prepareVerdict(row, args, lifetime, commit) {
  const target = row.target;
  const detail = await taskDetail(target, lifetime, commit, { live: true });
  const metadata = await reviewMetadata(target, lifetime, commit, { live: true });
  const { snapshot, ...refusal } = reviewForVerdict(metadata, detail, args.revision);
  if (!snapshot) return refusal;
  const binding = { ...target, snapshot, taskNumber: detail.value.task.number };
  const draft = await readTaskReviewDraft(binding);
  if (draft.submission) return blocked("review_submission_pending");
  return { binding, draft };
}

async function queueVerdict(binding, draft, verdict, summary, lifetime, account) {
  const context = knownDeviceContext(binding.deviceId);
  const greeting = captureDeviceGreeting(context);
  if (!greeting?.capabilities?.reviews?.comments) return blocked("review_submission_unavailable");
  let policyCurrent = true;
  const stop = watchVoiceSettings(account, (settings) => {
    policyCurrent &&= Boolean(settings?.enabled && !settings.policyPending && settings.revision === lifetime.policyRevision);
  });
  try {
    return await submitVoiceReviewBatch(binding, draft, { summary, verdict, writeOperations: context.writeOperations,
      callRpc: context.rpc, isCurrent: () => policyCurrent && lifetime.current() && greeting.current() });
  } finally {
    stop();
  }
}

async function prepareVerdictDialog(row, args, lifetime, read) {
  const prepared = await prepareVerdict(row, args, lifetime, read);
  if (prepared.error) return prepared;
  const { binding, draft } = prepared;
  return async (signal) => ({ binding, draft, confirmed: await confirmReviewVerdict({
    verdict: args.verdict, revision: binding.snapshot.number, count: draft.drafts.length,
    summary: args.summary ?? draft.summary, handoff: true, target: row.qualified,
    pending: draft.drafts.map(({ body }) => body), signal,
  }) });
}

async function confirmVerdict(row, args, lifetime, read, account, confirm) {
  const decision = await confirm(lifetime, () => prepareVerdictDialog(row, args, lifetime, read));
  if (!decision) return blocked("stale");
  if (decision.error) return decision;
  const { binding, draft, confirmed } = decision;
  if (!confirmed?.confirmed) return blocked("declined");
  const summary = confirmed.reason ?? args.summary ?? draft.summary;
  return async (commit) => {
    const fresh = await prepareVerdict(row, args, lifetime, commit);
    if (fresh.error) return CHANGED_REVIEW.has(fresh.error) ? refused("review_changed") : fresh;
    if (fresh.binding.snapshot.id !== binding.snapshot.id) return refused("review_changed");
    return commit(() => queueVerdict(binding, draft, args.verdict, summary, lifetime, account));
  };
}

export const ACTION_TOOL_PLANS = {
  send_instruction(args, directory) {
    const found = directory.addressee(args.agent);
    return found.row ? instructionPlan(found.row, args, directory) : directory.refuse(found);
  },
  async answer_request(args, directory, lifetime) {
    const found = await directory.heardRequest(args.request);
    return found.row ? requestPlan(found.row, args, lifetime, directory) : directory.refuse(found);
  },
  submit_verdict(args, directory, lifetime, account) {
    if (!verdicts.has(args.verdict)) return blocked("invalid_verdict");
    const found = directory.resolve(args.task, ["tasks"]);
    const { row } = found;
    return row ? {
      title: `Submit review verdict · ${reviewVerdictLabel(args.verdict)}`, target: row.qualified,
      detail: [`Revision ${args.revision}`, args.summary].filter(Boolean).join("\n"),
      change: [row.key, args.revision, args.verdict, args.summary],
      confirm: (read, policyRevision) => confirmVerdict(row, args, { ...lifetime, policyRevision }, read, account, directory.confirm),
    } : directory.refuse(found);
  },
};
