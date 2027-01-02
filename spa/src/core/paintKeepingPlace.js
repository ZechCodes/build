/** How near the end still counts as reading the end. Absorbs the fractional
 *  scroll heights a zoomed or sub-pixel layout leaves behind. */
const AT_BOTTOM_SLACK_PX = 32;

/** How much of what came before the unread line is left showing above it. A
 *  line landing flush on the top edge reads as the top of the world; a sliver
 *  of the conversation above it reads as the boundary it is. */
const LINE_HEADROOM_PX = 12;

/// How long after the last scroll event a list is still taken to be moving
/// under the reader's finger or a fling, and how long after the last touch or
/// wheel a run of scroll events is still the reader's rather than a paint's.
const SCROLL_SETTLE_MS = 200;
const FLING_MS = 3000;

/// What each scroller knows about the reader moving it. Wired once per
/// scroller by `wireReaderMotion`; a scroller nobody wired is never moving.
const readerMotion = new WeakMap();
const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());

/// Listen for the reader moving `scroller`: a finger on it, a wheel, and the
/// scroll events that follow either. Idempotent. `nested` hears every scroller
/// inside it as well: a scroll event does not bubble.
///
/// On iOS, writing scrollTop during a fling ends the fling and lands the reader
/// where the write said — so a paint that "keeps the reader's place" while they
/// are flinging keeps sending them back to it. The policies below ask here
/// before writing, and write nothing while the list is moving under the reader.
export function wireReaderMotion(scroller, { nested = false } = {}) {
  if (!scroller || readerMotion.has(scroller)) return;
  const state = { touching: false, lastScrollAt: 0, lastInputAt: -Infinity };
  readerMotion.set(scroller, state);
  const passive = { passive: true, capture: nested };
  const input = () => {
    state.lastInputAt = now();
  };
  scroller.addEventListener("touchstart", () => {
    state.touching = true;
    input();
  }, passive);
  for (const type of ["touchend", "touchcancel"]) {
    scroller.addEventListener(type, () => {
      state.touching = false;
      input();
    }, passive);
  }
  scroller.addEventListener("wheel", input, passive);
  scroller.addEventListener("scroll", () => {
    state.lastScrollAt = now();
  }, passive);
}

/// Whether the reader is moving `scroller` right now: a finger on it, or
/// scroll events still arriving shortly after a touch or a wheel.
export function readerIsMoving(scroller) {
  const state = readerMotion.get(scroller);
  if (!state) return false;
  if (state.touching) return true;
  const at = now();
  return at - state.lastScrollAt < SCROLL_SETTLE_MS && at - state.lastInputAt < FLING_MS;
}

// Defer a layout change together with its compensating scroll. Applying
// only the first half during a fling would move the text under the finger.
export function whenReaderSettles(scroller, apply) {
  let timer;
  const attempt = () => {
    if (readerIsMoving(scroller)) timer = setTimeout(attempt, SCROLL_SETTLE_MS);
    else apply();
  };
  attempt();
  return () => clearTimeout(timer);
}

/// Put `scroller` at `top`, unless it is already there. A write that changes
/// nothing is not free: on iOS it ends a fling in progress.
export function writeScrollTop(scroller, top) {
  if (Math.abs(scroller.scrollTop - top) < 1) return;
  scroller.scrollTop = top;
}

/// Run `paint` and report whether it moved anything under `scroller`.
///
/// Asking the DOM is the only honest answer: the paint belongs to the caller,
/// and a poll's repaint that resolved the same conversation writes nothing at
/// all. Observing it costs one observer per tick and tells the difference
/// between a repaint and a tick that merely happened.
export function paintAndSayWhetherAnythingMoved(scroller, paint) {
  if (typeof MutationObserver !== "function") {
    paint();
    return true;
  }
  const observer = new MutationObserver(() => {});
  observer.observe(scroller, { childList: true, subtree: true, attributes: true, characterData: true });
  try {
    paint();
    return observer.takeRecords().length > 0;
  } finally {
    observer.disconnect();
  }
}

/// Whether the reader is standing at the end of `scroller`.
///
/// The one reading of it, so the paint that decides where to land and the panel
/// that decides whether the reader has caught up can never disagree.
export const isAtBottom = (scroller) =>
  !!scroller && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= AT_BOTTOM_SLACK_PX;

export function paintKeepingPlace(scroller, paint, { opening, policy }) {
  if (!scroller) {
    paint();
    return;
  }
  const isOpening = opening(scroller);
  const held = policy.hold(scroller, isOpening);
  const changed = paintAndSayWhetherAnythingMoved(scroller, paint);
  policy.restore(scroller, held, changed);
}

// Match the blocks emitted by markdownBlocks, including nested content and
// table cells. A body's visible child is the fallback for other renderers.
const READING_CONTENT = "p, pre, h1, h2, h3, h4, h5, h6, hr, ul, ol, li, blockquote, .mdtable, table, thead, tbody, tr, th, td";
const READING_BODY = ".task-comment-body, .thread-body, .thread-notice-body";

function readingContents(row) {
  const bodies = [...row.querySelectorAll(READING_BODY)];
  const roots = bodies.length ? bodies : [row];
  const contents = roots.flatMap((body) => {
    const blocks = [...body.querySelectorAll(READING_CONTENT)];
    const fallback = bodies.length ? [...body.querySelectorAll("*"), body] : [];
    return [...new Set([...blocks, ...fallback])];
  });
  const attachments = [...row.querySelectorAll(".thread-attachments img, .thread-attachments video, .thread-attachments figcaption")];
  return [...new Set([...contents, ...attachments])]
    .sort((first, second) => first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
}

function visibleReadingContent(contents, viewport) {
  const visible = contents.filter((node) => intersectsViewport(node, viewport));
  const blocks = visible.filter((node) => node.matches(READING_CONTENT));
  const candidates = blocks.length ? blocks : visible;
  // A long quote/list/table can cover the viewport while the reader is far
  // below its start. Keep the visible inner content rather than that wrapper.
  return candidates.find((node) => !candidates.some((child) => child !== node && node.contains(child)));
}
const readingEntries = (scroller) => [...scroller.querySelectorAll("[data-key]:not(button)")];

/** The visible reading area starts below a header pinned over the content. */
function readingViewport(scroller) {
  const viewport = scroller.getBoundingClientRect();
  const top = [...scroller.querySelectorAll("header")].reduce((edge, header) => {
    const box = header.getBoundingClientRect();
    const pinned = ["sticky", "fixed"].includes(getComputedStyle(header).position);
    return pinned && box.top <= edge && box.bottom > edge ? box.bottom : edge;
  }, viewport.top);
  const panel = scroller.previousElementSibling?.querySelector(".floating-panels-layer");
  const head = scroller.parentElement?.querySelector(":scope > .rail-head");
  const edge = Math.max(top, visibleBottom(panel, top), visibleBottom(head, top));
  return { top: edge, bottom: readingBottom(scroller) };
}

function visibleBottom(element, fallback) {
  const box = element?.getBoundingClientRect();
  return box?.height ? box.bottom : fallback;
}

// The agent composer, including any alert, floats over the transcript.
export function readingBottom(scroller) {
  const bottom = scroller.getBoundingClientRect().bottom;
  const footer = scroller.parentElement?.querySelector(":scope > .rail-footer");
  const box = footer?.getBoundingClientRect();
  return box?.height ? Math.min(bottom, box.top) : bottom;
}

const intersectsViewport = (element, viewport) => {
  const box = element.getBoundingClientRect();
  return box.top < viewport.bottom && box.bottom > viewport.top;
};

/** Keep a visible content node, including one inside a very tall entry.
 *  Buttons with keys are navigation ticks, rather than timeline content. */
function holdReadingAnchor(scroller) {
  const viewport = readingViewport(scroller);
  const row = readingEntries(scroller)
    .find((element) => intersectsViewport(element, viewport));
  if (!row) return null;
  const contents = readingContents(row);
  const element = visibleReadingContent(contents, viewport) || row;
  const top = scroller.getBoundingClientRect().top;
  return {
    row, element, key: row.getAttribute("data-key"), index: contents.indexOf(element), tag: element.tagName,
    offset: element.getBoundingClientRect().top - top,
    rowOffset: row.getBoundingClientRect().top - top,
  };
}

function restoreReadingAnchor(scroller, held) {
  const row = scroller.contains(held.row) ? held.row
    : readingEntries(scroller).find((element) => element.getAttribute("data-key") === held.key);
  if (!row) return;
  const candidate = row.contains(held.element) ? held.element : readingContents(row)[held.index];
  const element = candidate?.tagName === held.tag ? candidate : row;
  const offset = element === row ? held.rowOffset : held.offset;
  const moved = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
  // Native anchoring may already have moved the scroller. Correct only the
  // displacement that remains, rather than adding it to an old scrollTop.
  writeScrollTop(scroller, scroller.scrollTop + moved);
}

// A short reply can follow all the way to the end. For a longer burst
// the same clamp stops at the first unread line, including when layout
// catches up after the initial paint.
// Opening and explicitly jumping to a divider should also work with a
// single short reply. The divider owns just enough extra scroll range
// for this landing. A live arrival uses the natural end instead.
export const chatOpeningTop = (scroller, line) => unreadLineTop(scroller, line, true);

const ACTION_RUN = ":is(.thread-activity-run, .task-chat-actions)";
const FOLDED_BOUNDARY = `${ACTION_RUN} + *, ${ACTION_RUN} + [data-chat-day] + *, :has(~ ${ACTION_RUN})`;

const historySpace = list => parseFloat(list.style.getPropertyValue("--history-space")) || 0;

export function chatStopsShort(scroller) {
  if (!scroller?.clientHeight) return false;
  const line = scroller.querySelector("[data-folded-opening]");
  if (!line) return scroller.scrollHeight === scroller.clientHeight;
  return scroller.scrollHeight - historySpace(line.parentElement) <= scroller.clientHeight;
}

// Measure from the divider to the end of the rows. The phone reserves
// composer clearance in a separate spacer, the desktop in bottom padding.
function foldedTailHeight(scroller, line, scale) {
  const style = getComputedStyle(scroller);
  const clearance = parseFloat(style.scrollPaddingBottom) || 0;
  const padding = Math.max(0, parseFloat(style.paddingBottom) - clearance);
  const height = line.parentElement.getBoundingClientRect().bottom - line.getBoundingClientRect().top;
  return height / scale + padding;
}

// A whole unread page can fold into a single run and a reply. In that
// case extra scroll range would hide the run and stop the older-page fill.
// Keep the original distance to the composer as history and replies arrive.
export function createChatOpeningTop() {
  let folded;
  let tailHeight;
  return (scroller, line) => {
    // Choose once. A run added by a later paint must not change the landing.
    folded ??= line.matches(FOLDED_BOUNDARY);
    if (!folded) return chatOpeningTop(scroller, line);
    line.toggleAttribute("data-folded-opening", true);
    const { position, insetTop, bottom, scale } = linePosition(scroller, line);
    const list = line.parentElement;
    tailHeight ??= foldedTailHeight(scroller, line, scale);
    const offset = Math.max(insetTop, bottom - tailHeight);
    // Reserve the missing context *above* the rows. The space shrinks as
    // history arrives, even if a new reply has already overflowed the pane.
    const wanted = position - historySpace(list) - offset;
    list.style.setProperty("--history-space", `${Math.max(0, Math.round(-wanted))}px`);
    return Math.max(0, Math.min(wanted, scroller.scrollHeight - scroller.clientHeight));
  };
}

function linePosition(scroller, line) {
  const viewport = scroller.getBoundingClientRect();
  // The rail can scale while it opens. Convert viewport coordinates back to
  // layout pixels before adding the distance to scrollTop.
  const layoutHeight = scroller.offsetHeight;
  const scale = layoutHeight && viewport.height ? viewport.height / layoutHeight : 1;
  const above = (line.getBoundingClientRect().top - viewport.top) / scale;
  const inset = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
  const reading = readingViewport(scroller);
  const clearance = Math.max(inset, (reading.top - viewport.top) / scale);
  const bottom = (reading.bottom - viewport.top) / scale;
  return { position: scroller.scrollTop + above, insetTop: clearance + LINE_HEADROOM_PX, bottom, scale };
}

export function unreadLineTop(scroller, line, opening = false) {
  const { position, insetTop } = linePosition(scroller, line);
  const wanted = position - insetTop;
  if (opening) {
    // An expanded activity panel can reach beyond the first row. The
    // margin shrinks again as earlier history is added or the panel closes.
    const margin = parseFloat(line.style.marginTop) || 0;
    const extra = Math.ceil(Math.max(0, margin - wanted));
    if (extra !== margin) line.style.marginTop = extra ? `${extra}px` : "";
    line.style.setProperty("--unread-range", `${Math.max(0, scroller.clientHeight - insetTop)}px`);
    return Math.max(0, Math.min(wanted - margin, scroller.scrollHeight - scroller.clientHeight));
  }
  return Math.max(0, Math.min(wanted, scroller.scrollHeight - scroller.clientHeight));
}

function openingPosition(scroller, unreadSelector, fallbackToStart, scrollEnd, unreadTop = unreadLineTop) {
  const line = unreadSelector && scroller.querySelector(unreadSelector);
  return () => {
    if (readerIsMoving(scroller)) return false;
    // The old divider can expire or leave the slice. A later divider belongs
    // to another unread burst and must not pull this visit to a new target.
    if (line && !scroller.contains(line)) return false;
    const top = line ? unreadTop(scroller, line) : fallbackToStart ? 0 : scrollEnd(scroller);
    writeScrollTop(scroller, top);
    return true;
  };
}

function landConversation(scroller, place, canLand, onLand) {
  if (!canLand()) return;
  place();
  const landedTop = scroller.scrollTop;
  const hasFrame = typeof requestAnimationFrame === "function";
  onLand(!hasFrame, place);
  if (hasFrame) requestAnimationFrame(() => {
    if (!canLand()) return;
    if (!readerIsMoving(scroller) && Math.abs(scroller.scrollTop - landedTop) < 1) place();
    onLand(true, place);
  });
}

export function followConversation({
  olderItemsPrepended = false, unreadSelector = null, canLand = () => true, onLand = () => {},
  fallbackToStart = false, scrollEnd, unreadTop, endSlack,
} = {}) {
  const end = scrollEnd || ((scroller) => scroller.scrollHeight);
  const atEnd = scrollEnd ? (scroller) => {
    const gap = scrollEnd(scroller) - scroller.scrollTop;
    return gap >= 0 && gap <= (endSlack ?? AT_BOTTOM_SLACK_PX);
  } : isAtBottom;
  return {
    hold: (scroller, opening) => ({
      opening,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      atBottom: atEnd(scroller),
      anchor: opening ? null : holdReadingAnchor(scroller),
    }),
    restore: (scroller, held, changed) => {
      if (held.opening) {
        landConversation(scroller, openingPosition(scroller, unreadSelector, fallbackToStart, end, unreadTop), canLand, onLand);
      } else if (changed) {
        restoreConversationPlace(scroller, held, olderItemsPrepended, end);
      }
    },
  };
}

function restoreConversationPlace(scroller, held, prepended, end) {
  if (readerIsMoving(scroller)) return;
  if (prepended) {
    writeScrollTop(scroller, held.scrollTop + (scroller.scrollHeight - held.scrollHeight));
    return;
  }
  if (held.atBottom) writeScrollTop(scroller, end(scroller));
  else if (held.anchor) restoreReadingAnchor(scroller, held.anchor);
  else writeScrollTop(scroller, held.scrollTop);
}

export function anchorTop(selector = "[data-key]") {
  const keyedElements = (scroller) => [...scroller.querySelectorAll(selector)];
  const withKey = (scroller, key) =>
    keyedElements(scroller).find((element) => element.getAttribute("data-key") === key) || null;
  const offsetIn = (scroller, element) =>
    element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return {
    hold: (scroller, opening) => {
      if (opening) return null;
      const viewport = scroller.getBoundingClientRect();
      for (const element of keyedElements(scroller)) {
        const box = element.getBoundingClientRect();
        if (box.bottom <= viewport.top || box.top >= viewport.bottom) continue;
        return { key: element.getAttribute("data-key"), offset: box.top - viewport.top };
      }
      return null;
    },
    restore: (scroller, held, changed) => {
      if (!held || !changed) return;
      const standing = withKey(scroller, held.key);
      if (!standing) return;
      const moved = offsetIn(scroller, standing) - held.offset;
      if (moved) writeScrollTop(scroller, scroller.scrollTop + moved);
    },
  };
}

const scrolls = (element) => ["auto", "scroll"].includes(getComputedStyle(element).overflowY);

function scrollerAround(element) {
  let above = element.parentElement;
  while (above && !scrolls(above)) above = above.parentElement;
  return above;
}

const FOLLOWING = followConversation();

/** Paint something that changes `element`'s height, such as a picture taking
 *  its placeholder's place, without moving what the reader is reading in the
 *  nearest scroller around it. */
export function paintKeepingPlaceAround(element, paint) {
  paintKeepingPlace(scrollerAround(element), paint, { opening: () => false, policy: FOLLOWING });
}
