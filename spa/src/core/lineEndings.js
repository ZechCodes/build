// A textarea holds every line break as "\n", so a file's own endings are kept
// beside its draft: one entry for each break in the text, in order.

/** The text as a textarea holds it. */
export const editorText = (source) => source.replace(/\r\n?/g, "\n");

export const endingsOf = (source) => source.match(/\r\n?|\n/g) || [];

/** What a new line break is written as: the most used ending, the first of equals. */
export function commonEnding(endings) {
  const counts = new Map();
  for (const ending of endings) counts.set(ending, (counts.get(ending) || 0) + 1);
  const most = Math.max(...counts.values());
  return [...counts.keys()].find((ending) => counts.get(ending) === most) || "\n";
}

export function withEndings(text, endings) {
  let at = 0;
  return text.replace(/\n/g, () => endings[at++]);
}

const breaksIn = (text, from, to) => endingsOf(text.slice(from, to)).length;

/** A lone CR right before an LF would read back as one break, so it becomes CRLF. */
function separateBreaks(text, endings) {
  if (!endings.includes("\r")) return endings;
  let at = -1;
  return endings.map((ending, index) => {
    at = text.indexOf("\n", at + 1);
    return ending === "\r" && endings[index + 1] === "\n" && text[at + 1] === "\n" ? "\r\n" : ending;
  });
}

/** The endings after an edit from `before` to `after`. Breaks outside the edit
 *  keep theirs and new ones are `common`. An edit leaves the caret at its end,
 *  which tells which of several identical lines was removed or added. */
export function editedEndings(endings, { before, after, caret, common }) {
  const shorter = Math.min(before.length, after.length);
  let tail = before.endsWith(after.slice(caret)) ? after.length - caret : 0;
  let head = 0;
  while (head < shorter - tail && before[head] === after[head]) head++;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const kept = breaksIn(before, 0, head);
  const removed = breaksIn(before, head, before.length - tail);
  const added = breaksIn(after, head, after.length - tail);
  return separateBreaks(after, [...endings.slice(0, kept), ...Array(added).fill(common), ...endings.slice(kept + removed)]);
}
