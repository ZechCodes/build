// Answering a request by voice. On a device that keeps alerts, the answer ends
// that one alert, as the alerts panel's own Send does. An older bridge takes a
// comment on the task, which clears every earlier request there too.
import { answerAlertAloud } from "../alertActions.js";
import { answerOf, resolutionWords } from "../alertModel.js";
import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { captureTaskAction, dispatchTaskAction } from "../taskActionDispatch.js";
import { messageOf } from "../text.js";
import { isFinished } from "../trackerModel.js";
import { requestEnding } from "./alertRequests.js";
import { taskDetail, voiceRpc } from "./dataReads.js";
import { displayText } from "./displayText.js";
import { sending } from "./lateChange.js";
import { sameOpenAsk } from "./readTools.js";
import { refused } from "./refusals.js";
import { wholeText } from "./requestText.js";
import { sameWords } from "./resolve.js";

/** Of an answer or a refusal repeated to voice, so that what an answer came to
 * always fits in the room every call of a reply can have, replyRoom.js. */
const QUOTED_BYTES = 240;

const accepted = (answer) => Boolean(answer?.comment_id || answer?.comment?.id);

async function replyToRequest(row, args, lifetime, account, commit) {
  const target = row.target;
  const latest = await taskDetail(target, lifetime, commit, { live: true });
  if (!latest) return refused("request_not_read");
  if (isFinished(latest.value.task) || !sameOpenAsk(latest.value, row)) return refused("request_changed");
  // `commit` sends only while the call lasts. The reply may come after it ended,
  // and still says what became of the answer.
  const callRpc = voiceRpc(target, account, sending(lifetime, commit), (support) => support?.reviews?.comments);
  const authority = captureTaskAction({ ...target, task: latest.value.task, callRpc });
  try {
    const answer = await dispatchTaskAction(authority, "tasks.comment", {
      task_id: target.taskId, reply_to: row.requestId, body: args.text,
    });
    return { status: accepted(answer) ? "answered" : "unknown" };
  } catch (error) {
    if (!lifetime.wasSent()) throw error;
    // A comment's result can be lost after the bridge commits. Recheck the
    // timeline once, while the call lasts. Never replay a reply from the model.
    return findAcceptedReply(row, args, lifetime, commit);
  }
}

async function findAcceptedReply(row, args, lifetime, commit) {
  const observed = await taskDetail(row.target, lifetime, commit, { live: true });
  const matched = observed?.value.timeline.some((entry) => entry.author?.kind === "user"
    && entry.reply_to === row.requestId && entry.body === args.text);
  return { status: matched ? "answered" : "unknown" };
}

const earlierRequests = (count) => count > 0
  ? `Also clears ${count} earlier ${count === 1 ? "request" : "requests"} on this task.` : "";

const commentPlan = (row, args, lifetime, account) => ({
  title: "Answer an approval request", question: row.text, answerLabel: "Your reply", message: args.text,
  change: [row.key, args.text],
  warning: earlierRequests(row.pendingSet.length - 1),
  execute: (commit) => replyToRequest(row, args, lifetime, account, commit),
});

const pieces = (text, separator) => text.split(separator).map((piece) => piece.trim()).filter(Boolean);
/** How the words may name options, the likeliest reading first. */
const READINGS = Object.freeze({
  single: [(text) => [text]],
  multi: [(text) => [text], (text) => pieces(text, /[,;\n]/u), (text) => pieces(text, /[,;\n]|\band\b/iu)],
});

/** The options named, when every piece is exactly one of them. */
function optionsNamed({ options = [] }, named) {
  const chosen = named.map((piece) => options.filter(({ label }) => sameWords(label, piece)));
  return chosen.length && chosen.every(({ length }) => length === 1) ? chosen.map(([{ id }]) => id) : null;
}

/** The user's words as an answer: the options they name, or else the words. */
function spokenAnswer(alert, words) {
  const readings = READINGS[alert.selection] ?? READINGS.single;
  const optionIds = readings.map((read) => optionsNamed(alert, read(words))).find(Boolean);
  return optionIds ? { optionIds, text: "" } : { optionIds: [], text: words };
}

const quoted = (alert) => ({ standing_answer: displayText(resolutionWords(alert), QUOTED_BYTES) });

const OUTCOMES = Object.freeze({
  applied: () => ({ status: "answered" }),
  standing: (row, { alert }) => ({ ...refused("request_already_ended", requestEnding({ ...row, alert })), ...(resolutionWords(alert) && quoted(alert)) }),
  not_open: (row) => refused("request_already_ended", requestEnding(row)),
  refused: (_, { error }) => refused("answer_refused", displayText(messageOf(error), QUOTED_BYTES)),
  unheard: () => ({ status: "unknown", hint: "Build could not tell whether the answer arrived. If the user asks again, sending the same answer is safe: it counts once." }),
});

async function answerAlertRequest(row, said, lifetime, commit) {
  if (!captureDeviceGreeting(knownDeviceContext(row.target.deviceId))) return refused("device_not_connected");
  const outcome = await sending(lifetime, commit)(() => answerAlertAloud(row.target.deviceId, row.alert, said));
  return OUTCOMES[outcome?.state]?.(row, outcome) ?? outcome;
}

function alertPlan(row, args, lifetime) {
  const said = spokenAnswer(row.alert, args.text);
  const { answer, problem } = answerOf(row.alert, said);
  if (problem) return refused("answer_not_usable");
  // As in Alert::answer_words, selections are delivered in the original
  // option order and their instructions can be longer than their labels.
  const chosen = row.alert.options?.filter(({ id }) => answer.option_ids?.includes(id)) ?? [];
  const message = chosen.map(({ label, message }) => message ?? label).join("\n\n");
  return {
    title: "Answer a request", question: wholeText(row), message: answer.text ?? message,
    answerLabel: chosen.length ? `Selected · ${chosen.map(({ label }) => label).join(", ")}` : "Your reply",
    change: [row.key, JSON.stringify(answer)],
    execute: (commit) => answerAlertRequest(row, said, lifetime, commit),
  };
}

const PLANS = Object.freeze({ alert: alertPlan, comment: commentPlan });

export function requestPlan(row, args, directory, lifetime, account) {
  if (row.author !== "agent") return { error: "open_request_in_build" };
  const plan = PLANS[row.answeredBy](row, args, lifetime, account);
  return plan.error ? plan : { ...plan, confirmLabel: "Send answer", target: row.qualified, revalidate: () => directory.currentRow(row) };
}
