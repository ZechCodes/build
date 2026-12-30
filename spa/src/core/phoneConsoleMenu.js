import { ICON_TERMINAL } from "./icons.js";
import { claimSurface, releaseSurface } from "./openSurface.js";
import { retainMarkup } from "./retainedMarkup.js";
import { esc } from "./text.js";

const actions = {
  select: ".console-tab-name",
  close: "[data-close]",
  new: ".console-new",
  grow: ".console-grow",
  toggle: "#console-toggle",
};
const sourcePicker = ".console-source";

function rowHtml(tab) {
  const key = esc(tab.dataset.key);
  const node = tab.querySelector(actions.select);
  const name = esc(node.dataset.menuName || node.textContent);
  const selected = tab.classList.contains("active");
  return `<div class="phone-console-row" data-patch-key="${key}">
    <button type="button" data-console-action="select" data-tab-key="${key}"${selected ? ' aria-current="true"' : ""}>${name}${selected ? '<span aria-hidden="true">✓</span>' : ""}</button>
    <button type="button" data-console-action="close" data-tab-key="${key}" aria-label="Close ${name}">×</button>
  </div>`;
}

function sourceHtml(picker) {
  if (!picker) return "";
  const options = [...picker.options].map(option =>
    `<option value="${esc(option.value)}"${option.selected ? " selected" : ""}>${esc(option.text)}</option>`);
  return `<label class="phone-console-source">Terminal source<select${picker.disabled ? " disabled" : ""}>${options.join("")}</select></label>`;
}

function commandHtml(head, action, label) {
  const control = head.querySelector(actions[action]);
  if (!control || control.hidden) return "";
  return `<button type="button" data-console-action="${action}" data-patch-key="${action}"${control.disabled ? " disabled" : ""}>${esc(label ?? control.title)}</button>`;
}

/** The inline head remains in place and keeps its intrinsic width. The menu
 * mirrors the currently painted tabs and invokes the same console actions. */
export function mountPhoneConsoleMenu(bar, region) {
  const overflow = document.createElement("div");
  overflow.className = "phone-console-overflow";
  overflow.hidden = true;
  overflow.innerHTML = `<button type="button" class="phone-console-count" aria-controls="phone-console-menu" aria-expanded="false">${ICON_TERMINAL}<span></span></button>
    <section id="phone-console-menu" role="group" aria-label="Consoles" hidden></section>`;
  bar.prepend(overflow);
  const trigger = overflow.firstElementChild;
  const count = trigger.querySelector("span");
  const menu = overflow.lastElementChild;
  const paint = retainMarkup(menu);
  let head;
  let tabs = [];
  let panelFace = null;
  const surface = { element: () => menu, close: () => close() };

  function close(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    releaseSurface(surface);
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function syncPanel() {
    const hidden = Boolean(panelFace && region.dataset.size !== "full");
    if (hidden) {
      const focused = bar.ownerDocument.activeElement;
      if (head?.contains(focused) || overflow.contains(focused)) panelFace.focus({ preventScroll: true });
      close();
    }
    bar.toggleAttribute("data-console-controls-hidden", hidden);
  }

  function setPanelFace(face) {
    panelFace = face;
    syncPanel();
  }

  function fit() {
    const folded = Boolean(head && region.clientWidth && head.getBoundingClientRect().width > region.clientWidth);
    const focused = document.activeElement;
    bar.toggleAttribute("data-consoles-folded", folded);
    overflow.hidden = !folded;
    if (folded && head.contains(focused)) trigger.focus({ preventScroll: true });
    if (!folded) {
      close();
      if (overflow.contains(focused)) head?.querySelector(actions.toggle)?.focus({ preventScroll: true });
    }
  }

  function render() {
    fit();
    if (menu.hidden) return;
    const wasFocused = menu.contains(document.activeElement) && document.activeElement;
    const toggleText = head.querySelector(actions.toggle)?.title.replace(" (`)", "");
    paint(tabs.map(rowHtml).join("") + sourceHtml(head.querySelector(sourcePicker)) + commandHtml(head, "new", "New console")
      + commandHtml(head, "toggle", toggleText) + commandHtml(head, "grow"));
    if (wasFocused && !wasFocused.isConnected) menu.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
  }

  function syncTabs() {
    tabs = head ? [...head.querySelectorAll(".console-tab:not([hidden])")] : [];
    count.textContent = tabs.length;
    trigger.setAttribute("aria-label", `Consoles (${tabs.length})`);
    render();
  }

  const size = globalThis.ResizeObserver ? new ResizeObserver(fit) : null;
  size?.observe(region);
  const changes = new MutationObserver(syncTabs);
  function syncHead() {
    const next = region.querySelector(".console-head");
    if (next === head) { syncTabs(); return; }
    close();
    changes.disconnect();
    if (head) size?.unobserve(head);
    head = next;
    if (head) {
      changes.observe(head, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["hidden", "class", "disabled", "aria-expanded", "title"] });
      size?.observe(head);
    }
    syncTabs();
  }
  const children = new MutationObserver(() => {
    syncPanel();
    syncHead();
  });
  children.observe(region, { childList: true, attributes: true, attributeFilter: ["data-size"] });
  syncHead();

  trigger.onclick = () => {
    if (!menu.hidden) { close(true); return; }
    claimSurface(surface);
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    render();
    (menu.querySelector('[aria-current="true"]') || menu.querySelector("button:not(:disabled)"))?.focus({ preventScroll: true });
  };
  menu.onclick = event => {
    const command = event.target.closest("[data-console-action]");
    if (!command) return;
    const { consoleAction, tabKey } = command.dataset;
    const tab = tabKey ? tabs.find(tab => tab.dataset.key === tabKey) : head;
    if (consoleAction !== "close") close(true);
    tab?.querySelector(actions[consoleAction])?.click();
  };
  menu.onchange = event => {
    const picker = head?.querySelector(sourcePicker);
    if (!picker) return;
    picker.value = event.target.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const listeners = new AbortController();
  const options = { signal: listeners.signal, capture: true };
  document.addEventListener("pointerdown", event => {
    if (!overflow.contains(event.target)) close();
  }, options);
  document.addEventListener("keydown", event => {
    if (menu.hidden || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  }, options);

  function dispose() {
    close();
    size?.disconnect();
    changes.disconnect();
    children.disconnect();
    listeners.abort();
    delete bar.dataset.consolesFolded;
    delete bar.dataset.consoleControlsHidden;
    overflow.remove();
  }

  return { setPanelFace, dispose };
}
