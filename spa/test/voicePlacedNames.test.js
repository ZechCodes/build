import { describe, expect, it } from "vitest";
import { resolveVoiceTarget } from "../src/core/voiceAgent/resolve.js";
import { voiceTargetIds } from "../src/core/voiceAgent/targetIds.js";

const KINDS = { agent: "agents", task: "tasks", workspace: "workspaces", project: "projects" };
const row = (kind, name, project, device, rest = {}) => ({ kind, name, project, device, qualified: `${name} · ${project} · ${device}`,
  key: [kind, name, project, device].join(), target: { deviceId: device, key: [name, project].join() }, ...rest });
const agent = (...parts) => row("agent", ...parts);
const placesOf = (rows) => rows.flatMap(({ project, device }) => [project, device]);
const resolve = (said, rows, rest) => resolveVoiceTarget(said, { rows, kinds: [...new Set(rows.map(({ kind }) => KINDS[kind]))],
  places: placesOf(rows), ids: voiceTargetIds(), ...rest });

const fixer = agent("Relay fixer", "Build Relay", "Goblin");
const tester = agent("Recipe tester", "Kettle Recipes", "The Beast");
const others = [tester, agent("Shop builder", "Harbor Site", "Goblin")];

describe("a full name said with its own place", () => {
  it.each([
    "Build Relay fixer", "Relay fixer in Build Relay", "Relay fixer on Goblin", "Build Relay's Relay fixer", "Goblin Relay fixer",
    "the Relay fixer agent in the Build Relay project on Goblin", "Relay fixer from Build", "relay-fixer (build-relay)", "on Goblin, Relay fixer",
    "BuildRelay Relay fixer",
  ])("is that target: %s", (said) => {
    expect(resolve(said, [fixer, ...others])).toEqual({ row: fixer });
  });

  it.each(["Recipe tester on the Beast", "Recipe tester on Beast"])(
    "hears a device with or without its article: %s", (said) => {
      expect(resolve(said, [fixer, ...others])).toEqual({ row: tester });
    });

  it("needs no article, whether the name or another place has one", () => {
    const watch = agent("The night watch", "Beast Tools", "Goblin");
    expect(resolve("Night watch in Beast Tools", [watch, ...others])).toEqual({ row: watch });
    expect(resolve("The night watch on Beast", [watch, ...others])).toMatchObject({ code: "no_exact_match" });
  });

  it.each(["agent", "task", "workspace"])("works for each kind of target: %s", (kind) => {
    const target = row(kind, "Paint the pier", "Harbor Site", "Goblin");
    const rows = [target, row(kind, "Paint the boat", "Harbor Site", "Goblin")];
    for (const said of ["Harbor Site Paint the pier", `the ${kind} Paint the pier in Harbor Site`, "Paint the pier on Goblin"]) {
      expect(resolve(said, rows)).toEqual({ row: target });
    }
  });

  it("takes a task's number and a project agent's other names", () => {
    const task = row("task", "Paint the pier", "Harbor Site", "Goblin", { number: 12 });
    expect(resolve("#12 in Harbor Site", [task])).toEqual({ row: task });
    const lead = agent("Project agent", "Harbor Site", "Goblin", { aliases: ["Project agent", "Harbor Site Project agent"] });
    expect(resolve("the project agent in Harbor Site", [fixer, lead])).toEqual({ row: lead });
  });

  it.each([
    ["Чинильщик в Маяк", "Чинильщик", "Маяк", null],
    ["Маяк Чинильщик", "Чинильщик", "Маяк", "row"],
    ["Café Søren réparateur", "Réparateur", "Cafe\u0301 Søren", "row"],
    ["المصلح المنارة", "المصلح", "المنارة", "row"],
    ["灯塔 修复员", "修复员", "灯塔", "row"],
  ])("reads names in other scripts: %s", (said, name, project, match) => {
    const target = agent(name, project, "Goblin");
    const found = resolve(said, [target, ...others]);
    expect(found).toEqual(match ? { row: target } : { code: "no_exact_match", choices: [target] });
  });
});

describe("a name that is not certain", () => {
  const twin = agent("Relay fixer", "Harbor Site", "The Beast");

  it("tells two of the same name apart by the place that was said", () => {
    expect(resolve("Relay fixer in Harbor Site", [fixer, twin])).toEqual({ row: twin });
    expect(resolve("Build Relay fixer", [fixer, twin])).toEqual({ row: fixer });
    expect(resolve("Relay fixer", [fixer, twin])).toMatchObject({ code: "ambiguous", choices: [fixer, twin] });
  });

  it("asks when several fit", () => {
    const beside = agent("Relay fixer", "Lantern Notes", "Goblin");
    expect(resolve("Relay fixer on Goblin", [fixer, twin, beside])).toEqual({ code: "ambiguous", named: true, choices: [fixer, beside] });
    const short = agent("Fixer", "Build Relay", "Goblin");
    expect(resolve("Fixer in Build Relay on Goblin", [fixer, short])).toEqual({ row: short });
    expect(resolve("Build Relay fixer", [fixer, short])).toMatchObject({ code: "ambiguous", choices: [fixer, short] });
  });

  it("lets a full name win over one that needs extra words", () => {
    const whole = agent("Build Relay fixer", "Harbor Site", "Goblin");
    expect(resolve("Build Relay fixer", [fixer, whole])).toEqual({ row: whole });
    expect(resolve("Build Relay fixer in Harbor Site", [fixer, whole])).toEqual({ row: whole });
  });

  it("hears an agent named after its project, with or without more words", () => {
    const named = agent("Build Relay reviewer", "Build Relay", "Goblin");
    expect(resolve("Build Relay reviewer in Build Relay", [fixer, named])).toEqual({ row: named });
    expect(resolve("reviewer in Build Relay", [fixer, named])).toMatchObject({ code: "no_exact_match" });
    const same = agent("Harbor Site", "Harbor Site", "Goblin");
    expect(resolve("Harbor Site on Goblin", [same])).toEqual({ row: same });
  });

  it("does not take a project's name for an agent whose name is part of it", () => {
    const relay = agent("Relay", "Build Relay", "Goblin");
    for (const said of ["Build Relay", "Build Relay on Goblin", "the Build Relay agent"]) {
      expect(resolve(said, [relay])).toMatchObject({ code: "no_exact_match" });
    }
    expect(resolve("Relay in Build Relay", [relay])).toEqual({ row: relay });
  });

  it.each([
    "Relay fixer in Harbor Site", "Harbor Site Relay fixer", "Relay fixer on the Beast", "Relay fixer in Build Relay on the Beast",
    "Relay fixer two", "new Relay fixer", "Relay fixer or Shop builder", "Relay the fixer", "Relay fixer task", "Relay fixers in Build Relay",
  ])("never takes a word that belongs to neither: %s", (said) => {
    const found = resolve(said, [fixer, ...others]);
    expect(found.code).toBe("no_exact_match");
    expect(found.choices).toContain(fixer);
  });

  it("never takes another project's whole name for part of its own", () => {
    const places = ["Build Relay", "Build", "Goblin"];
    for (const said of ["Build Shop fixer", "Shop fixer in Build", "Shop fixer in Build on Goblin"]) {
      const target = agent("Shop fixer", "Build Relay", "Goblin");
      expect(resolve(said, [target], { places })).toMatchObject({ code: "no_exact_match" });
      expect(resolve(said, [target], { places: ["Build Relay", "Goblin"] })).toEqual({ row: target });
    }
    expect(resolve("Build Relay fixer", [fixer], { places })).toEqual({ row: fixer });
  });

  it("asks when a project could be meant as well as something in it", () => {
    const project = row("project", "Harbor Site", "Harbor Site", "Goblin");
    const workspace = row("workspace", "Harbor Site", "Harbor Site", "Goblin");
    expect(resolve("Harbor Site on Goblin", [project, workspace])).toMatchObject({ code: "ambiguous", choices: [project, workspace] });
  });

  it("does not choose from a list that is not all loaded", () => {
    expect(resolve("Build Relay fixer", [fixer, ...others], { complete: false }))
      .toEqual({ code: "incomplete", named: true, choices: [fixer] });
  });
});

/** The only target that comes near is never the one that was said. */
describe("a wrong target that is the only one near", () => {
  const refuses = (said, target, places) => {
    const found = resolve(said, [target].flat(), { places: [...placesOf([target].flat()), ...places] });
    expect(found.row).toBeUndefined();
    expect(["no_exact_match", "ambiguous"]).toContain(found.code);
  };
  const task = (number, project, device) => row("task", "Paint the pier", project, device, { number });

  it.each([
    ["the Shop agent", agent("Agent", "Shop", "Goblin")],
    ["the Shop", agent("The", "Shop", "Goblin")],
    ["Shop's agent", agent("S", "Shop", "Goblin")],
    ["Shop's tester", agent("S tester", "Shop", "Goblin")],
    ["the project in Shop", agent("Project", "Shop", "Goblin")],
    ["Shop S", agent("S", "Shop", "Goblin")],
  ])("needs more of a name than a word that says nothing: %s", (said, target) => {
    refuses(said, target, []);
    expect(resolve(target.name, [target])).toEqual({ row: target });
  });

  it.each([
    ["the Build project", agent("Build", "Relay", "Goblin"), "Build"],
    ["Build Relay", agent("Build", "Relay Tools", "Goblin"), "Build Relay"],
    ["Fixer in Harbor Studio", agent("Fixer", "Harbor", "Ana's Studio"), "Harbor Studio"],
    ["task 2 in Build 3", task(2, "Build", "Studio 3"), "Build 3"],
    ["Build 3 #12", task(312, "Build", "Goblin"), "Build 3"],
    ["Fixer in Project Atlas", agent("Fixer", "Atlas Tools", "Goblin"), "Project Atlas"],
    ["Fixer in Agent", agent("Fixer", "Shop", "Goblin"), "Agent"],
    ["Fixer on S", agent("Fixer", "Shop", "Goblin"), "S"],
    ["Fixer in Port of Call", agent("Fixer", "Port Call Center", "Goblin"), "Port of Call"],
    ["Shop Goblin", row("project", "Shop", undefined, "Goblin", { qualified: "Shop · Goblin" }), "Shop Goblin"],
    ["Relay fixer in Shop", fixer, "Shop"],
    ["Relay fixer in Relay", fixer, "Relay"],
    ["Build's fixer", agent("Fixer", "Build S", "Goblin"), "Build"],
    ["Build Relay fixer", agent("Relay fixer", "Build", "Goblin"), "Build Relay"],
  ])("hears another place's whole name: %s", (said, target, place) => refuses(said, target, [place]));

  it.each([
    ["Device tester", agent("Tester", "Shop", "Goblin")],
    ["Project planner in Shop", agent("Planner", "Shop", "Goblin")],
    ["the Planner project", agent("Planner", "Project Atlas", "Goblin")],
    ["Planner on the Shop device", agent("Planner", "Shop", "Goblin")],
    ["the Harbor Site project", agent("Harbor Site", "Harbor Site", "Goblin")],
    ["Team S", agent("Team", "Shop", "Goblin")],
    ["Team S in Shop", agent("Team", "Shop", "Goblin")],
    ["Shop S team", agent("Team", "Shop", "Goblin")],
    ["Agent fixer S in Shop", agent("Fixer", "Shop", "Goblin")],
    ["Fixer 2", agent("Fixer", "Shop", "Studio 2")],
    ["Fixer 2 in Shop", agent("Fixer", "Shop", "Studio 2")],
    ["Fixer X", agent("Fixer", "Model X", "Goblin")],
    ["task 3 12 in Build", task(312, "Build", "Goblin")],
    ["Relay fixer in Attic", fixer],
    ["in Shop on Goblin", agent("Shop", "Harbor Site", "Goblin")],
    ["the agent in the Shop on Goblin", agent("Shop", "Harbor Site", "Goblin")],
    ["Fixer in the", agent("Fixer", "Shop", "Goblin")],
    ["Reparateur in Cafe", agent("Réparateur", "Café", "Goblin")],
  ])("leaves no word unexplained: %s", (said, target) => refuses(said, target, []));

  it.each([
    ["Relay fixer in Build Relay", agent("Fixer", "Build Relay", "Goblin")],
    ["Build fixer in Relay", agent("Fixer", "Build Relay", "Goblin")],
    ["Harbor fixer Site", agent("Fixer", "Harbor Site", "Goblin")],
    ["Shop fixer in Shop", agent("Fixer", "Shop", "Goblin")],
  ])("hears each place once and in one piece: %s", (said, target) => refuses(said, target, []));

  it("asks when a longer name that was said belongs to something somewhere else", () => {
    const short = agent("Fixer", "Build Relay", "Goblin");
    const elsewhere = agent("Relay fixer", "Harbor Site", "The Beast");
    expect(resolve("Relay fixer on Goblin", [short, elsewhere])).toEqual({ code: "ambiguous", named: true, choices: [short, elsewhere] });
    expect(resolve("Fixer on Goblin", [short, elsewhere])).toEqual({ row: short });
  });

  it("takes a workspace that was said for that workspace, never for part of a project", () => {
    const target = agent("Fixer", "Relay Tools", "Goblin");
    expect(resolve("Fixer in Relay", [target])).toEqual({ row: target });
    expect(resolve("Fixer in Relay", [target], { rooms: ["Relay"] })).toMatchObject({ code: "no_exact_match" });
    const near = agent("Fixer", "Harbor", "Ana's Studio");
    expect(resolve("Fixer in Harbor Studio", [near])).toEqual({ row: near });
    expect(resolve("Fixer in Harbor Studio", [near], { rooms: ["Harbor Studio"] })).toMatchObject({ code: "no_exact_match" });
    expect(resolve("Relay Tools fixer", [target], { rooms: ["Relay", "relay-tools-fixer"] })).toEqual({ row: target });
  });

  it("takes no agent called Relay project for the Build Relay project", () => {
    const target = agent("Relay project", "Build Relay", "Goblin");
    refuses("the Build Relay project", target, []);
    expect(resolve("Relay project in Build Relay", [target])).toEqual({ row: target });
  });

  it("takes no words in the order Build writes them for one target when they are also another's name and place", () => {
    const project = (name, device) => row("project", name, undefined, device, { qualified: `${name} · ${device}` });
    const projects = [project("Studio Release", "Harbor"), project("Harbor Studio", "Release")];
    refuses("Harbor Studio Release", projects, ["Studio Release", "Harbor Studio", "Harbor", "Release"]);
    const agents = [agent("tester Tools", "Shop", "Goblin"), agent("Shop", "tester", "Tools")];
    refuses("Shop tester Tools", agents, []);
  });

  it("does not take a place for part of another because its name is also in a third", () => {
    const target = agent("Fixer", "Relay Tools", "Relay Studio");
    const places = [...placesOf([target]), "Relay"];
    expect(resolve("Fixer in Relay on Relay Studio", [target], { places })).toMatchObject({ code: "no_exact_match" });
  });
});

describe("a target that is certain beside others like it", () => {
  it("picks the longer name when its place was said in full", () => {
    const short = agent("Fixer", "Build Relay", "Goblin");
    expect(resolve("Relay fixer in Build Relay", [short, fixer])).toEqual({ row: fixer });
  });

  it("finds a name that is also part of its place, before or after it", () => {
    const relay = agent("Relay", "Build Relay", "Goblin");
    expect(resolve("Build Relay Relay", [relay])).toEqual({ row: relay });
    expect(resolve("Relay in Build Relay", [relay])).toEqual({ row: relay });
  });

  it("tells devices apart", () => {
    const [first, second] = ["Goblin", "The Beast"].map((device) => agent("Fixer", "Shop", device));
    expect(resolve("Fixer in Shop", [first, second])).toMatchObject({ code: "ambiguous" });
    expect(resolve("Fixer in Shop on Beast", [first, second])).toEqual({ row: second });
  });

  it("asks when a project has the name of the device that was said", () => {
    const rows = [agent("Fixer", "Studio", "Studio"), agent("Fixer", "Shop", "Studio")];
    expect(resolve("Fixer on the Studio device", rows)).toMatchObject({ code: "ambiguous", choices: rows });
  });

  it("asks when the same words are also a target in another place", () => {
    const build = agent("Relay fixer", "Build", "Goblin");
    expect(resolve("Build Relay fixer", [fixer, build])).toMatchObject({ code: "ambiguous", choices: [fixer, build] });
    expect(resolve("Relay fixer in Build Relay", [fixer, build])).toEqual({ row: fixer });
    expect(resolve("Relay fixer in Build", [fixer, build])).toEqual({ row: build });
    const tools = agent("Tools", "Harbor Studio", "Goblin");
    const longer = agent("Studio Tools", "Harbor Studio", "Studio Tools");
    expect(resolve("Harbor Studio Tools", [tools, longer])).toMatchObject({ code: "ambiguous" });
  });

  it("asks when a name of a single letter could be meant as well", () => {
    const rows = [agent("S", "Shop", "Goblin"), agent("Shop", "S", "Goblin")];
    expect(resolve("Shop S", rows)).toMatchObject({ code: "ambiguous", choices: rows });
  });

  it("hears a possessive in a name and after a place", () => {
    const target = agent("Ana's helper", "Shop", "Ben’s Studio");
    for (const said of ["Shop's Ana's helper", "Ana’s helper on Ben's Studio", "Ben's Studio's Ana's helper"]) {
      expect(resolve(said, [target])).toEqual({ row: target });
    }
  });

  it("takes a number or a single letter with the whole name of its place", () => {
    const target = agent("Fixer", "Model X", "Studio 2");
    for (const said of ["Fixer in Model X", "Fixer on Studio 2", "the Model X project's Fixer", "Fixer on the Studio 2 device"]) {
      expect(resolve(said, [target])).toEqual({ row: target });
    }
    const task = row("task", "Paint the pier", "Build 3", "Goblin", { number: 12 });
    expect(resolve("Build 3 #12", [task], { places: ["Build", "Build 3", "Goblin"] })).toEqual({ row: task });
  });
});
