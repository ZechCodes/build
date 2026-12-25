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
