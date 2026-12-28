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

const ownNames = ({ name, number, aliases = [], exactAliases = [] }) => [name, number, ...aliases, ...exactAliases].filter(Boolean);

/** Whether `value` is a name of the row. */
function sameName(row, value) {
  const spoken = spokenForms(value, row.kind);
  return ownNames(row).some((part) => spoken.has(joined(wordsOf(part), part)) || spoken.has(joined(withoutArticle(wordsOf(part)), part)));
}

const NOUNS = Object.freeze({ devices: "device", environments: "environment", projects: "project", workspaces: "workspace", tasks: "task", agents: "agent", requests: "request" });

/** Words that join a name to its place and say nothing about either. */
const JOINING = new Set(["in", "on", "from", "at", "of", "for", "the"]);
const COMMON = new Set([...JOINING, ...Object.values(NOUNS)]);

/** Whether "#99" was said and 99 is this task's title, however that is written,
 * and not its number. A number said as one never means a title. */
function isTitledAsNumber({ kind, name, number, project, device }, value) {
  if (kind !== "task") return false;
  const aside = new Set([...COMMON, "number", ...wordsOf(project), ...wordsOf(device)]);
  const title = wordsOf(name).filter((word) => !aside.has(word)).join("");
  return title !== wordsOf(number).join("")
    && [...value.matchAll(/(?<![\p{L}\p{M}\p{N}+#])#(\p{N}+)/gu)].some(([, said]) => said === title);
}

const ONE_LETTER = /^\p{L}\p{M}*$/u;
const TWO_LETTERS = /\p{L}.*\p{L}/u;
/** Stands where words were taken out, so what was around them never reads as one name. */
const GAP = " ";

/** The end of "Garden's", which is no part of a name that begins with an S. */
const POSSESSIVE = "'s";

/** The words of what was said, with each possessive ending told from the letter S. */
function saidWords(value) {
  const [first, ...rest] = value.split(/['’](?=s(?![\p{L}\p{M}\p{N}]))/u).map(wordsOf);
  return [...first, ...rest.flatMap(([, ...words]) => [POSSESSIVE, ...words])];
}

/** One more word on a run of them. Two numbers stay apart: "3 #12" is not 312. */
const withWord = (run, word) => run + (/\p{N}$/u.test(run) && /^\p{N}/u.test(word) ? "." : "") + (word === POSSESSIVE ? "s" : word);
const bareName = (name) => withoutArticle(wordsOf(name)).reduce(withWord, "") || folded(name);

/** Where `words` read as `name`, as the start and end of each run. "Build's" is
 * never the name "Build S". */
function runsOf(words, name) {
  const wanted = bareName(name);
  const endsInS = wordsOf(name).at(-1) === "s" && saidWords(name).at(-1) !== POSSESSIVE;
  return words.flatMap((first, start) => {
    let end = start + 1;
    let run = first;
    while (run.length < wanted.length && wanted.startsWith(run) && end < words.length) run = withWord(run, words[end++]);
    return run === wanted && !(endsInS && words[end - 1] === POSSESSIVE) ? [[start, end]] : [];
  });
}
const says = (words, name) => runsOf(words, name).length > 0;

const without = (words, [start, end]) => [...words.slice(0, start), GAP, ...words.slice(end)];

/** A run and its `noun`, where that is right beside it: "the Garden project". */
function withNoun(words, [start, end], noun) {
  if (words[end] === noun) return [start, end + 1];
  return [words[start - 1] === noun ? start - 1 : start, end];
}

const withPossessive = (words, [start, end]) => [start, words[end] === POSSESSIVE ? end + 1 : end];

/** The words left around what was taken out, in the pieces that joining words make of them. */
function piecesOf(words) {
  const pieces = [[]];
  for (const word of words) {
    if (word === GAP || JOINING.has(word)) pieces.push([]);
    else pieces.at(-1).push(word);
  }
  return pieces.filter(({ length }) => length).map((piece) => (piece.length > 1 && piece.at(-1) === POSSESSIVE ? piece.slice(0, -1) : piece));
}

/** Whether a piece is enough of a place's name to mean it. A number, a single
 * letter or a word like "project" is not. */
const isPartOf = (place, piece) => piece.every((word) => TWO_LETTERS.test(word)) && piece.some((word) => !COMMON.has(word))
  && ` ${wordsOf(place).join(" ")} `.includes(` ${piece.join(" ")} `);

/** Whether the words around a name are its own places and nothing else, each
 * said once, in full or in part. Part of a place's name is not enough when
 * something else has that whole name. `whole` are the places said in full, which
 * may share words with the name: "Garden Tool finder". */
function sayOnlyPlaces(words, own, { whole, heard }) {
  let rest = words;
  const unsaid = own.filter(({ noun, place }) => {
    const [run] = runsOf(rest, place);
    if (run) rest = without(rest, withPossessive(rest, withNoun(rest, run, noun)));
    return !run;
  });
  const pieces = piecesOf(rest);
  return pieces.length + own.length > unsaid.length && pieces.every((piece) => {
    const taken = heard.some((name) => says(piece, name));
    const at = unsaid.findIndex(({ place }) => isPartOf(place, piece) && (!taken || whole.includes(place)));
    return at >= 0 && unsaid.splice(at, 1);
  });
}

/** Whether a full name of the row was said along with words of its own project
 * or device and no others: "Garden Tool finder", "Tool finder on Goblin". When
 * in doubt it was not, as asking again is better than taking the wrong one.
 * `heard` are the places and rooms that were named in full, and `allowOther` lets
 * those belong to something else. */
function sameNameAndPlace(row, said, heard, allowOther) {
  const names = ownNames(row).filter((name) => says(said, name));
  if (!names.length) return false;
  const own = ["project", "device"].filter((noun) => noun !== row.kind && row[noun]).map((noun) => ({ noun, place: row[noun] }));
  const whole = own.map(({ place }) => place).filter((place) => says(said, place));
  const isOther = (name) => !allowOther && !whole.some((place) => says(wordsOf(place), name));
  const [otherPlaces, others] = [heard.places, heard.all].map((all) => all.filter(isOther));
  const longer = own.flatMap(({ noun, place }) => runsOf(said, place).map((run) => withNoun(said, run, noun)));
  const isPlace = ([start, end]) => JOINING.has(said.slice(0, start).findLast((word) => word !== "the"))
    || longer.some(([from, to]) => from <= start && end <= to && to - from > end - start);
  const onlyPlaces = (words) => !others.some((name) => says(words, name))
    && [own, own.toReversed()].some((order) => sayOnlyPlaces(words, order, { whole, heard: heard.all }));
  return names.some((name) => otherPlaces.every((place) => says(wordsOf(name), place))
    && runsOf(said, name).some((run) => !isPlace(run) && onlyPlaces(without(said, withNoun(said, run, row.kind)))));
}

/** A name such as "Agent" or "S" can be said without meaning anything by it. */
const isTelling = (name) => !COMMON.has(bareName(name)) && !ONE_LETTER.test(bareName(name));

/** Rows with a longer name that was said too, as "Tool finder" is longer than "finder". */
function saidLonger(rows, fitting, said) {
  const names = fitting.flatMap(ownNames).map(bareName);
  return rows.filter((row) => !fitting.includes(row) && ownNames(row).some((name) => !names.includes(bareName(name))
    && says(said, name) && names.some((short) => says(wordsOf(name), short))));
}

/** The rows that a name with its place could mean. The words may also be a target
 * in another place: "Build Relay fixer" may be Relay fixer in Build Relay or in
 * Build. That is no match of its own, but leaves it uncertain which was meant. */
function namedWithPlace(rows, value, { places = [], rooms = [] }) {
  const said = saidWords(value);
  const heard = (names) => names.filter((name) => says(said, name));
  const named = { places: heard(places), all: heard([...places, ...rooms]) };
  const fitting = rows.filter((row) => sameNameAndPlace(row, said, named));
  if (!fitting.some((row) => ownNames(row).some((name) => isTelling(name) && says(said, name)))) return [];
  const alsoMeant = rows.filter((row) => sameNameAndPlace(row, said, named, true));
  return [...new Set([...fitting, ...alsoMeant, ...saidLonger(rows, fitting, said)])];
}

/** Whether `value` says the row's number, whatever the row is called. */
export function saysNumber({ name: _, aliases, exactAliases, ...row }, value, named) {
  const said = folded(value);
  return sameName(row, said) || namedWithPlace([row], said, named).length > 0;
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

/** Whether `value` is an ID that voice was given, and not a name. */
export const isIssued = (value, ids) => ids.issued(folded(value));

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
 * `places` are the names of every project and device, and `rooms` those of what
 * is in them, so that one is never taken for another. `open` is the row on
 * screen, when the value may point at it. */
export function resolveVoiceTarget(value, { rows: all, places, rooms, kinds, complete = true, ids, open, pointing }) {
  const name = folded(value);
  const rows = all.filter((row) => !isTitledAsNumber(row, name));
  const named = name ? rows.filter((row) => sameName(row, name)) : [];
  const pointed = pointing && (open || !named.length);
  if (!name || name === "it" || pointed) return resolveOpen(open, named);
  if (ids.issued(name)) return resolveId(name, { rows, kinds, named, ids });
  return resolveNamed(name, { rows, named, places, rooms, complete });
}

function resolveNamed(name, { rows, named, places, rooms, complete }) {
  const fitting = named.length ? named : namedWithPlace(rows, name, { places, rooms });
  if (fitting.length === 1 && complete) return { row: fitting[0] };
  if (fitting.length) return { code: complete ? "ambiguous" : "incomplete", named: true, choices: fitting };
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
  task_not_in_open_project: () => "That task is not in the project open on screen, so nothing was changed. Ask which project it is in, by name.",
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
