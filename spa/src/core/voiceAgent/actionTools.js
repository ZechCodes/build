import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { confirmReviewVerdict, reviewVerdictLabel } from "../taskReviewVerdictConfirm.js";
import { readTaskReviewDraft, submitVoiceReviewBatch, voiceReviewPreview } from "../taskReviewBatch.js";
import { isFinished } from "../trackerModel.js";
import { postSubmission } from "../threadSend.js";
import { reviewMetadata, taskDetail } from "./dataReads.js";
import { directVerdict } from "./directVerdict.js";
import { refused } from "./refusals.js";
import { requestPlan } from "./requestAnswers.js";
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

function instructionPlan(row, args, directory, lifetime) {
  const target = chatTarget(row);
  if (!target) return blocked("agent_cannot_receive_voice_instruction");
  const { controller } = target;
  const revalidate = async () => await directory.currentRow(row) && chatStillCurrent(row, target);
  return {
    title: "Message an agent", target: row.qualified, change: [row.key, args.text],
    recipient: row, message: args.text, confirmLabel: "Send message",
    warning: "The agent may start work right away.",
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
            const decision = await commit(() => {
              if (!chatStillCurrent(row, target)) return null;
              lifetime.sent();
              return submission;
            });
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

function publishedSnapshot(review) {
  const id = review?.pull_request?.latest_published_snapshot_id;
  return id && review.snapshots?.find((snapshot) => snapshot.id === id);
}

/** The authenticated device user is a deciding reviewer. The bridge applies
 * that same rule again when it records an opinion. */
const openForVerdict = (review, task) => !isFinished(task)
  && review?.mode === "pull_request" && ACTIVE_REVIEWS.has(review.pull_request?.status);

/** The published revision a verdict would be on, or why there can be none. */
function reviewForVerdict(metadata, detail, revision) {
  if (!metadata || !detail) return refused("review_not_read");
  const snapshot = publishedSnapshot(metadata.value);
  if (!snapshot || !openForVerdict(metadata.value, detail.value.task)) return refused("review_not_open");
  return snapshot.number === revision ? { snapshot } : refused("not_the_latest_revision", snapshot.number);
}

/** What only a change can cause, once the user has seen the review. */
const CHANGED_REVIEW = new Set(["review_not_open", "not_the_latest_revision"]);

async function readVerdict(target, revision, lifetime, commit) {
  const detail = await taskDetail(target, lifetime, commit, { live: true });
  const metadata = await reviewMetadata(target, lifetime, commit, { live: true });
  const { snapshot, ...refusal } = reviewForVerdict(metadata, detail, revision);
  return snapshot ? { binding: { ...target, snapshot, taskNumber: detail.value.task.number } } : refusal;
}

async function prepareVerdict(row, args, lifetime, commit) {
  const { binding, ...refusal } = await readVerdict(row.target, args.revision, lifetime, commit);
  if (!binding) return refusal;
  const draft = await readTaskReviewDraft(binding);
  if (draft.submission) return refused("review_submission_pending");
  return { binding, draft };
}

function sameVerdictRevision(first, fresh) {
  if (fresh.error) return CHANGED_REVIEW.has(fresh.error) ? refused("review_changed") : fresh;
  return fresh.binding.snapshot.id === first.snapshot.id ? null : refused("review_changed");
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
    const outcome = await submitVoiceReviewBatch(binding, draft, { summary, verdict, writeOperations: context.writeOperations,
      callRpc: context.rpc, onSubmitting: lifetime.sent, isCurrent: () => policyCurrent && lifetime.current() && greeting.current() });
    return outcome.error === "review_submission_pending" ? refused(outcome.error) : outcome;
  } finally {
    stop();
  }
}

async function prepareVerdictDialog(row, args, lifetime, read) {
  const prepared = await prepareVerdict(row, args, lifetime, read);
  if (prepared.error) return prepared;
  const { binding, draft } = prepared;
  return async (signal) => ({ binding, draft, confirmed: await confirmReviewVerdict({
    verdict: args.verdict, revision: binding.snapshot.number, handoff: true, target: row.qualified,
    ...voiceReviewPreview(binding, draft, args), signal,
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
    const refusal = sameVerdictRevision(binding, fresh);
    if (refusal) return refusal;
    return commit(() => queueVerdict(binding, draft, args.verdict, summary, lifetime, account));
  };
}

export const ACTION_TOOL_PLANS = {
  send_instruction(args, directory, lifetime) {
    const found = directory.addressee(args.agent);
    return found.row ? instructionPlan(found.row, args, directory, lifetime) : directory.refuse(found);
  },
  async answer_request(args, directory, lifetime, account) {
    const found = await directory.heardRequest(args.request);
    return found.row ? requestPlan(found.row, args, directory, lifetime, account) : directory.refuse(found);
  },
  submit_verdict(args, directory, lifetime, account) {
    if (!verdicts.has(args.verdict)) return blocked("invalid_verdict");
    const found = directory.resolve(args.task, ["tasks"]);
    const { row } = found;
    return row ? {
      title: `Submit review verdict · ${reviewVerdictLabel(args.verdict)}`, target: row.qualified,
      detail: [`Revision ${args.revision}`, args.summary].filter(Boolean).join("\n"),
      change: [row.key, args.revision], content: args.verdict,
      differs: (first, { status }) => refused(status === "unknown" ? "review_other_verdict_unknown" : "review_other_verdict_sent",
        { first: reviewVerdictLabel(first), asked: reviewVerdictLabel(args.verdict) }),
      confirm: (read, policyRevision) => confirmVerdict(row, args, { ...lifetime, policyRevision }, read, account, directory.confirm),
      execute: (commit) => directVerdict({ target: row.target, args, lifetime, account, commit,
        read: () => readVerdict(row.target, args.revision, lifetime, commit),
        recheck: () => prepareVerdict(row, args, lifetime, commit), sameVerdictRevision }),
    } : directory.refuse(found);
  },
};
