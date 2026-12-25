// Ranking for the global search, over the rows of core/globalSearchSources.js.
//
// One score serves all four kinds, so the best match leads whatever it is. A
// loose subsequence match counts only in a kind where nothing matched as
// written: "build" must not drag in every name with those letters in it.
//
// No DOM, no app imports.

import { fuzzyScore } from "./fuzzy.js";

export const ALL_TAB = "all";
export const SEARCH_TABS = Object.freeze([
  { id: ALL_TAB, label: "All" },
  { id: "agents", label: "Agents" },
  { id: "tasks", label: "Tasks" },
  { id: "projects", label: "Projects" },
  { id: "workspaces", label: "Workspaces" },
].map(Object.freeze));

/** Rows of one kind shown under All before "Show all". */
export const SECTION_ROWS = 5;
/** Rows painted at most: a longer list is one to narrow, not to scroll. */
export const TAB_ROWS = 100;

const SCORES = { number: 1100, name: 1000, namePrefix: 900, nameWords: 800, inName: 700, words: 500, contained: 400, numberPrefix: 950 };

const plain = (text) => String(text ?? "").normalize().toLowerCase();
const wordsOf = (text) => text.split(/\s+/).filter(Boolean);
/** Where a word may start: not inside a run of letters and digits. */
const startsWord = (text, word) => text.startsWith(word)
  || [...text.matchAll(/[^\p{L}\p{N}]+/gu)].some((gap) => text.startsWith(word, gap.index + gap[0].length));

/** The score each reading of the query earns, best first. */
const READINGS = [
  [SCORES.number, ({ row, digits }) => digits && String(row.number) === digits],
  [SCORES.name, ({ name, query }) => name === query],
  [SCORES.numberPrefix, ({ row, digits }) => digits && row.number != null && String(row.number).startsWith(digits)],
  [SCORES.namePrefix, ({ name, query }) => name.startsWith(query)],
  [SCORES.nameWords, ({ name, words }) => words.every((word) => startsWord(name, word))],
  [SCORES.inName, ({ name, query }) => name.includes(query)],
  [SCORES.words, ({ text, words }) => words.every((word) => startsWord(text, word))],
  [SCORES.contained, ({ text, words }) => words.every((word) => text.includes(word))],
];

function writtenScore(row, asked) {
  const name = plain(row.name);
  const number = row.number == null ? "" : `#${row.number}`;
  const reading = { row, name, text: plain(`${number} ${row.name} ${row.project ?? ""} ${row.device ?? ""} ${row.context}`), ...asked };
  return READINGS.find(([, matches]) => matches(reading))?.[0] ?? null;
}

const looseScore = (row, asked) => (asked.digits ? null : fuzzyScore(row.name, asked.query));

const scoredBy = (rows, score, asked) => rows
  .map((row) => ({ row, score: score(row, asked) }))
  .filter((one) => one.score !== null);

function matchesIn(rows, asked) {
  const written = scoredBy(rows, writtenScore, asked);
  if (written.length) return written;
  // Kept below every match as written, whatever the letters scored.
  return scoredBy(rows, looseScore, asked).map(({ row, score }) => ({ row, score: Math.min(score, 100) / 100 }));
}

/** Live before finished, then latest, then by name. */
const byStanding = (left, right) => Number(left.finished) - Number(right.finished)
  || right.at - left.at || left.name.localeCompare(right.name) || left.key.localeCompare(right.key);
const byScore = (left, right) => right.score - left.score || byStanding(left.row, right.row);

/** With nothing typed, what was used last; archived and ended rows wait to be
 *  searched for. */
const recentRows = (rows, finished) => rows.filter((row) => finished || !row.finished).sort(byStanding)
  .map((row) => ({ row, score: 0 }));

function readQuery(text) {
  const query = plain(text).trim();
  return { query, words: wordsOf(query), digits: /^#?(\d+)$/.exec(query)?.[1] ?? null };
}

const ranked = (rows, asked, finished = false) => asked.query
  ? matchesIn(rows, asked).sort(byScore) : recentRows(rows, finished);

/** Every row of one kind that the query finds, best first. `finished` lists
 *  ended and archived rows too when nothing is typed. */
export const rankedRows = (rows, { query, finished } = {}) =>
  ranked(rows, readQuery(query), finished).map(({ row }) => row);

function sectionOf({ id, label }, sources, asked) {
  const found = ranked(sources[id], asked);
  return { id, label, score: found[0]?.score ?? 0, rows: found.map(({ row }) => row) };
}

const cut = ({ id, label, rows }, limit) => ({ id, label, rows: rows.slice(0, limit), total: rows.length });

const uncachedNote = (count) => (count
  ? `Tasks in ${count} ${count === 1 ? "project aren't" : "projects aren't"} stored in this browser yet, so they aren't searched.`
  : "");

const searchesTasks = (tab) => tab === ALL_TAB || tab === "tasks";

/**
 * `{ sections: [{ id, label, rows, total }], note }` for a query and a tab.
 *
 * All shows a few rows of each kind, best kind first, and all of the kinds
 * named in `expanded`; another tab shows its own kind. `note` says which tasks
 * the browser has no copy of, and is empty when it has them all or the tab
 * shows none.
 */
export function searchResults(sources, { query = "", tab = ALL_TAB, expanded = new Set() } = {}) {
  const asked = readQuery(query);
  const kinds = SEARCH_TABS.filter(({ id }) => id !== ALL_TAB && (tab === ALL_TAB || tab === id));
  const sections = kinds.map((kind) => sectionOf(kind, sources, asked))
    .filter(({ rows }) => rows.length)
    .sort((left, right) => right.score - left.score);
  const limit = (section) => (tab === ALL_TAB && !expanded.has(section.id) ? SECTION_ROWS : TAB_ROWS);
  return {
    sections: sections.map((section) => cut(section, limit(section))),
    note: searchesTasks(tab) ? uncachedNote(sources.uncachedProjects) : "",
  };
}
