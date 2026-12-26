// A button that names where the reader stands, and the list of links it opens
// to stand somewhere else. The settings pages use it for whose settings they
// show and for the page of a project.
import { go } from "../app.js";
import { MENU_MOVES } from "../core/popupMenu.js";
import { routeFromHash } from "../core/router.js";
import { esc } from "../core/text.js";

const OPENING_KEYS = ["ArrowDown", "ArrowUp"];

/** The button and the empty list. `attributes` mark the list for the page's own click handling. */
export const linkMenuHtml = ({ buttonId, listId, label, attributes = "" }) =>
  `<button type="button" class="select-face" id="${esc(buttonId)}" aria-expanded="false" aria-controls="${esc(listId)}"></button>
    <nav id="${esc(listId)}" aria-label="${esc(label)}" ${attributes} hidden></nav>`;

/**
 * Wire the markup of `linkMenuHtml` in `host`. The caller paints `button` and
 * `list`, and hands `choose` the link a plain press took; `follow(route,
 * options)` takes the reader there.
 */
export function mountLinkMenu(host, { follow = go } = {}) {
  const button = host.querySelector("button");
  const list = host.querySelector("nav");
  const links = () => [...list.querySelectorAll("a")];

  const setOpen = (open) => {
    list.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  const closeToButton = () => {
    setOpen(false);
    button.focus({ preventScroll: true });
  };
  const enterList = () => {
    setOpen(true);
    (list.querySelector("[aria-current]") ?? links()[0]).focus();
  };
  const moveWithin = (key) => {
    const each = links();
    each[MENU_MOVES[key](each.indexOf(document.activeElement), each.length)].focus();
  };
  const keyAction = (key) => {
    if (key === "Escape") return list.hidden ? null : closeToButton;
    if (document.activeElement === button) return OPENING_KEYS.includes(key) ? enterList : null;
    return Object.hasOwn(MENU_MOVES, key) ? () => moveWithin(key) : null;
  };

  button.onclick = () => setOpen(list.hidden);
  host.onkeydown = (event) => {
    const act = keyAction(event.key);
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  };
  host.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !host.contains(relatedTarget)) setOpen(false);
  });
  const onPress = ({ target }) => { if (!host.contains(target)) setOpen(false); };
  document.addEventListener("pointerdown", onPress, true);

  return {
    button,
    list,
    close: () => setOpen(false),
    /** Back lands on the button: the link itself is out of sight by then. */
    choose(link) {
      closeToButton();
      if (!link.hasAttribute("aria-current")) void follow(routeFromHash(link.hash), { trigger: button });
    },
    stop: () => document.removeEventListener("pointerdown", onPress, true),
  };
}
