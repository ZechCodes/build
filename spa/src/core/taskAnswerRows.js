// Answers join the two task timelines for display only. The reader, history
// cursor and reply index still see exactly the comments and events on file.
import { answerRowHtml, answerRows, interleaveAnswers } from "./alertReplies.js";
import { actorName } from "./trackerLineWords.js";

export const taskAnswerHtml = (row, context) => answerRowHtml(row, {
  nameOf: (actor) => actorName(actor, context), now: context.now, tag: "li",
});

/** An answer belongs to the page of its own timestamp, even if the question
 *  is still unloaded. Keep an older answer beside an explicitly opened anchor. */
export function withTaskAnswers(rows, { deviceId, taskId, cursor, timelineMore }, oldest = rows[0]) {
  if (!taskId) return rows;
  const answers = answerRows(deviceId, { kind: "task", taskId }, rows.map((row) => row.alert));
  const floor = cursor || timelineMore ? Date.parse(oldest?.at) : NaN;
  const shown = Number.isFinite(floor) ? new Set(rows.map((row) => row.key)) : null;
  const visible = shown ? answers.filter((answer) => answer.time >= floor || shown.has(answer.target)) : answers;
  return interleaveAnswers(rows, visible, (row) => row.at, (answer) => ({ ...answer, type: "answer" }));
}
