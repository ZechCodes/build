// @vitest-environment jsdom
// The project's rail, wired for real (#274): the cells core/directoryRail.js
// draws, and the Tasks count read off the project's cached task list — the
// unread of every watched task in the project (#104), painted from the cache
// with no machine asked.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task } from "./trackerWireFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { mountProjectRail } = await import("../src/core/projectRail.js");
const { writeTasksRecord } = await import("../src/core/trackerCache.js");
const { wipeCache, writeCached } = await import("../src/core/localCache.js");
const { libraryAddress } = await import("../src/core/projectPages/records.js");
const { libraryOf } = await import("./projectPages/libraryFixture.js");

const route = { name: "project", deviceId: "dev-1", projectId: "p-1" };
const context = { deviceId: "dev-1", rpc: vi.fn() };

let rail, selected, navigate;
const host = () => document.querySelector("#dir-rail");
const count = () => host().querySelector("[data-tab=tasks] .dirtab-count").textContent;

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = '<nav id="dir-rail"></nav>';
  navigate = vi.fn();
  selected = [];
  rail = mountProjectRail(host(), { route, context, onSelect: (tab) => selected.push(tab), navigate });
});

afterEach(() => rail.dispose());

describe("the project rail, wired", () => {
  it("names project workspace actions without a redundant Terminal entry", () => {
    rail.dispose();
    rail = mountProjectRail(host(), { route, context, onSelect: vi.fn(), navigate: vi.fn() });
    rail.paint("tasks");
    const tabs = [...host().querySelectorAll('[role="tab"]')];
    expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual(["Tasks", "Changes", "Files"]);
    expect(host().querySelector("[data-rail-terminal]")).toBeNull();
    const settings = host().querySelector("[data-rail-settings]");
    expect(settings.getAttribute("aria-label")).toBe("Project settings");
    expect(settings.title).toBe("Project settings");
  });

  it("offers Changes and Files after Tasks with their sidebar toggle", () => {
    rail.paint("files");
    expect([...host().querySelectorAll("[data-tab]")].map((tab) => tab.dataset.tab)).toEqual(["tasks", "changes", "files"]);
    expect(host().querySelector("[data-tab=files]").getAttribute("aria-selected")).toBe("true");
    expect(host().querySelector("[data-sidebar-toggle]")).not.toBeNull();
    rail.paint("changes");
    expect(host().querySelector("[data-tab=changes]").getAttribute("aria-selected")).toBe("true");
    expect(host().querySelector("[data-sidebar-toggle]")).not.toBeNull();
    rail.paint("tasks");
    expect(host().querySelector("[data-sidebar-toggle]")).toBeNull();
  });
  it("adds, renames and removes page tabs as the library changes, with their names as text", async () => {
    const place = { deviceId: "dev-1", projectId: "p-1" };
    const [assets] = libraryOf().pages;
    const labels = () => [...host().querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-label"));
    rail.paint("page:assets");
    await writeCached(libraryAddress(place), libraryOf({ pages: [assets, { ...assets, id: "notes", title: "<b>Notes", icon: "<img>" }] }));
    await vi.waitFor(() => expect(labels()).toEqual(["Tasks", "Changes", "Files", "Assets", "<b>Notes"]));
    expect(host().querySelector("b, img")).toBeNull();
    const tab = host().querySelector('[data-tab="page:assets"]');
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(host().querySelector("[data-sidebar-toggle]")).toBeNull();
    host().querySelector('[data-tab="page:notes"]').click();
    expect(selected).toEqual(["page:notes"]);

    tab.focus();
    await writeCached(libraryAddress(place), libraryOf({ pages: [] }));
    await vi.waitFor(() => expect(labels()).toEqual(["Tasks", "Changes", "Files"]));
    expect(document.activeElement.dataset.tab).toBe("tasks");
  });
  it("counts the project's watched unread on the Tasks icon, across repaints and record moves", async () => {
    await writeTasksRecord("dev-1", "p-1", {
      tasks: [
        task({ number: 1, id: "i1", status: "in_progress", watched: true, unread_count: 2 }),
        task({ number: 2, id: "i2", status: "ready", unread_count: 9 }),
        task({ number: 3, id: "i3", status: "done", watched: true, unread_count: 4 }),
      ],
      columns: columns(),
    });
    rail.paint("tasks");
    await vi.waitFor(() => expect(count()).toBe("2"));

    // Settings is no face of the project; the count stands anyway.
    rail.paint("settings");
    expect(count()).toBe("2");
    expect(host().querySelector("[data-tab][aria-selected=true]")).toBeNull();
    expect(host().querySelector("[data-rail-menu] .dirtab-count").textContent).toBe("2");

    await writeTasksRecord("dev-1", "p-1", { tasks: [task({ number: 1, id: "i1", watched: true, unread_count: 0 })], columns: columns() });
    await vi.waitFor(() => expect(count()).toBe(""));
  });

  it("keeps a Tasks pill through repaints and starts a fresh one in another project", () => {
    const keys = () => [...host().querySelectorAll(".dirtab-count")].map((badge) => badge.dataset.pillKey);
    rail.paint("tasks");
    const first = keys();
    rail.paint("files");
    expect(keys()).toEqual(first);
    rail.dispose();
    rail = mountProjectRail(host(), { route: { ...route, projectId: "other" }, context, onSelect: vi.fn(), navigate });
    rail.paint("tasks");
    expect(keys().some((key) => first.includes(key))).toBe(false);
  });

  it("hands a press on a face to the surface", () => {
    rail.paint("tasks");
    host().querySelector("[data-tab=files]").click();
    expect(selected).toEqual(["files"]);
  });

  it("opens the project's settings on the route's machine", () => {
    rail.paint("tasks");
    const cog = host().querySelector("[data-rail-settings]");
    cog.click();
    expect(navigate).toHaveBeenCalledWith({ name: "project", projectId: "p-1", deviceId: "dev-1", tab: "settings" }, { trigger: cog });
    expect(selected).toEqual([]);
  });

  it("keeps Settings in the row on the settings page, marked as the page", () => {
    rail.paint("settings");
    const cog = host().querySelector("[data-rail-settings]");
    expect(cog.getAttribute("aria-current")).toBe("page");
    expect(cog.getAttribute("aria-label")).toBe("Project settings");
  });

  // A task's page is a page OF the Tasks face, so an arrow there navigates to
  // the project page, and the app takes the task page down before it stands the
  // project page up on the same column (app.js renderPage). The keyboard was on
  // the rail and stays on it, the way it does when a workspace's rail switches
  // faces in place.
  it("keeps the keyboard on the rail across a navigation to the face arrowed to", () => {
    let next = null;
    rail.dispose();
    rail = mountProjectRail(host(), {
      route,
      context,
      navigate: vi.fn(),
      onSelect: (tab) => {
        next = tab;
      },
    });
    rail.paint("tasks");
    host().querySelector("[data-tab=tasks]").focus();
    document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(next).toBe("changes");

    rail.dispose();
    rail = mountProjectRail(host(), { route, context, onSelect: (tab) => selected.push(tab), navigate: vi.fn() });
    rail.paint(next);
    expect(document.activeElement).toBe(host().querySelector("[data-tab=changes]"));
  });

  it("hands the column back empty when the keyboard was on it and nothing stands up after", async () => {
    rail.paint("tasks");
    host().querySelector("[data-tab=tasks]").focus();
    rail.dispose();
    await Promise.resolve();
    expect(host().children).toHaveLength(0);
  });

  it("hands the shell's column back empty when the surface leaves", () => {
    rail.paint("tasks");
    rail.dispose();
    expect(host().children).toHaveLength(0);
  });
});
