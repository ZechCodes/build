// What a shade covers (core/mismatchShade.js): all of its side but the controls
// marked `data-over-shade`, which stay usable over it, such as the running
// voice session's Mute and Stop (#1967).
//
// `inert` cannot be undone on a child. So a part of the side that holds such a
// control is not made inert itself, only what stands beside the control in it.
// styles/mismatchShade.css raises that part, `data-shade-way`, over the shade.

import { OVER_SHADE } from "./focusedSide.js";

const WAY = "data-shade-way";
const nothing = () => ({ inert: new Set(), [WAY]: new Set() });

function sort(node, into) {
  if (node.matches(OVER_SHADE)) return;
  const way = node.querySelector(OVER_SHADE);
  into[way ? WAY : "inert"].add(node);
  if (way) for (const child of node.children) sort(child, into);
}

/** `onLostFocus()` when a control that stayed usable is covered with focus on it. */
export function createShadeCover(host, shade, onLostFocus) {
  let standing = nothing();

  function settle(next) {
    for (const attribute of Object.keys(next)) {
      for (const node of standing[attribute]) if (!next[attribute].has(node)) node.removeAttribute(attribute);
      for (const node of next[attribute]) node.toggleAttribute(attribute, true);
    }
    standing = next;
  }

  /** Cover the side as it is now. Says whether that took focus from it. */
  function apply() {
    const next = nothing();
    for (const part of host.children) if (part !== shade) sort(part, next);
    for (const node of next.inert) if (node.hasAttribute("inert") && !standing.inert.has(node)) next.inert.delete(node);
    const held = [...next.inert].some((node) => node.contains(document.activeElement));
    if (held) document.activeElement.blur();
    settle(next);
    return held;
  }

  // Voice starts and stops, and the toolbar is redrawn, while the shade stands.
  const changes = new MutationObserver(() => { if (apply()) onLostFocus(); });

  return {
    cover() {
      changes.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: [OVER_SHADE.slice(1, -1)] });
      return apply();
    },
    lift() {
      changes.disconnect();
      settle(nothing());
    },
  };
}
