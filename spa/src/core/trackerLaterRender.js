// The Tasks pane's Later tab as HTML (#1228): the project's Later list, one
// row per item with its parent and a Promote press.
//
// The frame is patched (core/domPatch.js) and the rows inside it are keyed
// (core/patchList.js), so a push or a promotion changes only the rows that
// moved and a press keeps its element.

import { KEYED_LIST_ATTRIBUTE, patchInnerHtml } from "./domPatch.js";
import { patchList } from "./patchList.js";
import { esc } from "./text.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";

const parentHtml = (parent, href) => (parent
  ? `<a class="task-later-parent" href="${esc(href(parent))}">in ${numberHtml(parent)}<span class="task-later-parent-title">${esc(parent.title || "")}</span></a>`
  : "");

/** One item: its number and title open it; its parent, its column, Promote. */
export function laterRowHtml({ task, parent }, { columns, href, pending = false }) {
  return `<li class="task-later-row" data-later-row="${esc(task.id)}">
    <a class="task-later-link" href="${esc(href(task))}">${numberHtml(task)}<span class="task-later-title">${esc(task.title)}</span></a>
    ${parentHtml(parent, href)}
    ${statusChipHtml(columns, task.status)}
    <button class="btn mini" type="button" data-later-promote="${esc(task.id)}"
      aria-label="Promote #${esc(task.number)}"${pending ? " disabled" : ""}>Promote</button>
  </li>`;
}

const frameHtml = (count, error) => `<section class="task-later" aria-label="Later">
  <p class="sub task-later-lede">Set aside for later. Promote one to put it back on the board, or under its parent.</p>
  <ul class="task-later-rows" ${KEYED_LIST_ATTRIBUTE}></ul>
  ${count ? "" : '<p class="sub task-later-empty">Nothing is set aside for later.</p>'}
  <p class="sub task-later-error" data-later-error role="status"${error ? "" : " hidden"}>${esc(error || "")}</p>
</section>`;

/** Paint the list into the pane's body: `entries` are `{ task, parent }`. */
export function paintLaterList(body, entries, { columns, href, pending, error, wire }) {
  patchInnerHtml(body, frameHtml(entries.length, error));
  patchList(body.querySelector(".task-later-rows"), entries, {
    keyOf: (entry) => entry.task.id,
    render: (entry) => laterRowHtml(entry, { columns, href, pending: pending.has(entry.task.id) }),
    wire,
  });
}
