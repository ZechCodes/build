// Dependency markup is painted from saved digests. All human and wire text is
// escaped, including task titles, ids, and delivery errors.
import { fieldTraits } from "./fieldTraits.js";
import { esc } from "./text.js";
import { hashFromRoute } from "./router.js";
import { edgeResolutionLabel } from "./taskWaitingOnModel.js";
import { columnName } from "./trackerModel.js";
import { actorIdentityHtml } from "./trackerIdentity.js";

const waitLabels = new Map([
  ["done", "Wait for Done"],
  ["review_approved", "Wait for review approval"],
]);
const approvalLabels = new Map([
  ["no_review", "No review"],
  ["pending", "Approval pending"],
  ["approved", "Review approved"],
  ["merged", "Review merged"],
  ["changes_requested", "Changes requested"],
  ["rejected", "Review rejected"],
  ["ambiguous", "Multiple matching reviews"],
]);

function prerequisiteConditionHtml(edge, columns) {
  const column = columnName(columns, edge.status) || "Column unavailable";
  const wait = waitLabels.get(edge.condition ?? "done") || "Wait condition unavailable";
  return `<span class="task-dependency-resolution">${esc(column)} · ${wait}</span>`;
}

function responsibilityLabel(edge) {
  if (edge.approval_state === "pending") return "Reviewer";
  if (edge.approval_state === "approved" && (edge.condition ?? "done") === "done") return "Merge owner";
  return "Next actor";
}

function prerequisiteActorHtml(edge, context) {
  if (edge.resolved) return "";
  const actor = edge.responsible_actor;
  if (!actor) return '<span class="task-dependency-resolution">Next actor unavailable</span>';
  const unavailable = context.identities?.[actor.agent_id]?.available === false ? " (unavailable)" : "";
  return `<span class="task-dependency-resolution">${responsibilityLabel(edge)} · ${actorIdentityHtml(actor, context)}${unavailable}</span>`;
}

function resolutionLabel(edge, prerequisite) {
  const resolution = edgeResolutionLabel(edge);
  if (!prerequisite || edge.resolved_by === "review_approved") return resolution;
  return `${approvalLabels.get(edge.approval_state) || "Approval unavailable"} · ${resolution}`;
}

export function dependencyRowHtml(edge, place, { removable = false, prerequisite = false } = {}) {
  const href = hashFromRoute({ name: "trackerTask", ...place, taskId: edge.task_id });
  const remove = removable ? `<button class="btn" type="button" data-waiting-remove="${esc(edge.task_id)}" aria-label="Remove Waiting on #${esc(edge.number)}">Remove</button>` : "";
  const condition = prerequisite ? prerequisiteConditionHtml(edge, place.columns) : "";
  const actor = prerequisite ? prerequisiteActorHtml(edge, place) : "";
  return `<li class="task-dependency"><div><a href="${esc(href)}">#${esc(edge.number)} ${esc(edge.title)}</a>${condition}<span class="task-dependency-resolution" data-resolved-by="${esc(edge.resolved_by || "")}">${esc(resolutionLabel(edge, prerequisite))}</span>${actor}</div>${remove}</li>`;
}

export const blockerOptionsHtml = (choices) => '<option value="">Choose a task</option>' + choices.map((task) =>
  `<option value="${esc(task.id || task.task_id)}">#${esc(task.number)} ${esc(task.title)}</option>`).join("");

export const waitingOnFrameHtml = () => `<section class="task-rail-section task-waiting-section">
  <h2>Waiting on</h2>
  <ul class="task-dependencies" data-waiting-list></ul>
  <p class="sub" data-waiting-empty>No prerequisites.</p>
  <p class="sub" data-waiting-notice hidden></p>
  <p class="sub" data-waiting-delivery-error hidden></p>
  <button class="btn" type="button" data-waiting-retry hidden>Retry saved assignment</button>
  <form data-waiting-picker>
    <label class="sr-only" for="task-waiting-search">Search tasks</label>
    <input id="task-waiting-search" type="text" ${fieldTraits("search")} data-waiting-search aria-label="Search tasks" placeholder="Search by number or title">
    <label class="sr-only" for="task-waiting-choice">Prerequisite task</label>
    <select id="task-waiting-choice" data-waiting-choice aria-label="Prerequisite task"></select>
    <button class="btn" type="submit" data-waiting-add>Add prerequisite</button>
  </form>
  <div data-waiting-confirm hidden><p class="sub" data-waiting-consequence></p>
    <div class="task-waiting-confirm-actions"><button class="btn" type="button" data-waiting-confirm-remove>Remove link</button><button class="btn" type="button" data-waiting-cancel>Cancel</button></div>
  </div>
  <p class="sub task-waiting-error" data-waiting-error role="status" hidden></p>
</section>
<section class="task-rail-section task-waiting-section">
  <h2>Blocks <span data-blocks-count></span></h2>
  <ul class="task-dependencies" data-blocks-list></ul>
  <p class="sub" data-blocks-empty>No dependent tasks.</p>
  <button class="btn" type="button" data-blocks-more hidden>Show more dependent tasks</button>
</section>`;
