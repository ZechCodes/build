// The bar of categories under a conversation's header, and the
// one panel it opens over the transcript (#231). The task conversation shows
// its related tasks in it (core/taskChatRelations.js).
//
//   const panels = mountFloatingPanels(host, {
//     label,                  // what the bar is, to assistive tech
//     paintPanel(body, id),   // patch the open category's rows into `body`
//     onOpenChange(id|null),
//   });
//   panels.sync([{ id, label, icon, count }]);  // those to show, in order
//   panels.open(id); panels.close(); panels.openId(); panels.dispose();
//
// `host` is an empty element between the header and the scroller, in the
// conversation's own column. It takes no height there: the bar and the panel
// lie over the transcript, so opening one never moves what is being read.
//
// `paintPanel` runs when a category opens and again on every `sync` while it
// is open. `body` is the same element, contents kept, until the category
// changes. Only the reader closes the panel, or its category leaving `sync`:
// writing, sending and pressing the transcript do not. Escape does, unless
// something nearer has already taken it (`preventDefault`).

import "../styles/floatingPanels.css";
import { createAnchoredMenu } from "./anchoredMenu.js";
import { patchList } from "./patchList.js";
import { fadeIn, resizeWith, trackRoom } from "./floatingPanelsMotion.js";
import { floatingPanelsFrameHtml, floatingPillHtml } from "./floatingPanelsRender.js";

const WRITING = 'textarea, input, [contenteditable="true"]';
let mounts = 0;

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

/** The panel's heading: a menu of the categories, or plain words when there is
 *  only one to be in. */
function createTitle(host, { categories, openId, onChoose }) {
  const document = host.ownerDocument;
  const words = host.querySelector("[data-floating-panels-title]");
  const button = host.querySelector("[data-floating-panels-switch]");
  const total = host.querySelector("[data-floating-panels-total]");
  const menu = createAnchoredMenu(document, {
    title: "Show",
    className: "floating-panels-menu",
    refocusOnMove: true,
    ownerSelector: "[data-floating-panels-switch]",
    align: "start",
    itemsFor: () => categories().map(({ id, label }) => ({ id, label, description: "", selected: id === openId() })),
    onChoose,
  });
  const toggle = () => menu.toggle(button);
  button.addEventListener("click", toggle);
  button.addEventListener("keydown", menu.onKey);
  return {
    paint({ label, count }) {
      const switches = categories().length > 1;
      if (!switches) menu.close();
      setText(words, label);
      setText(button.firstElementChild, label);
      setText(total, String(count));
      words.hidden = switches;
      button.hidden = !switches;
    },
    focused: () => document.activeElement === button || menu.contains(document.activeElement),
    close: menu.close,
    dispose: menu.dispose,
  };
}

/** Escape, from the conversation or from nowhere in particular. One pressed in
 *  the conversation is heard on its way out, after anything nearer. */
function watchEscape(host, close) {
  const conversation = host.parentElement;
  const page = host.ownerDocument;
  const onKey = (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (close()) event.preventDefault();
  };
  const onPageKey = (event) => { if (event.target === page.body) onKey(event); };
  conversation.addEventListener("keydown", onKey);
  page.addEventListener("keydown", onPageKey, true);
  return () => {
    conversation.removeEventListener("keydown", onKey);
    page.removeEventListener("keydown", onPageKey, true);
  };
}

export function mountFloatingPanels(host, { label, paintPanel, onOpenChange = () => {} }) {
  const regionId = `floating-panel-${(mounts += 1)}`;
  let categories = [];
  let openId = null;
  let disposed = false;

  host.classList.add("floating-panels");
  host.hidden = true;
  host.innerHTML = floatingPanelsFrameHtml({ label, regionId });
  const bar = host.querySelector(".floating-categories");
  const toggle = host.querySelector("[data-floating-panels-toggle]");
  const clip = host.querySelector("[data-floating-panels-clip]");
  const panel = clip.firstElementChild;
  const room = trackRoom(host);
  const title = createTitle(host, { categories: () => categories, openId: () => openId, onChoose: (id) => open(id) });

  const categoryOf = (id) => categories.find((category) => category.id === id);
  const pillOf = (id) => [...bar.children].find((pill) => pill.dataset.floatingPanel === id);
  const body = () => panel.lastElementChild;

  // Measure the words without hiding a focused title or its popup. The
  // allocated width of the category row is independent of its contents.
  function fit() {
    if (host.hidden) return;
    bar.removeAttribute("data-compact");
    const compact = bar.scrollWidth > bar.clientWidth;
    bar.toggleAttribute("data-compact", compact);
    if (!compact && host.hasAttribute("data-compact")) {
      const focused = title.focused();
      title.close();
      if (focused) pillOf(openId)?.focus({ preventScroll: true });
    }
    host.toggleAttribute("data-compact", compact);
  }
  const sizing = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : null;
  sizing?.observe(bar);

  function paintBar() {
    patchList(bar, categories, {
      keyOf: ({ id }) => id,
      render: (category) => floatingPillHtml(category, { regionId, open: category.id === openId }),
    });
    host.toggleAttribute("data-open", openId !== null);
    toggle.setAttribute("aria-expanded", String(openId !== null));
    clip.inert = openId === null;
  }

  function paintOpenPanel() {
    const category = categoryOf(openId);
    panel.setAttribute("aria-label", category.label);
    title.paint(category);
    paintPanel(body(), openId);
  }

  function freshBody() {
    const next = body().cloneNode(false);
    body().replaceWith(next);
    return next;
  }

  function open(id) {
    if (disposed || id === openId || !categoryOf(id)) return;
    const switching = openId !== null;
    openId = id;
    room.measure();
    const show = () => { freshBody(); paintOpenPanel(); };
    if (switching) {
      resizeWith(panel, show);
      fadeIn(body());
    } else show();
    paintBar();
    onOpenChange(id);
  }

  /** Answers whether there was a panel to close. */
  function close() {
    if (openId === null) return false;
    const previousId = openId;
    const heldFocus = clip.contains(host.ownerDocument.activeElement) || title.focused();
    openId = null;
    title.close();
    paintBar();
    if (heldFocus) (pillOf(previousId) ?? bar.firstElementChild)?.focus({ preventScroll: true });
    onOpenChange(null);
    return true;
  }

  const onClick = (event) => {
    if (event.target.closest("[data-floating-panels-toggle]")) {
      if (!close()) open(categories[0]?.id);
      return;
    }
    const id = event.target.closest("[data-floating-panel]")?.dataset.floatingPanel;
    if (!id) return;
    if (id === openId) close();
    else open(id);
  };
  // A press here must not take the caret, or the phone keyboard, from a reply.
  const onPress = (event) => {
    const writing = host.ownerDocument.activeElement;
    if (event.target.closest("button") && writing?.matches(WRITING) && !host.contains(writing)) event.preventDefault();
  };
  host.addEventListener("click", onClick);
  host.addEventListener("mousedown", onPress);
  const stopEscape = watchEscape(host, close);

  return {
    sync(next) {
      if (disposed) return;
      categories = next;
      if (openId !== null && !categoryOf(openId)) close();
      host.hidden = !categories.length;
      paintBar();
      fit();
      if (openId !== null) resizeWith(panel, paintOpenPanel);
    },
    open,
    close: () => void close(),
    openId: () => openId,
    dispose() {
      if (disposed) return;
      disposed = true;
      stopEscape();
      sizing?.disconnect();
      room.dispose();
      title.dispose();
      host.removeEventListener("click", onClick);
      host.removeEventListener("mousedown", onPress);
      host.replaceChildren();
    },
  };
}
