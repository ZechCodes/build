// The tasks a task conversation's own task is tied to, in the floating panels
// under its header (#231): its sub-tasks, what it waits on and what waits on
// it (core/taskRelationSources.js). These are facts about the task and stay
// apart from what its agents are doing, which is agent chat's panel.
//
// The counts are the task record's own, so they are right before any list has
// been read. A group's list is read only while its panel is open.
import { bubbleHtml } from "./attentionBubble.js";
import { mountFloatingPanels } from "./floatingPanels.js";
import { notifyError } from "./notify.js";
import { patchList } from "./patchList.js";
import { TASK_RELATIONS } from "./taskRelationSources.js";
import { subtaskHref } from "./taskSubtaskSectionRender.js";
import { esc, messageOf } from "./text.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";
import { taskStatus } from "./trackerModel.js";

const PANEL_HTML = `<ul class="task-relations" data-task-relations></ul>
<p class="task-relation-note" data-task-relation-note role="status" hidden></p>
<button type="button" class="btn mini ghost task-relation-more" data-task-relation-more hidden>Show more</button>`;

const rowHtml = (row, { deviceId, projectId }, columns) => {
  const status = taskStatus(row);
  const badge = row.alerts ? bubbleHtml(row.alerts, { key: `relation:${row.id}` }) : "";
  return `<li class="task-relation"><a class="task-relation-link" href="${esc(subtaskHref({ deviceId, projectId }, row.id))}">${numberHtml(row)}${badge} <span class="task-relation-title">${esc(row.title)}</span></a>${status ? statusChipHtml(columns, status) : ""}</li>`;
};

// The divider follows the author even without a relations pill. Look through
// the overlay once at the transcript edge instead of measuring every card.
function followPinnedAuthor(host) {
  const scroller = host.parentElement.querySelector("[data-task-chat-scroll]");
  if (!scroller || typeof ResizeObserver !== "function") return () => {};
  const layer = host.querySelector(".floating-panels-layer");
  let pinned;
  function sync() {
    const { left, top, width } = scroller.getBoundingClientRect();
    if (!width) return;
    const stack = scroller.ownerDocument.elementsFromPoint(left + width / 2, top + 1);
    const head = stack.find(el => el.matches(".task-entry-head") && scroller.contains(el));
    if (head !== pinned) {
      pinned?.removeAttribute("data-pinned");
      pinned = head;
    }
    pinned?.toggleAttribute("data-pinned", true);
    if (!host.hidden) layer.style.top = head ? `${head.getBoundingClientRect().bottom - top}px` : "";
  }
  const observer = new ResizeObserver(sync);
  observer.observe(layer);
  observer.observe(scroller);
  observer.observe(scroller.querySelector("[data-task-chat-content]"));
  scroller.addEventListener("scroll", sync);
  return () => {
    observer.disconnect();
    scroller.removeEventListener("scroll", sync);
    pinned?.removeAttribute("data-pinned");
  };
}

export function mountTaskChatRelations(host, { deviceId, projectId, taskId, call }) {
  let task = null, columns = [];
  let open = null; // { id, view }: the group whose panel stands open
  let asking = false;

  const panels = mountFloatingPanels(host, {
    label: "Related tasks",
    paintPanel,
    onOpenChange: (id) => { if (!id) release(); },
  });
  const stopTracking = followPinnedAuthor(host);
  const offered = () => (task
    ? TASK_RELATIONS.map(({ id, label, icon, count }) => ({ id, label, icon, count: count(task) })).filter(({ count }) => count > 0)
    : []);
  const sync = () => panels.sync(offered());

  function release() {
    open?.view.dispose();
    open = null;
  }

  function viewOf(id) {
    if (open?.id === id) return open.view;
    release();
    const relation = TASK_RELATIONS.find((candidate) => candidate.id === id);
    open = { id, view: relation.open({ deviceId, projectId, taskId, call, onChange: sync }) };
    return open.view;
  }

  async function readMore(more) {
    asking = true;
    sync();
    try {
      await more();
    } catch (error) {
      notifyError("Could not load more tasks", messageOf(error));
    } finally {
      asking = false;
      sync();
    }
  }

  function paintPanel(body, id) {
    const { rows, note, more } = viewOf(id).read(task);
    if (!body.firstElementChild) body.innerHTML = PANEL_HTML;
    const [list, noteLine, moreButton] = body.children;
    patchList(list, rows, { keyOf: (row) => row.id, render: (row) => rowHtml(row, { deviceId, projectId }, columns) });
    if (noteLine.textContent !== note) noteLine.textContent = note;
    noteLine.hidden = !note;
    moreButton.hidden = !more;
    moreButton.disabled = asking;
    moreButton.onclick = () => void readMore(more);
  }

  return {
    /** The task as the cache has it, or null before it has. */
    update(next, context) {
      task = next;
      columns = context.columns;
      sync();
    },
    dispose() {
      release();
      stopTracking();
      panels.dispose();
    },
  };
}
