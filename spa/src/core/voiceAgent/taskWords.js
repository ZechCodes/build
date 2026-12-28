// What the words for one task can mean, for a change. The whole value has to
// read one of these ways, and no word is ever taken out of it or of a title to
// make it fit, because what is left over could be another task's name (#2040).

import { pointedKinds } from "./resolve.js";

const NUMERAL = /^\p{N}+$/u;
/** A number on its own, as its words joined by blanks: "#2", "task 2", "the task no. 2". */
const NUMBER = /^(?:the )?(?:task ?)?(?:(?:number|no) ?)?(?:# ?)?(\p{N}+)$/u;
const POINTING = new Set(["this", "that", "these", "those", "it", "its", "current", "currently",
  "open", "one", "same", "selected", "here", "task", "tasks"]);

const folded = (value) => String(value ?? "").normalize("NFKC").trim().toLowerCase();
/** Keeps the "+" and "#" of C++ and C#. */
const wordsOf = (value) => folded(value).match(/[\p{L}\p{M}\p{N}]+[+#]*|[+#]+/gu) ?? [];

/** Blanks don't tell two names apart, except between two numbers: "9 9" is not 99. */
const run = (text, word) => text + (/\p{N}$/u.test(text) && /^\p{N}/u.test(word) ? "." : "") + word;
const isNumberSign = (word, at, words) => word === "#" && NUMERAL.test(words[at + 1] ?? "");
const keyOf = (words) => words.filter((...word) => !isNumberSign(...word)).reduce(run, "");

/** What two names have in common when they differ in case, Unicode form,
 * punctuation and blanks only. */
export const nameKey = (value) => keyOf(wordsOf(value)) || folded(value);

const numberIn = (words) => NUMBER.exec(words.join(" "))?.[1];
const without = (words, first) => words[0] === first ? words.slice(1) : words;
/** Each way to part the words in two. */
const parted = (words) => words.slice(1).map((_, at) => [words.slice(0, at + 1), words.slice(at + 1)]);

/** The titles that words can say: a "the" before it and one "task" beside it may
 * be the user's own. Words that are a number say no title. */
function titlesIn(words) {
  if (numberIn(words)) return [];
  const withoutThe = (form) => [form, without(form, "the")];
  const withoutTask = (form) => [form, without(form, "task"), form.at(-1) === "task" ? form.slice(0, -1) : form];
  const forms = [...withoutThe(words).flatMap(withoutTask), ...withoutTask(words).flatMap(withoutThe)];
  return [...new Set(forms.map(keyOf))].filter(Boolean);
}

const inPlaces = (readings, places) => readings.filter(({ number, project }) => number && places.has(project));
/** "Task 2 in Garden". `places` are the names of projects, by `nameKey`. */
const numbersBefore = (words, places) => inPlaces(parted(words).flatMap(([first, last]) =>
  [last, without(last, "in")].map((place) => ({ number: numberIn(first), project: keyOf(place) }))), places);
/** "The Garden 2". */
const numbersAfter = (words, places) => inPlaces(parted(words).flatMap(([first, last]) =>
  [first, without(first, "the")].map((place) => ({ number: numberIn(last), project: keyOf(place) }))), places);

/** The words before "in" and a project's whole name. */
const placedIn = (words, places) => parted(words).filter(([, [joining, ...place]]) => joining === "in" && places.has(keyOf(place)))
  .map(([rest, [, ...place]]) => ({ rest, project: keyOf(place) }));

/** A number with a title after it. Only "#2 Paint the fence", which is how voice
 * names a task itself, says the task. Others only make it uncertain. */
const numbersWithTitles = (words) => parted(words).filter(([first]) => numberIn(first))
  .map(([first, last]) => ({ number: numberIn(first), title: keyOf(last), ...(first[0] !== "#" && { asks: true }) }));

/** "The task Garden 2", which could be that number or a title. */
function numbersAfterTask(words, places) {
  const [first, ...rest] = without(words, "the");
  return first === "task" ? numbersAfter(rest, places) : [];
}

const asking = (readings) => readings.map((reading) => ({ ...reading, asks: true }));

/** Every way to read words that aren't a number alone. */
function readingsOf(words, places) {
  const titles = [...titlesIn(words).map((title) => ({ title })),
    ...placedIn(words, places).flatMap(({ rest, project }) => titlesIn(rest).map((title) => ({ title, project })))];
  // The number after a sign is a task's, so it starts no other name for certain.
  const others = [...titles, ...numbersAfter(words, places)];
  return [...numbersWithTitles(words), ...numbersBefore(words, places),
    ...(isNumberSign(words[0], 0, words) ? asking(others) : others),
    ...asking(numbersAfterTask(words, places))];
}

const isPointing = (words) => words.some((word) => POINTING.has(word)) && words.every((word) => word === "the" || POINTING.has(word));
/** "It" and "that one" may be something they spoke of, so those are nothing on screen. */
const isAtScreen = (words) => pointedKinds(words.join(" "), ["tasks"]).length > 0;

/** The words that only point, with the project they are said to be in. */
const pointingIn = (words, places) => [{ rest: words }, ...placedIn(words, places)].filter(({ rest }) => isPointing(rest));

/** The number after the first "#", whatever stands before or after it. */
const SIGNED = /# ?(\p{N}+)/u;

/** `{ readings, points, signed }`. Each reading says the `number`, `title` and
 * `project` that the task must have, or that it is the one `onScreen`. One that
 * `asks` only tells that another task may be meant, and what `points` leads to
 * no title for certain. The task must have the number that was `signed`. */
export function taskWords(value, projectNames) {
  const words = wordsOf(value);
  const number = numberIn(words);
  const signed = SIGNED.exec(words.join(" "))?.[1];
  if (number) return { signed, readings: [{ number }] };
  if (!words.length) return { points: !folded(value), readings: folded(value) ? [{ title: nameKey(value) }] : [] };
  const places = new Set(projectNames.map(nameKey));
  const readings = readingsOf(words, places);
  const pointing = pointingIn(words, places);
  if (!pointing.length) return { signed, readings };
  const onScreen = pointing.filter(({ rest }) => isAtScreen(rest)).map(({ project }) => ({ onScreen: true, project }));
  return { signed, points: true, readings: [...onScreen, ...asking(readings)] };
}

/** Whether a task has the number and the title that a reading asks for. */
export const fitsWords = (task, { number, title }) =>
  (number === undefined || String(task.number) === number) && (title === undefined || nameKey(task.title) === title);
