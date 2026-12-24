import { columnsOf } from "../trackerModel.js";
import { sameWords } from "./resolve.js";
import { livesIn } from "./voiceRows.js";

/** Widest first, so a project is looked up on the device already named. */
const PLACES = Object.freeze({ device: "devices", environment: "environments", project: "projects" });

const statuses = Object.freeze({
  agents: () => ["working", "idle", "ended"],
  tasks: ({ taskLists, sources }) => [...new Set([
    ...[...taskLists, {}].flatMap(({ columns }) => columnsOf(columns).map(({ name }) => name)),
    ...sources.tasks.map(({ status }) => status)])],
});

/** The places a name stands for: one when it is certain, and every one of
 * that name otherwise, because a list may span them. */
function placesNamed(value, kind, directory, within) {
  const found = directory.resolve(value, [kind], { orOpen: true, within });
  if (found.row) return { places: [found.row] };
  return found.named ? { places: found.choices } : { refusal: directory.refuse(found) };
}

/** `{ within }` is true for rows in every place the arguments name, or
 * `{ refusal }` says which name was not found and what names there are. */
export function namedPlaces(args, directory) {
  let within = () => true;
  for (const [argument, kind] of Object.entries(PLACES)) {
    if (!args[argument]) continue;
    const { places, refusal } = placesNamed(args[argument], kind, directory, within);
    if (refusal) return { refusal };
    const wider = within;
    within = (row) => wider(row) && places.some((place) => livesIn(row, place));
  }
  return { within };
}

/** `{ status }` as Build writes it, or a refusal that lists those there are. */
export function namedStatus(value, kind, directory) {
  if (!value) return {};
  const known = statuses[kind](directory);
  const status = known.find((name) => sameWords(name, value));
  return status ? { status } : { refusal: { error: "unknown_status", hint: "Use one of these statuses.", choices: known } };
}
