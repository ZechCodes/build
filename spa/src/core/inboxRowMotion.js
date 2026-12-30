// One batch per cache paint. patchList owns all live rows, including moves
// between containers. Only the old, unkeyed pictures belong to motion.
import { createInboxMotion } from "./inboxMotion.js";
import { motionTiming } from "./motionTokens.js";
import { EXITING_ATTRIBUTE, patchList } from "./patchList.js";

function picture(row) {
  const copy = row.cloneNode(true);
  copy.className = "conversation-snapshot";
  copy.removeAttribute("data-key");
  copy.removeAttribute("data-actions-shown");
  copy.setAttribute(EXITING_ATTRIBUTE, "");
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  copy.querySelector("[data-row-actions]")?.remove();
  copy.querySelector("[data-conversation-key]").removeAttribute("data-conversation-key");
  copy.querySelector("[data-pill-key]")?.removeAttribute("data-pill-key");
  for (const element of [copy, ...copy.querySelectorAll("[id]")]) element.removeAttribute("id");
  row.before(copy);
  return copy;
}

// Only expanded rows have elements. Transferring one keeps its focus, press
// target and action strip attached, whichever section paints first.
function transfersFor(frame, model, leaving) {
  const transfers = new Map();
  for (const id of model.expanded) {
    const rows = model.groups[id] || [];
    rows.forEach(({ key }, index) => {
      const prior = frame.rows.get(key);
      if (!prior) return;
      if (prior.group !== id || (leaving.has(key) && reversed(frame.rows, prior, rows, index))) {
        transfers.set(key, prior.element);
      }
    });
  }
  return transfers;
}

// When neighbours swap twice the two possible minimum edits are tied.
// Prefer the row already travelling back to its old slot. Merely inserting
// or deleting neighbours never reverses their relative order.
function reversed(previous, prior, rows, index) {
  const before = previous.get(rows[index - 1]?.key);
  const after = previous.get(rows[index + 1]?.key);
  const crossed = (left, right) => left && right && left.group === right.group && left.index > right.index;
  return crossed(before, prior) || crossed(prior, after);
}

// A returning batch can share one gap between stationary rows. Index that
// gap once per affected container, before removing any of its pictures.
function returningPictures(arrivals, leaving) {
  const places = new Map();
  const returning = new Map();
  for (const row of arrivals) {
    const copies = leaving.get(row.dataset.key);
    if (!copies) continue;
    const container = row.parentElement;
    if (!places.has(row)) {
      let previous = container;
      for (const child of container.children) {
        if (arrivals.has(child) || child.hasAttribute(EXITING_ATTRIBUTE)) places.set(child, previous);
        else previous = child;
      }
    }
    const old = copies.find(copy => places.get(copy) === places.get(row));
    if (old) returning.set(row, old);
  }
  return returning;
}

const height = element => element.getBoundingClientRect().height;

export function createInboxRowMotion(frame) {
  const motion = createInboxMotion();
  const running = new Map();
  let pressing = false;
  let restorePlace;
  const resized = () => {
    restorePlace?.();
    frame.reveal.repositionMenu();
  };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resized) : null;

  function press(held) {
    pressing = held;
    for (const { animation } of running.values()) {
      if (held) animation.pause();
      else animation.play();
    }
  }

  function finish(element, animation) {
    const run = running.get(element);
    if (!run || (animation && animation !== run.animation)) return;
    running.delete(element);
    observer?.unobserve(element);
    run.animation.cancel();
    run.afterwards?.();
    if (!running.size) {
      resized();
      restorePlace = null;
      frame.jump.sync();
    }
  }

  function start({ element, from, to, afterwards, key }, timing) {
    const animation = from !== to && motion.resize(element, from, to, timing, () => finish(element, animation));
    if (!animation) return afterwards?.();
    running.set(element, { animation, afterwards, key });
    observer?.observe(element);
    if (pressing) animation.pause();
  }

  function settle() {
    restorePlace = null;
    motion.settle();
  }

  function begin(model, changedView) {
    restorePlace = null;
    if (changedView) {
      settle();
      return {};
    }
    const timing = typeof frame.scroll.animate === "function" ? motionTiming("panel", frame.scroll.ownerDocument) : { duration: 0 };
    if (!timing.duration) settle();

    // Read all interrupted heights before the first write. An identical
    // redraw leaves every animation and its clock alone.
    const sizes = new Map();
    const leaving = new Map();
    for (const [element, run] of running) {
      sizes.set(element, height(element));
      if (run.key) {
        if (!leaving.has(run.key)) leaving.set(run.key, []);
        leaving.get(run.key).push(element);
      }
    }
    const transfers = transfersFor(frame, model, leaving);
    if (!timing.duration) return { hooks: { transfers } };
    const changes = [];
    const arrivals = new Set();
    const moved = new Set();

    function onExit(row) {
      if (!row.matches(".conversation-row")) return;
      const key = row.dataset.key;
      moved.add(row);
      const copy = picture(row);
      finish(row);
      changes.push({ element: copy, key, from: sizes.get(row), to: 0, afterwards: () => copy.remove() });
    }

    function onEnter(row) {
      if (row.matches(".conversation-row")) arrivals.add(row);
    }

    function arrive(row, old) {
      row.querySelector("[data-pill-key]")?.resetMotion?.();
      if (old) finish(old);
      changes.push({ element: row, from: sizes.get(old) ?? 0 });
    }

    // Change an empty hint's height in step with its first or last row.
    function visibility(element, show, done) {
      const wasShown = !element.hidden && !element.inert;
      if (wasShown === show) return;
      finish(element);
      element.hidden = false;
      element.inert = !show;
      const afterwards = () => {
        element.hidden = !show;
        element.inert = false;
        done?.();
      };
      const from = sizes.get(element) ?? (show ? 0 : undefined);
      changes.push({ element, from, to: show ? undefined : 0, afterwards });
    }

    // A type filter may drop a project altogether with its last match.
    // Its heading and fold leave together, outside the live list of groups.
    function retire(section, remove) {
      if (!section.matches("[data-inbox-project]") || section.querySelector(".conversation-fold").inert) return false;
      patchList(section.querySelector(".conversation-rows"), [], { transfers, onExit });
      visibility(section, false, remove);
      return true;
    }

    function play(restore) {
      const returning = returningPictures(arrivals, leaving);
      for (const row of arrivals) arrive(row, returning.get(row));
      // Read natural sizes together, after every group has its new contents.
      for (const change of changes) {
        change.from ??= height(change.element);
        change.to ??= height(change.element);
      }
      for (const change of changes) start(change, timing);
      if (running.size) restorePlace = () => restore(moved);
      return moved;
    }

    return { hooks: { transfers, onEnter, onExit, onMove(row) { onExit(row); onEnter(row); } }, visibility, retire, play };
  }

  return { begin, press, settle };
}
