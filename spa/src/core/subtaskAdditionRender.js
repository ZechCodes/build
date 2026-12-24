// The "#1 and #2 added as subtasks" line's markup, with each number opening its
// own task. The task page and the task chat both draw it. Pure: HTML in, no DOM.

import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import { subtaskAddedParts } from "./trackerSubtaskWords.js";

/** The link a timeline sentence opens another of the project's tasks by. */
export const taskEventLinkHtml = ({ taskId, text }, { deviceId, projectId }) =>
  `<a class="task-event-task" href="${esc(hashFromRoute({ name: "trackerTask", deviceId, projectId, taskId }))}">${esc(text)}</a>`;

export const subtaskAddedHtml = (row, place) => subtaskAddedParts(row.payload || {})
  .map((part) => (part.taskId ? taskEventLinkHtml(part, place) : esc(part.text))).join("");
