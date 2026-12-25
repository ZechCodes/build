// A long text drawn a part at a time, as the reader nears the end of what is
// drawn (#582). Highlighting a megabyte in one go would freeze a phone.

import { sourceRowsHtml } from "./pagedFileView.js";

const PART_LINES = 1000;
const PART_CHARS = 64 * 1024;

/** Past this a line is minified, or data: highlighting it costs more than it
 *  tells. */
const HIGHLIGHT_MAX_CHARS = 4096;

/** How far below the edge the next part is drawn. */
const AHEAD_PX = 1200;

/** Where the part that starts at line `from` ends. It holds one line at least. */
function partEnd(lines, from) {
  let end = from + 1;
  let chars = lines[from].length;
  while (end < lines.length && end - from < PART_LINES && chars + lines[end].length <= PART_CHARS) {
    chars += lines[end].length;
    end += 1;
  }
  return end;
}

/**
 * Call `paint(from, to)` for one part of `lines` after another, the first now
 * and each next one as `mark`, which follows what is drawn, comes near the
 * view of `scroller`. Answers a function that stops it.
 */
function paintAhead({ lines, mark, scroller, paint }) {
  let drawn = 0;
  const paintNext = () => {
    const end = partEnd(lines, drawn);
    paint(drawn, end);
    drawn = end;
    return drawn < lines.length;
  };
  const Observer = scroller.ownerDocument.defaultView.IntersectionObserver;
  if (!Observer) {
    while (paintNext());
    return () => {};
  }
  if (!paintNext()) return () => {};
  const observer = new Observer((entries) => {
    if (!entries.at(-1).isIntersecting) return;
    observer.unobserve(mark);
    // Observed again, it reports afresh whether it is still near.
    if (paintNext()) observer.observe(mark);
  }, { root: scroller, rootMargin: `${AHEAD_PX}px 0px` });
  observer.observe(mark);
  return () => observer.disconnect();
}

const rowsHtml = (lines, lang, first) => lines
  .map((line, at) => sourceRowsHtml([line], line.length > HIGHLIGHT_MAX_CHARS ? null : lang, first + at))
  .join("");

function markAfter(element) {
  const mark = element.ownerDocument.createElement("div");
  element.append(mark);
  return mark;
}

/** Code in numbered rows, highlighted as `lang`. */
export function numberedSource(scroller, text, lang) {
  const doc = scroller.ownerDocument;
  const lines = text.split("\n");
  // The newline that ends the last line starts no line of its own.
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const element = doc.createElement("div");
  element.className = "fsrc";
  const table = element.appendChild(doc.createElement("table"));
  const dispose = paintAhead({ lines, mark: markAfter(element), scroller, paint(from, to) {
    const rows = doc.createElement("tbody");
    rows.innerHTML = rowsHtml(lines.slice(from, to).map((line) => line.replace(/\r$/, "")), lang, from + 1);
    table.append(rows);
  } });
  return { element, dispose };
}

/** Prose as it was written, long lines wrapped. */
export function plainText(scroller, text) {
  const doc = scroller.ownerDocument;
  const lines = text.split("\n");
  const element = doc.createElement("div");
  element.className = "attachment-text";
  const mark = markAfter(element);
  const dispose = paintAhead({ lines, mark, scroller, paint(from, to) {
    const part = doc.createElement("span");
    part.textContent = lines.slice(from, to).join("\n") + (to < lines.length ? "\n" : "");
    mark.before(part);
  } });
  return { element, dispose };
}
