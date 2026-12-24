import { deviceKey } from "../src/core/deviceKey.js";

/** A made-up account: two devices, many environments, and a project agent with
 * no name of its own in every project. */
export const DEVICES = [{ id: "beast", name: "The Beast" }, { id: "goblin", name: "Goblin" }];

const environments = {
  beast: ["Harbor", "Lantern", "Kettle", "Orchard", "Quarry", "Meadow", "Foundry", "Attic"],
  goblin: ["Kitchen", "Build", "Studio"],
};
const known = { listKnowledge: { projects: { present: true }, workspaces: { present: true } }, resolutionReady: true };

const agent = (id, rest = {}) => ({ id, provider: "claude", state: "idle", watched: true, thread_id: `thread-${id}`, conversation_id: `chat-${id}`, ...rest });

function project(deviceId, environment, id, name, projectAgent = {}) {
  const owner = agent(`agent-${id}`, projectAgent);
  return { key: `${deviceId}:${id}`, projectKey: deviceKey(deviceId, id), id, projectId: id, name, deviceId, kind: "project",
    environment_id: environment, entity_id: `home-${id}`, projectRoster: { agents: [owner], pinned_agent_id: owner.id } };
}

/** One device's feed, with a project agent of no name in each named project. */
export const feedOf = (deviceId, names) => ({ devices: { [deviceId]: known }, items: [], runs: [], workspaces: [],
  projects: names.map((name, index) => project(deviceId, "Build", `p${index}`, name, { thread_generation_revision: 1 })) });

export const task = (id, number, title, status = "backlog", rest = {}) => ({ id, number, title, status, ...rest });

export function madeUpAccount() {
  const projects = [
    project("beast", "Harbor", "harbor", "Harbor Site", { working: true }),
    project("beast", "Lantern", "lantern", "Lantern Notes"),
    project("beast", "Kettle", "kettle", "Kettle Recipes"),
    project("goblin", "Kitchen", "kettle2", "Kettle Recipes"),
    project("goblin", "Build", "relay", "Relay Tools"),
    project("goblin", "Build", "icons", "Icon Set"),
  ];
  return {
    feed: { devices: { beast: known, goblin: known }, items: [], runs: [], workspaces: [], projects },
    environments: Object.fromEntries(Object.entries(environments).map(([deviceId, names]) =>
      [deviceId, names.map((name) => ({ id: name, name, deviceId }))])),
    tasks: {
      harbor: [task("h1", 11, "Fix the ferry times", "in_progress", { assignee: { kind: "project_agent" } }), task("h2", 12, "Add a tide chart")],
      relay: [task("r1", 4, "Retry dropped links", "in_review", { has_pending_asks: true }), task("r2", 5, "Name the ports", "done")],
      lantern: [], kettle: [], kettle2: [], icons: [],
    },
  };
}
