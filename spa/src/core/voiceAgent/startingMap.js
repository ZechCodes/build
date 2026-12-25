import { displayText } from "./displayText.js";
import { mostThatFit } from "./listAnswers.js";
import { livesIn } from "./voiceRows.js";

/** The bridge refuses a longer map, bridge/src/voice/starting_map.rs. */
const MAP_BYTES = 2048;
const NAME_BYTES = 64;

const nameOf = ({ name }) => displayText(name.replace(/\p{Cc}+/gu, " ").toWellFormed(), NAME_BYTES);

function nested({ devices, environments, projects }) {
  const projectsIn = (home) => projects.filter((row) => livesIn(row, home)).map(nameOf);
  const homeless = (row) => !environments.some((environment) => livesIn(row, environment));
  return devices.map((device) => {
    const unplaced = projects.filter((row) => livesIn(row, device) && homeless(row)).map(nameOf);
    return {
      name: nameOf(device),
      environments: environments.filter((row) => livesIn(row, device))
        .map((environment) => ({ name: nameOf(environment), projects: projectsIn(environment) })),
      ...(unplaced.length && { projects: unplaced }),
    };
  });
}

const ofKind = (rows, kind) => rows.filter((row) => row.kind === kind);

/** The names of the user's devices, environments and projects, nested as they
 * are in Build, for the model to know before anyone speaks. Projects are the
 * first to be left out when all of it does not fit. */
export function startingMap({ sources, unloaded }) {
  const rows = [...sources.devices, ...sources.environments, ...sources.projects.filter(({ target }) => !target.archived)];
  const loaded = !unloaded.projects.length && !unloaded.environments.length;
  return mostThatFit(rows, (shown) => ({
    devices: nested({ devices: ofKind(shown, "device"), environments: ofKind(shown, "environment"), projects: ofKind(shown, "project") }),
    complete: loaded && shown.length === rows.length,
  }), MAP_BYTES);
}
