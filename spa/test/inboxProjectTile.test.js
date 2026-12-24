// @vitest-environment jsdom
// A project group's heading wears the tile the project header does (#247).
import { beforeEach, expect, it, vi } from "vitest";
import { createConversationInbox } from "../src/core/conversationInbox.js";
import { rowIdentityBadgeHtml } from "../src/core/environmentIdentity.js";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const project = (deviceId, id, name, environment_id) => ({ id, project_id: id, name, deviceId, environment_id,
  projectKey: `${deviceId}/${id}`, entity_id: `${deviceId}-${id}` });
const build = project("goblin", "p1", "Build", "env-1");
const twin = project("laptop", "p1", "Build", "env-9");
const legacy = project("goblin", "p2", "Surf");
const devices = [{ id: "goblin", name: "Goblin" }, { id: "laptop", name: "Laptop" }];
const orphanTask = { taskId: "lost", title: "Lost", number: 1, deviceId: "goblin", projectId: "gone", project: "Gone",
  projectKey: "goblin/gone", unreadCount: 0, lastMessageMs: NOW };
let list, inbox, folds, projects, tasks;

const update = (more = {}) => inbox.update({ list, visible: true, devices, route: { name: "home" }, now: NOW, face: "projects", folds,
  feed: { items: [], runs: [], workspaces: [], projects, tasks }, ...more });
const heading = ({ projectKey }) => list.querySelector(`[data-inbox-group="project:${projectKey}"] .conversation-heading`);
const tile = (row) => heading(row).querySelector(".identity-badge");
const markup = (html) => Object.assign(document.createElement("div"), { innerHTML: html }).innerHTML;

beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-rail"><div id="inbox-header"></div><div id="inbox-list"></div></div>';
  list = document.querySelector("#inbox-list");
  folds = new Map();
  projects = [build, twin, legacy];
  tasks = [];
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  inbox = createConversationInbox({ redraw: update, open: vi.fn(), create: vi.fn(), renderTask: (_, render) => render(),
    readPass: { prepare: vi.fn(), run: vi.fn(), isRunning: () => false },
    onProjectToggle: (key) => { folds.set(key, !folds.get(key)); update(); } });
});

it("puts each project's own header tile immediately left of its name", () => {
  update();
  for (const row of [build, twin, legacy]) {
    expect(tile(row).outerHTML).toBe(markup(rowIdentityBadgeHtml(row, "project")));
    const name = heading(row).querySelector("b");
    expect(name.previousElementSibling.contains(tile(row))).toBe(true);
  }
  expect(tile(build).querySelector("[data-glyph]").dataset.glyph).toBe("BU");
  expect(tile(legacy).querySelector("[data-glyph]").dataset.glyph).toBe("SU");
});

it("keeps the tile decorative inside the one heading control", () => {
  update();
  expect(tile(build).closest("[aria-hidden=true]")).not.toBeNull();
  expect(heading(build).getAttribute("aria-label")).toBe("Build · Goblin, 0 conversations");
  expect(heading(build).querySelector("b").textContent).toBe("Build");
  expect(heading(build).querySelector(".chat-head-device").textContent).toBe("Goblin");
  expect(heading(build).querySelectorAll("button, a, [tabindex]")).toHaveLength(0);
});

it("keeps the same tile node while the group folds and opens from a press on it", () => {
  update();
  const shown = tile(build);
  for (const expanded of ["false", "true"]) {
    shown.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(heading(build).getAttribute("aria-expanded")).toBe(expanded);
    expect(tile(build)).toBe(shown);
  }
});

it("repaints the letters when the cached project is renamed", () => {
  update();
  const { hue } = tile(build).dataset;
  projects = [{ ...build, name: "Forge" }, twin, legacy];
  update();
  expect(tile(build).querySelector("[data-glyph]").dataset.glyph).toBe("FO");
  expect(tile(build).dataset.hue).toBe(hue);
});

it("leaves status headings and projects missing from the cache without a tile", () => {
  tasks = [orphanTask];
  update();
  const orphan = heading(orphanTask);
  expect(orphan.querySelector(".identity-badge")).toBeNull();
  expect(orphan.querySelector(".conversation-project-tile").hidden).toBe(true);
  update({ face: "inbox" });
  expect(list.querySelectorAll(".conversation-heading").length).toBeGreaterThan(0);
  expect(list.querySelector(".conversation-heading .identity-badge, .conversation-project-tile")).toBeNull();
});
