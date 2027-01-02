// Later occupies the last slot of the Backlog panel. Its rows have their own
// keys so a cache write can move one task without disturbing a sibling.
import { KEYED_LIST_ATTRIBUTE } from "./domPatch.js";
import { patchList } from "./patchList.js";
import { esc } from "./text.js";
import { numberHtml } from "./trackerChips.js";

const parentHtml = (parent, href) => (parent
  ? `<a class="task-later-parent" href="${esc(href(parent))}">${numberHtml(parent)}<span class="task-later-parent-title">${esc(parent.title || "")}</span></a>`
  : "");

function laterRowHtml({ task, parent }, href, pending) {
  return `<li class="task-later-row" data-later-row="${esc(task.id)}">
    <a class="task-later-link" href="${esc(href(task))}">${numberHtml(task)}<span class="task-later-title">${esc(task.title)}</span></a>
    <div class="task-later-origin">${parentHtml(parent, href)}</div>
    <button class="btn mini" type="button" data-later-queue="${esc(task.id)}"
      aria-label="Queue #${esc(task.number)}"${pending ? " disabled" : ""}>Queue</button>
  </li>`;
}

export const laterSectionHtml = (error) => `<section class="task-later" aria-label="Later">
  <h3 class="task-dashboard-group-title">Later</h3>
  <ul class="task-later-rows" ${KEYED_LIST_ATTRIBUTE}></ul>
  <p class="sub task-later-error" data-later-error role="status"${error ? "" : " hidden"}>${esc(error)}</p>
</section>`;

export function paintLaterList(list, entries, { later, href }) {
  patchList(list, entries, {
    keyOf: (entry) => entry.task.id,
    render: (entry) => laterRowHtml(entry, href, later.pending.has(entry.task.id)),
    wire(row) {
      row.onclick = (event) => {
        const button = event.target.closest("[data-later-queue]");
        if (!button || button.disabled) return;
        // The dashboard can defer its pending-state paint while it reads unread counts.
        button.disabled = true;
        void later.queue(button.dataset.laterQueue);
      };
    },
  });
}
