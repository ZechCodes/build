// Which alerts are drawn on the page now. Every renderer that shows an alert's
// words marks the element that holds just those with the alert's ID. A title or
// button in sight never counts for them, and nothing else has to know where
// alerts can show, or when they are folded away.
import { setAttribute } from "./domPatch.js";
import { EXITING_ATTRIBUTE } from "./patchList.js";
import { esc } from "./text.js";

const DRAWS = "data-draws-alert";
/** A part that is put away, on its way out, or whose words are cut short. */
const PUT_AWAY = `[hidden], [inert], [${EXITING_ATTRIBUTE}], .thread-arrival-folded`;

/** The mark for an element whose markup holds the words of `alert`, if it has one. */
export const drawsAlert = (alert) => alert ? ` ${DRAWS}="${esc(alert.id)}"` : "";

export const markDrawn = (element, alert) => setAttribute(element, DRAWS, alert.id);

const clips = (element) => /auto|scroll|hidden|clip/u.test(getComputedStyle(element).overflow);

const within = (box, frame) => ({ top: Math.max(box.top, frame.top), bottom: Math.min(box.bottom, frame.bottom),
  left: Math.max(box.left, frame.left), right: Math.min(box.right, frame.right) });

/** Whether any of it is left in the window, and in what scrolls or cuts it. */
function inSight(element) {
  let box = within(element.getBoundingClientRect(), { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth });
  for (let around = element.parentElement; around && around !== document.body; around = around.parentElement) {
    if (clips(around)) box = within(box, around.getBoundingClientRect());
  }
  return box.top < box.bottom && box.left < box.right;
}

const seen = (element) => !element.closest(PUT_AWAY)
  && (element.checkVisibility?.({ visibilityProperty: true }) ?? true) && inSight(element);

/** The IDs of the alerts whose words the user can see somewhere in `root`, from
 * one look at the page however many alerts are asked about. */
export const alertsDrawnIn = (root) =>
  new Set([...(root?.querySelectorAll(`[${DRAWS}]`) ?? [])].filter(seen).map((element) => element.getAttribute(DRAWS)));
