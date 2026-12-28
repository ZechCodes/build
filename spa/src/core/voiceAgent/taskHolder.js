// Whose tasks the user means: one agent's, those that nobody has, or anyone's.

import { displayText } from "./displayText.js";
import { refused } from "./refusals.js";
import { sameWords } from "./resolve.js";
import { workersOf } from "./voiceRows.js";

const NOBODY = ["nobody", "no one", "none", "unassigned"];
const ANYONE = ["anyone", "anybody", "everyone", "everybody", "any", "all"];

export const isOneOf = (words, value) => words.some((word) => sameWords(word, value));
export const isNoOneAgent = (value) => isOneOf([...NOBODY, ...ANYONE], value);

/** An agent whose real name is one of those words. Which is meant only the user knows. */
function agentOfThatName(value, directory, options) {
  const { row, named, choices = [] } = directory.addressee(value, options);
  const agents = [row, ...(named ? choices : [])].filter(Boolean);
  return agents.length > 0 && { refusal: { ...refused("name_or_word", displayText(value)), error: "ambiguous", choices: agents.map(directory.describe) } };
}

const NO_ONE_AGENT = [
  { words: NOBODY, agent: { words: " that nobody has", has: (holder) => !holder } },
  { words: ANYONE, agent: { words: "", has: () => true } },
];

/** `{ agent }`, whose `has` is true for whoever has the tasks that are meant,
 * as `assigneeOf` a task says it. */
export function agentNamed(value, directory, options) {
  const word = NO_ONE_AGENT.find(({ words }) => isOneOf(words, value));
  if (word) return agentOfThatName(value, directory, options) || { agent: word.agent };
  const found = directory.addressee(value, options);
  if (!found.row) return { refusal: directory.refuse(found) };
  const { row } = found;
  const workers = new Set(workersOf(row));
  return { agent: { row, words: ` of ${row.name}`, has: (holder) => workers.has(holder) } };
}
