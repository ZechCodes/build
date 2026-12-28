import { esc } from "./text.js";
import { taskProgressRowsHtml } from "./trackerTaskProgressRender.js";

const factHtml = (kind, words) => (words ? `<span class="task-subtask-${kind}">${esc(words)}</span>` : "");

const factsHtml = (progress) => {
  const facts = factHtml("hint", progress.hint) + factHtml("review", progress.review) + factHtml("asks", progress.asks);
  return facts ? `<div class="task-subtask-facts">${facts}</div>` : "";
};

export function subtaskProgressHtml(task, progress) {
  const rows = taskProgressRowsHtml(task, progress?.bar);
  return progress ? rows + factHtml("note", progress.doneNote) + factsHtml(progress) : rows;
}
