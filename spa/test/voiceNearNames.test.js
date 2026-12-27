import { describe, expect, it } from "vitest";
import { nearNames, resolveVoiceTarget } from "../src/core/voiceAgent/resolve.js";
import { voiceTargetIds } from "../src/core/voiceAgent/targetIds.js";
import { placedRows, publicRow } from "../src/core/voiceAgent/voiceRows.js";

const row = (kind, name, rest = {}) => ({ kind, name, key: `${kind}:${name}`, target: { deviceId: "goblin", key: name }, ...rest });
const tasks = ["Faster task list", "Add a second timer", "Index PDF files", "Print a shopping list"].map((name) => row("task", name));
const agents = ["Relay fixer", "Recipe tester", "Shop builder"].map((name) => row("agent", name));
const projects = ["Harbor Site", "Kettle Recipes", "Lantern Notes", "Icon Set"].map((name) => row("project", name));
const resolve = (value, rows, kinds, rest) => resolveVoiceTarget(value, { rows, kinds, ids: voiceTargetIds(), ...rest });
const names = (rows) => rows.map(({ name }) => name);

describe("a name that is nearly right", () => {
  it.each([
    ["one extra word", "Faster task list review", tasks, "tasks", "Faster task list"],
    ["words run together", "TaskListReviewer", tasks, "tasks", "Faster task list"],
    ["the kind for the last word", "Recipe agent", agents, "agents", "Recipe tester"],
    ["a misheard word", "Cattle Recipes", projects, "projects", "Kettle Recipes"],
    ["a misheard word and the kind", "the cattle recipes project", projects, "projects", "Kettle Recipes"],
    ["part of the name", "Lantern", projects, "projects", "Lantern Notes"],
  ])("offers the real one for %s, and never takes it", (_, said, rows, kind, real) => {
    const found = resolve(said, rows, [kind]);
    expect(found).toMatchObject({ code: "no_exact_match" });
    expect(found).not.toHaveProperty("row");
    expect(found.named).toBeUndefined();
    expect(names(found.choices)).toEqual([real]);
  });

  it("still says the list is not all loaded", () => {
    expect(resolve("Cattle Recipes", projects, ["projects"], { complete: false })).toMatchObject({ code: "incomplete", choices: [projects[1]] });
  });

  it("finds a project agent by a misheard project", () => {
    const agent = row("agent", "Project agent", { aliases: ["Project agent for Kettle Recipes", "Kettle Recipes Project agent"] });
    expect(resolve("Cattle Recipes agent", [...agents, agent], ["agents"]).choices[0]).toBe(agent);
  });
});

it("offers only the few closest, the closest first, and live ones before finished ones as close", () => {
  const many = Array.from({ length: 40 }, (_, at) => row("task", `Paint pier number ${at + 10}`, { finished: at < 20 }));
  const closest = row("task", "Paint the pier numbers");
  const found = nearNames([...many, closest], "Paint the pier number");
  expect(found).toHaveLength(5);
  expect(found[0]).toBe(closest);
  expect(found.slice(1).every(({ finished }) => !finished)).toBe(true);
});

it.each(["Boat Shed", "x", "#", "🚲", "zzzz"])("offers nothing for a name like none of them: %s", (said) => {
  expect(nearNames(projects, said)).toEqual([]);
});

it("retains the full name in voice lists, including the end of a 200-byte project name", () => {
  const prefix = "Å".repeat(98);
  const agents = ["East", "West"].map((end) => row("agent", prefix + end + " Bot", {
    projectName: prefix + end, target: { kind: "agent", deviceId: "goblin", projectId: end, agentId: end, projectAgent: true },
  }));
  const sources = { agents, tasks: [], projects: [], workspaces: [] };
  const { agents: listed } = placedRows(sources, { devices: [], projects: [], environments: [], taskLists: [] });
  const ids = voiceTargetIds();
  expect(listed.map(entry => publicRow(entry, ids).name)).toEqual(names(agents));
  expect(resolve(agents[1].name, listed, ["agents"]).row).toBe(listed[1]);
});
