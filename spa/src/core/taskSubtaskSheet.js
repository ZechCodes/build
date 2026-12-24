import { alertsAtPlaces, bubbleOf } from "./attentionBubble.js";
import { patchInnerHtml } from "./domPatch.js";
import { openModal } from "./modal.js";
import { patchList } from "./patchList.js";
import { askKey, subtaskAskRowHtml } from "./taskSubtaskAskRender.js";
import { subtaskAsksSheetHtml, subtaskFilterLabel, subtaskHref, subtaskRowHtml, subtaskSheetHtml } from "./taskSubtaskSectionRender.js";
import { sumUnread } from "./taskSubtaskUnread.js";
import { unreadBubbleHtml } from "./taskUnread.js";

function tabUnread(rows, nested, unreadByChild) {
  return rows.reduce((total, child) => {
    const unread = unreadByChild.get(child.id);
    if (!unread) return total;
    return total + (unread.finished ? unread.own : unread.total);
  }, sumUnread(nested));
}

function paintTabUnread(tab, rowCount, unread, alerts) {
  const bubble = bubbleOf({ ...alerts, unread });
  const badge = tab.querySelector("[data-subtasks-filter-unread]");
  badge.hidden = !bubble;
  patchInnerHtml(badge, unreadBubbleHtml(unread, { alerts }));
  if (bubble) tab.setAttribute("aria-label", `${subtaskFilterLabel(tab.dataset.subtasksFilter)} ${rowCount}, ${bubble.label}`);
  else tab.removeAttribute("aria-label");
}

function paintTabs(tabs, { lists, nested, unreadByChild }, filter, deviceId) {
  for (const tab of tabs) {
    const id = tab.dataset.subtasksFilter;
    const selected = id === filter;
    if (tab.getAttribute("aria-selected") !== String(selected)) {
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    const count = tab.querySelector("[data-subtasks-filter-count]");
    const words = String(lists[id].length);
    if (count.textContent !== words) count.textContent = words;
    paintTabUnread(tab, words, tabUnread(lists[id], nested[id], unreadByChild),
      alertsAtPlaces(lists[id].map((child) => ({ deviceId, kind: "task", id: child.id }))));
  }
}

function wireTabs(tabs, select) {
  function nextIndex(key, index) {
    const last = tabs.length - 1;
    switch (key) {
      case "ArrowLeft": return index === 0 ? last : index - 1;
      case "ArrowRight": return index === last ? 0 : index + 1;
      case "Home": return 0;
      case "End": return last;
      default: return -1;
    }
  }
  tabs.forEach((tab, index) => {
    tab.onclick = () => select(tab);
    tab.onkeydown = (event) => {
      const next = nextIndex(event.key, index);
      if (next < 0) return;
      event.preventDefault();
      select(tabs[next]);
      tabs[next].focus({ preventScroll: true });
    };
  });
}

const EMPTY_LABELS = { open: "No open sub-tasks", done: "No done sub-tasks", closed: "No closed sub-tasks", later: "No sub-tasks for later" };

function openSubtaskModal(dialogHtml, opener, onClose) {
  const modal = openModal({
    dialogHtml,
    scrimId: "task-subtasks-scrim",
    initialFocus: "[data-subtasks-close]",
    trap: true,
    restoreFocus: () => opener.closest("[hidden]") ? opener.closest(".task-page")?.querySelector("[data-task-more]") : opener,
    onClose,
  });
  modal.body.querySelector("[data-subtasks-close]").onclick = () => void modal.close();
  modal.body.addEventListener("click", (event) => {
    const navigating = event.target.closest("a[href]") && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
    if (navigating) void modal.close();
  });
  return modal;
}

function paintAskRows(list, asks, place) {
  patchList(list, asks, {
    keyOf: askKey,
    render: (ask) => subtaskAskRowHtml(ask, (task) => subtaskHref(place, task.id)),
  });
}

export function openSubtaskAsksSheet({ place, opener, onClose }) {
  const modal = openSubtaskModal(subtaskAsksSheetHtml(), opener, onClose);
  const list = modal.body.querySelector("[data-subtasks-ask-list]");
  return {
    sync({ asks }) { paintAskRows(list, asks, place); },
    dispose() { modal.setVisible(false); },
  };
}

export function openSubtaskSheet({ place, opener, onClose, onPlace, onAdd, onDraft, draft }) {
  const modal = openSubtaskModal(subtaskSheetHtml(), opener, onClose);
  const dialog = modal.body;
  const pick = (selector) => dialog.querySelector(selector);
  const tabs = [...dialog.querySelectorAll("[data-subtasks-filter]")];
  const scroll = pick("[data-subtasks-scroll]");
  const panel = pick('[role="tabpanel"]');
  const list = pick("[data-subtasks-list]");
  const empty = pick("[data-subtasks-empty]");
  const nestedSection = pick("[data-subtasks-nested]");
  const nestedList = pick("[data-subtasks-nested-list]");
  const extra = pick("[data-subtasks-extra-asks]");
  const reviews = pick("[data-subtasks-reviews]");
  const field = pick("[data-subtask-title]");
  const submit = pick("[data-subtask-submit]");
  const error = pick("[data-subtasks-error]");
  let filter = "open";
  let current;

  function paintNested(rows, columns, askById) {
    patchList(nestedList, rows, {
      keyOf: ({ task }) => task.id,
      render: ({ task, total }) => subtaskRowHtml(task, {
        place, columns, list: "nested", ask: askById.get(task.id), unread: { total, own: total },
      }),
    });
    nestedSection.hidden = rows.length === 0;
  }

  function paintRows({ lists, columns, asks, pending, readOnly, reviewsHtml, unreadByChild, nested }) {
    const askById = new Map(asks.map((ask) => [ask.task.id, ask]).reverse());
    patchList(list, lists[filter], {
      keyOf: (child) => child.id,
      render: (child) => subtaskRowHtml(child, {
        place, columns, list: filter === "later" ? "later" : "required",
        pending: readOnly || pending.has(child.id), ask: askById.get(child.id),
        unread: unreadByChild.get(child.id),
      }),
    });
    paintNested(nested[filter], columns, askById);
    empty.hidden = lists[filter].length > 0 || nested[filter].length > 0;
    const known = new Set(Object.values(lists).flat().map((child) => child.id));
    for (const { task } of Object.values(nested).flat()) known.add(task.id);
    const remaining = asks.filter((ask) => !known.has(ask.task.id));
    paintAskRows(extra, remaining, place);
    extra.hidden = !remaining.length;
    patchInnerHtml(reviews, reviewsHtml);
  }

  function paintControls({ adding, readOnly, message }) {
    field.disabled = Boolean(readOnly);
    submit.disabled = Boolean(adding || readOnly);
    if (error.textContent !== message) error.textContent = message;
    error.hidden = !message;
  }

  function sync(next) {
    const active = dialog.ownerDocument.activeElement;
    const hadFocus = dialog.contains(active);
    const top = scroll.scrollTop;
    current = next;
    paintTabs(tabs, next, filter, place.deviceId);
    paintRows(next);
    paintControls(next);
    if (scroll.scrollTop !== top) scroll.scrollTop = top;
    // A child that leaves this tab also takes its controls out of the sheet.
    if (hadFocus && !dialog.contains(dialog.ownerDocument.activeElement)) {
      tabs.find((tab) => tab.dataset.subtasksFilter === filter).focus({ preventScroll: true });
    }
  }

  function select(tab) {
    filter = tab.dataset.subtasksFilter;
    panel.setAttribute("aria-labelledby", tab.id);
    empty.textContent = EMPTY_LABELS[filter];
    scroll.scrollTop = 0;
    sync(current);
  }

  wireTabs(tabs, select);
  empty.textContent = EMPTY_LABELS.open;
  dialog.onclick = (event) => {
    const button = event.target.closest("[data-subtask-place]");
    if (button && !button.disabled) onPlace(button.dataset.subtaskId, button.dataset.subtaskPlace);
  };
  field.value = draft;
  field.oninput = () => onDraft(field.value);
  field.form.onsubmit = (event) => {
    event.preventDefault();
    const title = field.value.trim();
    if (!title || submit.disabled) return;
    field.value = "";
    onAdd(title);
  };
  return {
    sync,
    restoreDraft(title) {
      if (!field.value) field.value = title;
    },
    dispose() { modal.setVisible(false); },
  };
}
