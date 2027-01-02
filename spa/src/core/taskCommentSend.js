// Sending the words and files in a task's reply box (#417), for the task chat
// (core/taskChatComposer.js) and the full task page (core/trackerTaskPage.js).
//
// The comment is drawn and the box emptied before anything is waited for. The
// saved draft, the write queue and the bridge follow in the order the sends
// were made. A send that never reaches the queue gives its words back; one the
// queue holds is the queue's to finish, or to hand to the recovery notice.
//
// A recording and a comment with secrets still go through `sendTaskComment`,
// which holds the box until they are on their way.

import { availableCommentDraft, commentReplyParams, commentRecoveryDraft, prepareTaskCommentPost, taskCommentLocked, taskCommentSender,
  watchCommentAdmission, withCommentFiles } from "./taskCommentDraft.js";
import { captureTaskCommentAction } from "./taskActionDispatch.js";
import { taskCommentOutbox } from "./taskCommentOutbox.js";
import { captureOutgoingMessage } from "./outgoingMotion.js";
import { isFinished } from "./trackerModel.js";

const answeredComment = (result) => result?.comment?.id || result?.comment_id || null;

/** One send's hold on the saved draft, let go once whatever ends it. */
function draftHold({ outbox, operationId, saved, draft, handOver }) {
  let settled = null;
  return (submission) => {
    settled ??= submission.clear(() => saved.discard(draft)).then(() => saved.sync())
      .catch(() => {}).finally(() => {
        outbox.settle(operationId);
        handOver();
      });
    return settled;
  };
}

async function readAnswer(result, { outbox, operationId, refresh }) {
  // The answer names the comment, or the reading that follows it has it.
  const read = Promise.resolve(refresh()).finally(() => outbox.answered(operationId, null));
  if (result?.phase === "ack") void read.catch(() => {});
  else await read;
}

/** Draw the send, its row moving up from the box it was written in. The entry
 *  is painted before `draw` returns, so no later paint can play it again. */
function drawFromBox(host, operationId, draw) {
  const sent = captureOutgoingMessage(host.querySelector("[data-task-composer] .composer"));
  draw();
  sent.play(host.querySelector(`[id$="pending:${operationId}"]`));
}

/**
 * `words` is what the box held at Send: `params`, the captured `draft` and the
 * `previousOperationId` its record named. `surface` is the box's own `host`, `saved`
 * draft, `secrets`, `post(params, draft, submission)`, `refresh` and
 * `refused(error)`.
 */
export function sendTaskWords(state, { params, draft, previousOperationId }, surface) {
  if (taskCommentLocked(state)) return;
  const { host, saved, secrets, post, refresh, refused } = surface;
  const owner = captureTaskCommentAction(state);
  const send = taskCommentSender(state, owner), outbox = taskCommentOutbox(state), operationId = crypto.randomUUID();
  const journaled = () => Boolean(send.service?.readOperations().some((row) => row.operationId === operationId));

  const prepare = async () => {
    await saved.flush();
    if (!send.accept() || isFinished(state.task)) return null;
    const available = await availableCommentDraft(send, draft);
    const outgoing = withCommentFiles(params, available);
    // Secrets staged where this box could not see them take the words along.
    if (await secrets.submit(send, outgoing, available, false)) return null;
    if (!outgoing.body && !outgoing.attachments?.length) return null;
    // Resolve the saved secrets before waiting, so a secret staged for the
    // next draft during startup cannot join this reply.
    if (owner.ready) {
      await owner.ready;
      if (!send.accept() || isFinished(state.task)) return null;
    }
    const submission = await prepareTaskCommentPost(send, available, previousOperationId, operationId);
    return { available, outgoing, submission };
  };

  const deliver = async ({ available, outgoing, submission }, letGo) => {
    const stop = watchCommentAdmission(send.service, operationId, () => void letGo(submission));
    try {
      const result = await post(outgoing, commentRecoveryDraft(outgoing, available), submission);
      const commentId = answeredComment(result);
      if (commentId) outbox.answered(operationId, commentId);
      await letGo(submission);
      if (state.disposed) outbox.answered(operationId, null);
      else await readAnswer(result, { outbox, operationId, refresh });
    } catch (error) {
      if (journaled()) await letGo(submission);
      throw error;
    } finally {
      stop();
    }
  };

  drawFromBox(host, operationId, () => {
    outbox.add(operationId, { ...params, ...commentReplyParams(draft.reply) },
      { parts: draft.parts, files: draft.files || [], reply: draft.reply }, state.rows);
    surface.toEnd?.();
  });
  return outbox.inOrder(async (handOver) => {
    try {
      const prepared = await prepare();
      if (prepared) await deliver(prepared, draftHold({ outbox, operationId, saved, draft, handOver }));
      else outbox.withdraw(operationId);
    } catch (error) {
      if (!journaled()) outbox.withdraw(operationId);
      if (!state.disposed) refused(error);
    } finally {
      owner.stop?.();
    }
  });
}
