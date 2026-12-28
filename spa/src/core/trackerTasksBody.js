// Search results share the dashboard's keyed patching. Keep the same list even
// when empty, so a cache update only inserts or removes the rows that changed.
import { KEYED_LIST_ATTRIBUTE, patchInnerHtml } from "./domPatch.js";
import { patchList } from "./patchList.js";
import { taskRowHtml } from "./trackerListRender.js";

function resultsFooter(loaded, paging) {
  if (!loaded) return '<div class="empty task-empty" role="status"><p>No tasks match your search.</p></div>';
  if (!paging?.total) return "";
  const more = loaded < paging.total
    ? '<button class="btn mini" type="button" data-task-more>Load more tasks</button>' : "";
  return `<div class="task-paging"><span>Showing ${loaded} of ${paging.total}</span>${more}</div>`;
}

export function paintTaskRows(body, tasks, context, wire) {
  patchInnerHtml(body, `<ul class="task-rows" ${KEYED_LIST_ATTRIBUTE}></ul>` + resultsFooter(tasks.length, context.paging));
  patchList(body.querySelector(".task-rows"), tasks, {
    keyOf: (task) => task.id,
    render: (task) => taskRowHtml(task, context),
    wire,
  });
  const more = body.querySelector("[data-task-more]");
  if (more) more.onclick = context.paging.more;
}
