import { describe, expect, it, vi } from "vitest";
import { openSpace } from "../src/core/spaces.js";
import {
  allProjects, newProjectFields, projectListChanging, projectsListed, projectVisible, registerSpaceProjects, spaceChoices,
  spaceFeed, subscribeSpaceView, watchSpaceSelection,
} from "../src/core/spaceView.js";

vi.mock("../src/core/spaces.js", () => {
  const state = { spaces: [{id:"default"}, {id:"work"}], openId:"default" };
  const listeners = new Set();
  return {
    readSpaces: () => state,
    supportsSpaces: id => id !== "old",
    projectSpaceId: project => project.space_id || "default",
    subscribeSpaces(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    openSpace(id) { state.openId = id; listeners.forEach(fn => fn(state)); },
  };
});

describe("space projection", () => {
  it("filters every board collection before rollups, never mutating the cache", () => {
    const projects = [{id:"p"}, {id:"q", space_id:"work"}, {id:"r", space_id:"unreadable"}];
    const rows = ["p","q","r","pending"].map(project_id => ({project_id}));
    const fields = ["plans","runs","pending","externalWorktrees","workspaces","items"];
    const feed = { projects, ...Object.fromEntries(fields.map(field => [field, rows])) };
    registerSpaceProjects("d",projects);
    registerSpaceProjects("old",[{id:"q"}]);
    expect(projectVisible("old","q")).toBe(true);
    expect(projectVisible("d","q")).toBe(false);
    expect(spaceChoices().at(-1)).toMatchObject({id:"unreadable",locked:true});
    for (const field of fields) expect(spaceFeed("d",feed)[field]).toEqual([rows[0]]);
    expect(spaceFeed("d",feed).projects).toEqual([projects[0]]);
    expect(rows).toHaveLength(4);
    expect(allProjects("d")).toEqual(projects);
  });

  it("settles pending links without publishing repeated writes of the same project list", () => {
    const id = "repeated";
    const changed = vi.fn();
    const retry = vi.fn();
    registerSpaceProjects(id, [{ id: "a" }]);
    const off = subscribeSpaceView(changed);
    try {
      for (let pass = 0; pass < 5; pass++) {
        projectListChanging(id);
        expect(projectsListed(id)).toBe(false);
        registerSpaceProjects(id, [{ id: "a" }]);
        expect(projectsListed(id)).toBe(true);
      }
      expect(changed).not.toHaveBeenCalled();

      projectListChanging(id);
      expect(projectsListed(id, retry)).toBe(false);
      projectListChanging(id);
      registerSpaceProjects(id, [{ id: "a" }]);
      expect(retry).toHaveBeenCalledOnce();
      expect(changed).not.toHaveBeenCalled();

      projectListChanging(id);
      registerSpaceProjects(id, [{ id: "a" }, { id: "fresh" }]);
      expect(changed).toHaveBeenCalledOnce();
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      off();
      registerSpaceProjects(id, null);
    }
  });

  it("invalidates synchronously on a switch or reassignment and scopes creation", () => {
    const stop = watchSpaceSelection();
    const changed = vi.fn();
    const off = subscribeSpaceView(changed);
    registerSpaceProjects("other",[{id:"p",space_id:"work"}]);
    openSpace("work");
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({switched:true}));
    expect(projectVisible("other","p")).toBe(true);
    expect(newProjectFields("other")).toEqual({space_id:"work"});
    expect(newProjectFields("old")).toEqual({});
    registerSpaceProjects("other",[{id:"p"}]);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({removed:true}));
    expect(projectVisible("other","p")).toBe(false);
    openSpace("unknown");
    expect(spaceChoices().at(-1)).toMatchObject({id:"unknown",locked:true});
    off(); stop();
  });
});

it("redacts hidden project and workspace references including link labels in text previews", async () => {
  const { expandReferences, plainReferences } = await import("../src/core/markdownLinks.js");
  const { referenceResolver } = await import("../src/core/referenceIndex.js");
  openSpace("default");
  registerSpaceProjects("links", [{ id:"p",name:"HiddenProject",space_id:"work", projectRoster:{ agents:[{id:"HiddenAgent"}] } }], [
    { id:"w",name:"HiddenWorkspace",project_id:"p" }, { id:"amp",name:"Hidden&Work",project_id:"p" }
  ]);
  const resolver = referenceResolver();
  expect(expandReferences("[[Hidden&amp;Work:path]]", resolver)).not.toContain("Hidden");
  for (const ref of ["@agent:HiddenAgent", "@project:HiddenProject", "@workspace:HiddenWorkspace", "[[HiddenWorkspace:path]]"]) {
    expect(expandReferences(ref,resolver)).not.toContain("Hidden");
    expect(plainReferences(ref,resolver)).not.toContain("Hidden");
    expect(plainReferences("[Hidden label]("+ref+")",resolver)).not.toContain("Hidden");
  }
});

it("repaints written links when a hidden workspace becomes known", async () => {
  const { holdReferenceSources, referenceIndexVersion, referenceResolver } = await import("../src/core/referenceIndex.js");
  const { plainReferences } = await import("../src/core/markdownLinks.js");
  const projects = [{id:"p", name:"Elsewhere", space_id:"work"}];
  openSpace("default");
  registerSpaceProjects("late",projects);
  holdReferenceSources({});
  const prior = referenceIndexVersion();
  registerSpaceProjects("late",projects,[{id:"w",root:"/home/HiddenFolder",project_id:"p"}]);
  holdReferenceSources({});
  expect(referenceIndexVersion()).toBeGreaterThan(prior);
  expect(plainReferences("@workspace:HiddenFolder",referenceResolver())).toBe("Private reference");
});

it("keeps missing owners visible only when the account has no other known space", async () => {
  const {readSpaces} = await import("../src/core/spaces.js");
  for (const id of ["d","other","old","links","late"]) registerSpaceProjects(id,null);
  const state = readSpaces();
  state.spaces = [{id:"default"}];
  openSpace("default");
  registerSpaceProjects("new",[]);
  expect(projectVisible("new","gone")).toBe(true);
  registerSpaceProjects("elsewhere",[{id:"q",space_id:"unreadable"}]);
  expect(projectVisible("new","gone")).toBe(false);
  expect(projectVisible("old","gone")).toBe(false);
  registerSpaceProjects("elsewhere",null);
  state.spaces.push({id:"empty"});
  expect(projectVisible("new","gone")).toBe(false);
});

it("delivers the new space to the router and feed even if a prior listener throws", () => {
  const redraw = vi.fn();
  const stop = watchSpaceSelection(redraw);
  const broken = subscribeSpaceView(() => { throw new Error("Broken observer"); });
  const router = vi.fn();
  const off = subscribeSpaceView(router);
  try {
    openSpace("alternate");
    expect(router).toHaveBeenCalledWith(expect.objectContaining({ switched: true }));
    expect(redraw).toHaveBeenCalledOnce();
  } finally {
    off();
    broken();
    stop();
    openSpace("default");
  }
});

it("skips a listener that an earlier one removed, as when a switch closes its page", () => {
  const page = vi.fn();
  let closePage;
  const router = subscribeSpaceView(() => closePage());
  closePage = subscribeSpaceView(page);
  const stop = watchSpaceSelection();
  try {
    openSpace("alternate");
    expect(page).not.toHaveBeenCalled();
  } finally {
    stop();
    router();
    openSpace("default");
  }
});
