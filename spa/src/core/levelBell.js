// The notification bell in a head: what a task or an agent brings to the
// reader, shown and set in one place (#575). A task's page, a task's chat and
// an agent's chat all wear this one. A device that keeps no levels has the
// watch eye here instead.
import { setHidden } from "../dom.js";
import { LEVEL_COPY, LEVEL_ICONS, levelMenuGroup, levelOfOptionId } from "./attentionLevel.js";
import { keepSplitMenu } from "./keptSplitMenu.js";
import { menuButtonMarkup } from "./splitButton.js";
import { WATCH_BUTTON_SELECTOR, syncWatchButton, watchButtonHtml } from "./watchToggle.js";

function levelMenu(level) {
  const label = `Notify me about: ${LEVEL_COPY[level].label}`;
  return menuButtonMarkup(label, [levelMenuGroup(level)], { title: label, iconHtml: LEVEL_ICONS[level] });
}

/** The bell's place, with the eye before it where the head already has a watch
 *  to draw. */
export const levelBellHtml = (watch = null) =>
  `${watch ? watchButtonHtml(watch) : ""}<div data-level-menu hidden></div>`;

/**
 * Bring `host`'s bell to life. `onPick(level)` takes the reader's choice and
 * `placement` is the menu's (core/splitButton.js).
 *
 * `update(level, watch)` draws a level; null for a device that keeps none; or
 * undefined until the cache has said which kind the device is, when neither
 * control shows. `watch` is the eye's state, null for no eye at all. A head
 * that writes its own eye leaves it out.
 */
export function mountLevelBell(host, { onPick, onWatch, placement }) {
  const slot = host.querySelector("[data-level-menu]");
  let eye = host.querySelector(WATCH_BUTTON_SELECTOR);
  let menu = null;

  const standEye = (watch) => {
    if (!eye) {
      slot.insertAdjacentHTML("beforebegin", watchButtonHtml(watch));
      eye = slot.previousElementSibling;
      eye.onclick = onWatch;
    }
    syncWatchButton(eye, watch);
  };
  const paintEye = (level, watch) => {
    const wanted = level === null && watch !== null;
    if (wanted && watch) standEye(watch);
    if (eye) setHidden(eye, !wanted);
  };

  return {
    host,
    update(level, watch) {
      paintEye(level, watch);
      setHidden(slot, !level);
      // Until the cache answers, a bar can keep the bell's place (styles/chatHead.css).
      slot.toggleAttribute("data-level-unread", level === undefined);
      if (!level) return;
      if (menu) { menu.update(levelMenu(level)); return; }
      slot.innerHTML = levelMenu(level);
      menu = keepSplitMenu(slot, "data-level-bell", (optionId) => onPick(levelOfOptionId(optionId)), placement);
    },
    reposition: () => menu?.reposition(),
    close: () => menu?.close(),
  };
}
