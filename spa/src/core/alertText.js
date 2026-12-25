// An alert's words, as a card draws them and as a row previews them (#511).
//
// They are markdown. Unless the agent wrote a line for the alert, the bridge
// takes the message's first one and stops at 200 characters, mid-word or
// mid-mark. That is repaired here, so it also holds for bridges already
// installed: the words end whole, with "…", and what was open is closed.
//
// No DOM.

import { markdownHtml } from "./markdown.js";

/** The bridge's MAX_ALERT_TEXT_CHARS. */
const LIMIT = 200;

const FINISHED = /[.!?…]["'”’)\]*_~`]*$/;
// Half a `[[…]]`, and a link that stops in its words or its address.
const HALF_REFERENCE = /!?\[\[[^\]]*\]?$/;
const HALF_LABEL = /!?\[([^[\]]*)$/;
const HALF_ADDRESS = /!?\[([^[\]]*)\](?:\([^)]*)?$/;
const LAST_WORD = /(\s)\S+$/;
const MARK = /\\.|`+|\*+|_+|~~/g;

const isWordAt = (text, index) => /[\p{L}\p{N}]/u.test(text[index] || "");
const isSpaceAt = (text, index) => /^\s?$/.test(text[index] || "");

/** Whether a run of marks can open here: before a word, and not inside one. */
const opensAt = (text, start, end) => !isSpaceAt(text, end) && !isWordAt(text, start - 1);

/** What the marks before this one leave open once it is read. */
function afterMark(open, { 0: mark, index }, text) {
  const last = open.at(-1)?.mark;
  if (last === mark) return isSpaceAt(text, index - 1) && mark[0] !== "`" ? open : open.slice(0, -1);
  if (last?.[0] === "`" || mark[0] === "\\") return open;
  return mark[0] === "`" || opensAt(text, index, index + mark.length) ? [...open, { mark, index }] : open;
}

/** The marks still open at the end of `text`, outermost first. */
const openMarks = (text) => [...text.matchAll(MARK)].reduce((open, match) => afterMark(open, match, text), []);

const wasCut = (text) => [...text].length >= LIMIT && !(FINISHED.test(text) && !openMarks(text).length);

/** `text` without its last, partial word, and without half a link. */
function wholeWords(text) {
  if (HALF_REFERENCE.test(text)) return text.replace(HALF_REFERENCE, "");
  if (HALF_ADDRESS.test(text)) return text.replace(HALF_ADDRESS, "$1");
  return text.replace(HALF_LABEL, "$1").replace(LAST_WORD, "$1");
}

/** `text` without the spaces, commas and unused opening marks at its end. */
const tidyEnd = (text) => text.replace(/(?:\s|[,;:([–—-]|(?<=\s)[*_~`]+)+$/, "");

function endedCleanly(text) {
  const kept = tidyEnd(wholeWords(text));
  const closers = openMarks(kept).reverse().map(({ mark }) => mark).join("");
  return `${kept}${closers}${/[.!?]$/.test(kept) ? " …" : "…"}`;
}

const lineOf = ({ text = "" }) => (wasCut(text) ? endedCleanly(text) : text);

const placeOf = (deviceId, alert) => ({ deviceId, projectId: alert.place?.project_id });

/** What a card draws: a detached alert's whole message, else its line. */
export const alertMarkdown = (alert) => alert.detached?.body || lineOf(alert);

/** `markdownHtml` escapes everything before adding its own fixed tags. */
export const alertWordsHtml = (deviceId, alert) => markdownHtml(alertMarkdown(alert), { place: placeOf(deviceId, alert) });

/** Its line as plain words, for a row that previews it. */
export const alertPlain = (deviceId, alert) => markdownHtml(lineOf(alert), { mode: "plain", place: placeOf(deviceId, alert) });
