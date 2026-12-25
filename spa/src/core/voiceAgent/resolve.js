import { fuzzyScore } from "../fuzzy.js";
import { packedChoices } from "./listAnswers.js";
import { targetIdentity } from "./targetIds.js";

const folded = (value) => String(value ?? "").normalize("NFC").trim().toLowerCase();

export const sameVoiceTarget = (first, next) => targetIdentity(first) === targetIdentity(next);

const NUMBER_SIGN = /(?<![\p{L}\p{M}\p{N}+#])#(?=\p{N})/gu;
/** Punctuation never tells two names apart, except the "+" and "#" of C++ and C#. */
const wordsOf = (value) => folded(value).replace(NUMBER_SIGN, "").match(/[\p{L}\p{M}\p{N}]+[+#]*|[+#]+/gu) ?? [];
const joined = (words, value) => words.join("") || folded(value);

/** Whether two texts are the same words, whatever the punctuation. */
export const sameWords = (first, next) => joined(wordsOf(first), first) === joined(wordsOf(next), next);

const withoutArticle = (words) => (words[0] === "the" ? words.slice(1) : words);

/** A name as it can be said, so "the smarter dev project" finds smarter-dev. */
function spokenForms(value, kind) {
  const words = wordsOf(value);
  const bare = withoutArticle(words);
  const forms = [words, bare];
  if (bare.length > 1 && bare.at(-1) === kind) forms.push(bare.slice(0, -1));
  if (bare.length > 1 && bare[0] === kind) forms.push(bare.slice(1));
  return new Set(forms.map((form) => joined(form, value)));
}

function sameName(row, value) {
  const spoken = spokenForms(value, row.kind);
  return [row.name, row.qualified, row.number, ...(row.aliases ?? [])].filter(Boolean)
    .some((part) => spoken.has(joined(wordsOf(part), part)) || spoken.has(joined(withoutArticle(wordsOf(part)), part)));
}

/** The most names offered for one that nothing has. */
const MOST_NEAR = 5;
/** How much of two names has to be shared for one to be close to the other. */
const NEAR = 0.5;

const pairsOf = (text) => {
  const letters = Array.from(text);
  return new Set(letters.slice(1).map((letter, at) => letters[at] + letter));
};

/** How much two names share, from 0 to 1, in pairs of neighbouring letters. An
 * extra word, a misheard one and words run together each leave most pairs alike. */
function likeness(first, next) {
  const shared = [...first].filter((pair) => next.has(pair)).length;
  return shared && (2 * shared) / (first.size + next.size);
}

function nearness(row, value) {
  const spoken = [...spokenForms(value, row.kind)].map(pairsOf);
  const written = [row.name, ...(row.aliases ?? [])].map((part) => pairsOf(joined(wordsOf(part), part)));
  return Math.max(...spoken.flatMap((form) => written.map((part) => likeness(form, part))));
}

/** The few rows whose names come closest to one that nothing has, closest first.
 * They are only ever offered: a close name is not the name that was said. */
export function nearNames(rows, value) {
  return rows.map((row) => ({ row, near: nearness(row, value) }))
    .filter(({ row, near }) => near >= NEAR || fuzzyScore(row.name, value) !== null)
    .sort((left, right) => right.near - left.near || Boolean(left.row.finished) - Boolean(right.row.finished))
    .slice(0, MOST_NEAR).map(({ row }) => row);
}

const NOUNS = Object.freeze({ devices: "device", environments: "environment", projects: "project", workspaces: "workspace", tasks: "task", agents: "agent", requests: "request" });
const POINTING = /^(?:the )?(?:this|current|open|currently open)(?: (\p{L}+))?$/u;

/** The kinds that "this project" or "the current one" can mean, and none for a name. */
export function pointedKinds(value, kinds) {
  const pointing = POINTING.exec(wordsOf(value).join(" "));
  if (!pointing) return [];
  const [, noun] = pointing;
  return !noun || noun === "one" ? kinds : kinds.filter((kind) => NOUNS[kind] === noun);
}

/** `value` is whatever the model called the target: an ID from an earlier
 * answer, a name or a #number. Only a single certain match becomes a row.
 * `open` is the row on screen, when the value may point at it. */
export function resolveVoiceTarget(value, { rows, kinds, complete = true, ids, open, pointing }) {
  const name = folded(value);
  const named = name ? rows.filter((row) => sameName(row, name)) : [];
  const pointed = pointing && (open || !named.length);
  if (!name || name === "it" || pointed) return resolveOpen(open, named);
  if (ids.issued(name)) return resolveId(name, { rows, kinds, named, ids });
  return resolveNamed(name, { rows, named, complete });
}

function resolveNamed(name, { rows, named, complete }) {
  if (named.length === 1 && complete) return { row: named[0] };
  if (named.length) return { code: complete ? "ambiguous" : "incomplete", named: true, choices: named };
  return { code: complete ? "no_exact_match" : "incomplete", choices: nearNames(rows, name) };
}

function resolveOpen(open, named) {
  const others = named.filter((row) => !open || !sameVoiceTarget(row, open));
  if (others.length) return { code: "ambiguous", named: true, choices: [open, ...others].filter(Boolean) };
  return open ? { row: open } : { code: "missing_target", choices: [] };
}

/** An ID means one exact thing. When that is gone nothing similar takes its place. */
function resolveId(id, { rows, kinds, named, ids }) {
  const kind = ids.kindOf(id);
  if (!kinds.some((wanted) => NOUNS[wanted] === kind)) return { code: "wrong_kind", choices: [] };
  const row = ids.find(id, rows);
  if (!row) return { code: "stale", choices: [] };
  const others = named.filter((candidate) => candidate !== row);
  return others.length ? { code: "ambiguous", named: true, choices: [row, ...others] } : { row };
}

const nextStep = Object.freeze({
  missing_target: (noun) => `Nothing says which ${noun}. Ask which ${noun} they mean, by name.`,
  no_exact_match: (noun) => `No ${noun} has that name. Ask which ${noun} they mean, by name.`,
  ambiguous: (noun) => `More than one matches. Ask which ${noun} they mean, by name and place, then use the ID of that choice.`,
  incomplete: (noun) => `Build has not loaded every ${noun} yet. Ask which ${noun} they mean, by name.`,
  request_unavailable: () => "That task has no open request Build can use.",
  request_not_read: () => "Build could not read what that task is asking just now.",
  request_changed: () => "Nothing was done, because the user has not heard what that task is asking now. Read the request to them, then wait for their answer.",
  request_too_long: () => "A request there is too long for voice to read out whole, so no reply was sent. The user has to open it in Build to answer it.",
  request_not_heard: () => "Nothing was done, because the user has not heard that request. Read it to them, then wait for their answer.",
  request_cut_short: () => "Nothing was done, because that request may not be all there. Use read_task with its ID, read it to the user, then wait for their answer.",
  request_ended: (_, ending) => `That request is no longer waiting: ${ending}. Nothing was done. Use list_requests for what is waiting now.`,
  stale: (noun) => `That ID's ${noun} is not available here any more. Look it up again to get a current ID.`,
  wrong_kind: (noun) => `That ID is for something else. Look up the ${noun} and use its ID.`,
  open_chat_changed: () => "The open chat changed after the user began speaking, so nothing was done. Ask which agent they mean, naming each choice, then use the ID of that choice.",
  open_project_changed: () => "The open project changed after the user began speaking, so nothing was done. Ask which project they mean, naming each choice, then use the ID of that choice.",
});

/** What the model hears instead of a row: why, what to do next, and names to offer. */
export function voiceTargetRefusal({ code, fact, choices = [] }, kinds, limit) {
  const noun = kinds.length === 1 ? NOUNS[kinds[0]] : "one";
  return packedChoices({ error: code, hint: nextStep[code](noun, fact) }, choices, limit);
}
