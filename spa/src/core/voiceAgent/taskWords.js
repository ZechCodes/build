// What the words for one task mean: its number, the one on screen, or its title.
// A change can't be taken back by asking again, so words that could be a number
// or that only point at something are never looked for among the titles (#2040).

import { apartFromPlaces, pointedKinds } from "./resolve.js";

const JOINING = ["in", "on", "from", "at", "of", "for", "the"];
/** Said beside a number or "this" without telling one task from another. */
const ASIDE = new Set([...JOINING, "task", "tasks", "number", "no"]);
const POINTING = new Set(["this", "that", "these", "those", "it", "its", "current", "currently",
  "open", "one", "same", "selected", "here"]);
const NUMERAL = /^\p{N}+$/u;
const NUMBER_FIRST = /^\s*(?:(?:the|task|number|no\.?)\s+)*#\s*\p{N}/iu;

/** "Task99" is the word and the number. */
const parted = (word) => word.replace(/^(?:task|number|no)(?=\p{N}+$)/u, "");
const tellingWords = (words) => words.map(parted).filter((word) => !ASIDE.has(word));
const numeralsIn = (words) => words.map(parted).filter((word) => NUMERAL.test(word));

/** What words mean that hold a number or point, and nothing for all others. */
function meaningOf(words) {
  const telling = tellingWords(words);
  const pointing = telling.filter((word) => POINTING.has(word));
  if (pointing.length === telling.length) {
    const said = words.filter((word) => word === "the" || !JOINING.includes(word)).join(" ");
    return { points: true, onScreen: pointedKinds(said, ["tasks"]).length > 0 };
  }
  if (pointing.length + numeralsIn(telling).length < telling.length) return null;
  return telling.length === 1 ? { number: telling[0] } : { unclear: true };
}

/** "#2 Paint the fence", which is how voice names a task itself. A place may be
 * part of the title or come after it, so either is one of the `titles`. */
function numberAndTitle(value, words, rest) {
  const [number, ...title] = tellingWords(words);
  if (!NUMBER_FIRST.test(value) || !NUMERAL.test(number)) return null;
  const [first, ...withoutPlaces] = tellingWords(rest);
  return { number, titles: [title, ...(first === number ? [withoutPlaces] : [])].map((said) => said.join(" ")) };
}

/** `places` are the names of all projects and devices. The answer is one of
 * `{ points, onScreen }`, `{ number }`, `{ unclear }` and `{ byTitle }`, with
 * the places that were `said`. A number that is only left once a place is taken
 * out may also be part of a title, as in "Garden 2", and is `alsoTitle`. */
export function taskWords(value, places) {
  const words = bareWords(value);
  const plain = meaningOf(words);
  if (plain) return { ...plain, said: [] };
  const { rest, said } = apartFromPlaces(value, places);
  const nothingLeft = !tellingWords(rest).length;
  if (nothingLeft && numeralsIn(words).length) return { unclear: true, said };
  const meaning = nothingLeft ? null : meaningOf(rest) ?? numberAndTitle(value, words, rest);
  return meaning ? { ...meaning, alsoTitle: true, said } : { byTitle: true, said };
}

const bareWords = (text) => apartFromPlaces(text, []).rest;

/** Whether what `numberAndTitle` found besides the number is this title, or
 * only part of the name of one of these places, as in "#2 in Relay". */
export const fitsTitle = (title, places, { titles }) => !titles || titles.some((said) =>
  tellingWords(bareWords(title)).join(" ") === said
    || places.filter(Boolean).some((place) => ` ${bareWords(place).join(" ")} `.includes(` ${said} `)));

/** Whether what was said as a number may just as well be this title. "#2" never is. */
export const isAlsoTitle = (title, value, { alsoTitle }) =>
  Boolean(alsoTitle) && !NUMBER_FIRST.test(value) && bareWords(title).join(" ") === bareWords(value).join(" ");

/** Whether a task that `value` led to really is called that. It isn't when only
 * its number was said, or when its title reads as no more than a number. */
export function isCalled({ name, number }, value) {
  const title = bareWords(name);
  if (meaningOf(title)) return false;
  const hasNumber = (words) => numeralsIn(words).includes(String(number));
  return !hasNumber(bareWords(value)) || hasNumber(title);
}
