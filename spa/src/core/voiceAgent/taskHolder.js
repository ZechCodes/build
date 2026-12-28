// Whose tasks the user means: one agent's, those that nobody has, or anyone's.

import { sameWords } from "./resolve.js";
import { workersOf } from "./voiceRows.js";

const NOBODY = ["nobody", "no one", "none", "unassigned"];
const ANYONE = ["anyone", "anybody", "everyone", "everybody", "any", "all"];

export const isOneOf = (words, value) => words.some((word) => sameWords(word, value));
export const isNoOneAgent = (value) => isOneOf([...NOBODY, ...ANYONE], value);

/** `{ agent }`, whose `has` is true for whoever has the tasks that are meant,
 * as `assigneeOf` a task says it. */
export function agentNamed(value, directory, options) {
  if (isOneOf(NOBODY, value)) return { agent: { words: " that nobody has", has: (holder) => !holder } };
  if (isOneOf(ANYONE, value)) return { agent: { words: "", has: () => true } };
  const found = directory.addressee(value, options);
  if (!found.row) return { refusal: directory.refuse(found) };
  const { row } = found;
  const workers = new Set(workersOf(row));
  return { agent: { row, words: ` of ${row.name}`, has: (holder) => workers.has(holder) } };
}
