import { nameText } from "./displayText.js";
import { bytesAsRead } from "./listAnswers.js";

/** The bridge refuses longer facts, bridge/src/voice/screen.rs. */
const SCREEN_BYTES = 2048;
const NAME_BYTES = 120;
const PLACE_BYTES = 64;
const MOST_POSSIBLE = 3;

function shown(row) {
  const { name, spokenName = name, number, kind, project, device } = row;
  return {
    ...(number && { number }), name: nameText(spokenName, NAME_BYTES),
    ...(kind !== "project" && project && { project: nameText(project, PLACE_BYTES) }),
    device: nameText(device, PLACE_BYTES),
  };
}

const present = (entries) => Object.fromEntries(entries.filter(([, value]) => value));

/** What is open on screen, in names, for the model to answer "what project is
 * this?" from. Nothing here is an ID: a change still looks its target up. */
export function screenFacts({ open, unsure, unseen }) {
  const could = (kind) => unsure[kind]?.length && unsure[kind].slice(-MOST_POSSIBLE).map(shown);
  const facts = present([
    ...[["project", open.projects], ["workspace", open.workspaces], ["task", open.tasks], ["agent", open.agents]]
      .map(([kind, row]) => [kind, row && shown(row)]),
    ["project_changed", could("projects")], ["agent_changed", could("agents")], ["unseen", unseen],
  ]);
  return bytesAsRead(facts) <= SCREEN_BYTES ? facts : { unseen: true };
}
