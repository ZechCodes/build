// What a shade covers (core/mismatchShade.js): all of its side but the nav,
// which stays sharp and usable above it (#532), and the voice and connection controls.
//
// `inert` cannot be undone on a child. So a part of the side that holds either
// is not made inert itself, only what stands beside it there. The nav's
// height changes with the layout and what it says, so it is measured, and
// styles/mismatchShade.css starts the shade there.

import { GREYED } from "./focusedSide.js";

const SHADE_TOP = "--shade-top";

function sort(node, spared, inert) {
  if (node.matches(spared)) return;
  if (!node.querySelector(spared)) inert.add(node);
  else for (const child of node.children) sort(child, spared, inert);
}

const isShown = (node) => node.checkVisibility?.({ visibilityProperty: true }) !== false;

/** `nav` selects the host's navs, of which one shows at a time, and `spared`
 *  everything that stays usable, the navs among it. `onLostFocus()`
 *  when something drawn under a standing shade is covered with focus on it. */
export function createShadeCover(host, shade, { nav, spared, onLostFocus }) {
  let standing = new Set();
  let navs = [];

  function settle(next) {
    for (const node of standing) if (!next.has(node)) node.removeAttribute("inert");
    for (const node of next) node.toggleAttribute("inert", true);
    standing = next;
  }

  /** Cover the side as it is now. Says whether that took focus from it. */
  function apply() {
    const next = new Set();
    for (const part of host.children) if (part !== shade) sort(part, spared, next);
    // What was already inert is someone else's to give back.
    for (const node of next) if (node.hasAttribute("inert") && !standing.has(node)) next.delete(node);
    const held = [...next].some((node) => node.contains(document.activeElement));
    if (held) document.activeElement.blur();
    settle(next);
    return held;
  }

  function place() {
    const shown = navs.find(isShown);
    const top = shown ? shown.getBoundingClientRect().bottom - host.getBoundingClientRect().top : 0;
    shade.style.setProperty(SHADE_TOP, `${Math.max(0, top)}px`);
  }

  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);

  /** Follow the navs that stand now. A redrawn head is another element. */
  function followNavs() {
    const found = [...host.querySelectorAll(nav)];
    if (found.length === navs.length && found.every((node, at) => node === navs[at])) return;
    sizes?.disconnect();
    navs = found;
    for (const node of navs) sizes?.observe(node);
    place();
  }

  // Heads are redrawn, and rows arrive, while the shade stands. A redraw may
  // also take `inert` off an element it does not know was covered.
  const changes = new MutationObserver(() => {
    followNavs();
    if (apply()) onLostFocus();
  });

  return {
    cover() {
      host.toggleAttribute(GREYED, true);
      followNavs();
      changes.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert"] });
      return apply();
    },
    lift() {
      changes.disconnect();
      sizes?.disconnect();
      navs = [];
      host.removeAttribute(GREYED);
      settle(new Set());
    },
  };
}
