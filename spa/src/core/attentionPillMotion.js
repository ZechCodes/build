// A keyed pill is a local paint boundary. The Inbox patches its children, but
// some lists replace a row outright. Hand a replacement the previous paint
// only within that same redraw, never across a visit to another view.
import { motionTiming } from "./motionTokens.js";

const removed = new Map();
const visible = new WeakSet();
const rows = new WeakMap();
let observer;

function observe(row, pill) {
  observer ??= new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) visible.add(target);
      else visible.delete(target);
    }
  });
  if (!rows.has(row)) {
    rows.set(row, new Set());
    observer.observe(row);
  }
  rows.get(row).add(pill);
}

function forget(row, pill) {
  const pills = rows.get(row);
  pills.delete(pill);
  if (pills.size) return;
  rows.delete(row);
  observer.unobserve(row);
}

function onScreen(row) {
  if (document.hidden || row.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false || row.closest("[inert]")) return false;
  const { top, left, right, bottom } = row.getBoundingClientRect();
  return top < innerHeight && bottom > 0 && left < innerWidth && right > 0;
}

function shape(pill) {
  const style = getComputedStyle(pill);
  const { backgroundColor, color, opacity, width } = style;
  const frame = { backgroundColor, color, opacity, width };
  // An inline pill can own its gap. Both the gap and the padding (which
  // sets a floor on border-box width) must reach zero before it leaves.
  if (style.getPropertyValue("--pill-gap")) {
    frame.marginInlineStart = style.marginInlineStart;
    frame.paddingInline = style.paddingInline;
  }
  return frame;
}

function faceOf(pill) {
  return { text: pill.dataset.face, classes: pill.className, parts: Array.from(pill.children, part => part.textContent) };
}

// Measure the previous face in today's font, theme and row. Never measure a
// resting row on mount, on scroll, or on an unchanged paint.
function previousFace(pill, face) {
  const copy = document.createElement("attention-pill");
  copy.className = face.classes;
  copy.setAttribute("aria-hidden", "true");
  for (const text of face.parts) {
    const span = document.createElement("span");
    span.textContent = text;
    copy.append(span);
  }
  pill.after(copy);
  return copy;
}

const closed = (shape) => ({
  ...shape, width: "0px", opacity: 0,
  ...(shape.marginInlineStart && { marginInlineStart: "0px", paddingInline: "0px" }),
});

// Move an in-flight animation onto the replacement nodes without changing
// its clock. This also lets us sample a partially painted face on reversal.
function play(element, frames, timing, exiting) {
  const effects = frames.map(({ index, keyframes }) => ({
    index, animation: (index == null ? element : element.children[index]).animate(keyframes, { ...timing, fill: "both" }),
  }));
  const resize = effects[0].animation;
  const motion = {
    cancel() {
      resize.onfinish = null;
      for (const { animation } of effects) animation.cancel();
      if (exiting) element.remove();
      motion.done = true;
    },
    onto(node) {
      if (exiting) {
        if (node.nextSibling !== element) node.after(element);
        return element;
      }
      for (const { animation, index } of effects) {
        animation.effect.target = index == null ? node : node.children[index];
      }
      return node;
    },
  };
  resize.onfinish = motion.cancel;
  return motion;
}

// The slots are centred as a pair. Preserve the position of a surviving
// glyph relative to that centre as the other half appears or disappears.
function offset(part) {
  const host = part.parentElement.getBoundingClientRect();
  return part.getBoundingClientRect().left - host.left - host.width / 2;
}

function partFrames(pill, old) {
  return Array.from(pill.children).flatMap((part, index) => {
    if (!part.textContent) return [];
    const before = old?.children[index];
    const unchanged = before?.textContent === part.textContent;
    const opacity = unchanged ? getComputedStyle(before).opacity : 0;
    const translate = unchanged ? `${offset(before) - offset(part)}px` : (index ? "3px" : "-3px");
    return [{ index, keyframes: [{ opacity, translate }, { opacity: 1, translate: "0px" }] }];
  });
}

function travel(pill, prior, next, timing) {
  const old = prior.face.text ? previousFace(pill, prior.face) : null;
  const source = prior.motion?.onto(old || pill) || old;
  const from = source && shape(source);
  const parts = partFrames(pill, source);
  prior.motion?.cancel();
  if (!next.text) return play(old, [{ keyframes: [from, closed(from)] }], timing, true);
  old?.remove();
  const to = shape(pill);
  return play(pill, [{ keyframes: [from || closed(to), to] }, ...parts], timing, false);
}

function paint(pill, state) {
  if (state.motion?.done) state.motion = null;
  const next = faceOf(pill);
  if (state.face.text === next.text) {
    state.motion?.onto(pill);
    return;
  }
  const timing = motionTiming("panel");
  if (state.face.text != null && state.visible && timing.duration && onScreen(pill.row)) {
    state.motion = travel(pill, state, next, timing);
  } else {
    state.motion?.cancel();
    state.motion = null;
  }
  state.face = next;
}

// Settle a synchronous redraw together, after both the attributes and the
// children have been patched, regardless of insertion/removal order.
const pending = new Set();
function flush() {
  for (const pill of pending) {
    if (pill.isConnected && pill.dataset.pillKey) pill.sync();
  }
  pending.clear();
  for (const state of removed.values()) state.motion?.cancel();
  removed.clear();
}

function schedule(pill) {
  if (!pending.size) queueMicrotask(flush);
  pending.add(pill);
}

// The element is inert in markup-only renderers and in unit tests without
// layout. Its light DOM is always the final, accessible presentation.
if (globalThis.IntersectionObserver && globalThis.customElements && !customElements.get("attention-pill")) {
  customElements.define("attention-pill", class extends HTMLElement {
    static observedAttributes = ["data-face", "data-pill-key"];

    connectedCallback() {
      if (!this.dataset.pillKey || !this.isConnected) return;
      this.row = this.closest("button, a, [role=tab], [data-subtasks-head], [data-task], [data-subtask-row]") || this.parentElement;
      observe(this.row, this);
      schedule(this);
    }

    connectedMoveCallback() {}

    disconnectedCallback() {
      if (!this.row) return;
      forget(this.row, this);
      if (!this.state) return;
      this.state.visible = visible.has(this.row);
      removed.set(this.key, this.state);
      schedule(this);
      this.state = null;
    }

    attributeChangedCallback() {
      if (!this.isConnected) return;
      if (!this.row) this.connectedCallback();
      else schedule(this);
    }

    // A moving row leaves its previous face in a separate, inert snapshot.
    // The live pill must show the newly patched face from its first frame.
    resetMotion() {
      this.state?.motion?.cancel();
      this.key = this.dataset.pillKey;
      removed.get(this.key)?.motion?.cancel();
      removed.delete(this.key);
      this.state = { face: faceOf(this) };
    }

    sync() {
      const key = this.closest(".inbox-jump") ? `jump:${this.dataset.pillKey}` : this.dataset.pillKey;
      if (key !== this.key) {
        this.state?.motion?.cancel();
        this.state = null;
      }
      this.key = key;
      if (this.state) this.state.visible = visible.has(this.row);
      else this.state = removed.get(key);
      if (this.state) {
        removed.delete(key);
        paint(this, this.state);
      } else this.state = { face: faceOf(this) };
    }
  });
}
