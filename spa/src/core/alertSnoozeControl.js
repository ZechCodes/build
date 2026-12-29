// The duration picker and the snoozes that apply to the panel's current alert.
import { createAnchoredMenu } from "./anchoredMenu.js";
import { canSnoozeAlert, snoozeAlert, unsnoozeAlertSource } from "./alertSnooze.js";
import { heldByUser, isOpen } from "./alertModel.js";
import { patchInnerHtml, setAttribute, setProps } from "./domPatch.js";
import { presetUntil, SNOOZE_PRESETS, snoozeLabel } from "./snooze.js";
import { esc } from "./text.js";

const PICKER = "[data-alert-snooze]";
const UNSNOOZE = "[data-alert-unsnooze]";
const menuItems = SNOOZE_PRESETS.map(({ id, label }) => ({ id, label, description: "" }));
const SCOPE = { alert: "alert", agent: "chat", task: "task" };
const labelId = (id, index) => `${id}-snoozed-${index}`;
const availableOn = (deviceId, alert, primary) =>
  isOpen(alert) && heldByUser(alert) && (canSnoozeAlert(deviceId) || (primary && primary.kind !== "alert"));
function attribute(element, name, value) {
  if (value === null) element.removeAttribute(name);
  else setAttribute(element, name, value);
}

const snoozesHtml = (id, snoozes) => snoozes.map((source, index) => {
  const scope = SCOPE[source.kind];
  const detail = source.kind === "alert" ? "" : ` · Entire ${scope}`;
  const explainedBy = labelId(id, index);
  const timing = esc(snoozeLabel({ snooze: source }) + detail);
  const action = index > 0 ? `<button type="button" class="alert-snooze-action" data-alert-unsnooze="${index}" aria-describedby="${explainedBy}">Unsnooze ${scope}</button>` : "";
  return `<div class="alert-snooze-row"><span id="${explainedBy}">${timing}</span>${action}</div>`;
}).join("");

export function mountAlertSnoozeControl(host, { id, deviceId, returnFocus }) {
  const document = host.ownerDocument;
  const button = host.querySelector(PICKER);
  const label = host.querySelector("[data-alert-snooze-label]");
  const chevron = host.querySelector("[data-alert-snooze-chevron]");
  const status = host.querySelector("[data-alert-snooze-status]");
  let alert;
  let sources = [];

  const menu = createAnchoredMenu(document, {
    title: "Snooze alert",
    className: "alert-snooze-menu",
    ownerSelector: PICKER,
    itemsFor: () => menuItems,
    onChoose: (preset) => void snoozeAlert(deviceId, alert.id, presetUntil(preset)),
  });
  button.addEventListener("click", () => {
    const [primary] = sources;
    if (primary) void unsnoozeAlertSource(deviceId, primary);
    else menu.toggle(button);
  });
  button.addEventListener("keydown", (event) => {
    if (!sources.length) menu.onKey(event);
  });
  status.addEventListener("click", (event) => {
    const action = event.target.closest(UNSNOOZE);
    if (action) void unsnoozeAlertSource(deviceId, sources[Number(action.dataset.alertUnsnooze)]);
  });

  function paintButton() {
    const [primary] = sources;
    const available = availableOn(deviceId, alert, primary);
    const picker = available && !primary;
    if (!picker) menu.close();
    setProps(button, { hidden: !available });
    setProps(label, { textContent: primary ? "Unsnooze" : "Snooze" });
    setProps(chevron, { hidden: !picker });
    attribute(button, "aria-label", primary ? `Unsnooze ${SCOPE[primary.kind]}` : null);
    attribute(button, "aria-describedby", primary ? labelId(id, 0) : null);
    attribute(button, "aria-haspopup", picker ? "menu" : null);
    attribute(button, "aria-expanded", picker ? String(menu.owner() === button) : null);
  }

  function restoreFocus(previous) {
    if (previous.isConnected && (previous !== button || !button.hidden)) return;
    if (!button.hidden) button.focus({ preventScroll: true });
    else returnFocus();
  }

  return {
    show(next, snoozes) {
      const focused = document.activeElement;
      const ownedFocus = focused === button || status.contains(focused) || menu.contains(focused);
      if (next.id !== alert?.id) menu.close();
      alert = next;
      sources = snoozes;
      paintButton();
      setProps(status, { hidden: !sources.length });
      patchInnerHtml(status, snoozesHtml(id, sources));
      if (ownedFocus) restoreFocus(focused);
    },
    close() {
      // The menu lives outside the panel and can still have focus as it folds.
      if (menu.contains(document.activeElement)) returnFocus();
      menu.close();
    },
    dispose: menu.dispose,
  };
}
