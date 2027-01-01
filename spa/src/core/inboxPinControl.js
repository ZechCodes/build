// One control for a chat bar or the full task page's More menu. A cache
// repaint, a pending choice and a change of device support all sync it in place.
import { el, setAttr } from "../dom.js";
import { readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { ICON_INBOX_PIN } from "./icons.js";
import { canPinInboxItem, onInboxPinChanged, setInboxPin, shownInboxPin } from "./inboxPin.js";

export function followInboxPin(deviceId, redraw) {
  void readDeviceMethodSupport(deviceId);
  return onInboxPinChanged((place) => {
    if (place.deviceId === deviceId) redraw();
  });
}

/** A button immediately before the bell. Keep the button under a press or
 * keyboard focus as its state changes. */
export function syncInboxPinButton(host, place, record) {
  let button = host.querySelector("[data-inbox-pin]");
  if (!place || !canPinInboxItem(place)) {
    button?.remove();
    return;
  }
  if (!button) {
    button = el(`<button type="button" class="iconbtn" data-inbox-pin>${ICON_INBOX_PIN}</button>`);
    host.prepend(button);
  }
  const pinned = shownInboxPin(place, record);
  const label = pinned ? "Unpin from Inbox" : "Pin to Inbox";
  setAttr(button, "aria-pressed", pinned);
  setAttr(button, "aria-label", label);
  setAttr(button, "title", label);
  button.onclick = () => void setInboxPin(place, !pinned);
}

/** A task chat uses the same button as an agent chat. The page puts the
 * action in More. Keep the menu id stable to retain focus on a changed row. */
export function createTaskInboxPin(host, deviceId, redraw) {
  const bar = host.querySelector("[data-task-chat-actions] .task-meta-actions");
  const place = (task) => ({ deviceId, taskId: task.id, projectId: task.project_id, number: task.number });
  return {
    update(task) {
      if (bar) return syncInboxPinButton(bar, place(task), task);
      if (!canPinInboxItem({ deviceId })) return null;
      const pinned = shownInboxPin(place(task), task);
      return { id: "inbox-pin", label: pinned ? "Unpin" : "Pin", iconHtml: ICON_INBOX_PIN };
    },
    toggle(task) {
      const target = place(task);
      void setInboxPin(target, !shownInboxPin(target, task));
    },
    dispose: followInboxPin(deviceId, redraw),
  };
}
