// @vitest-environment jsdom
// A project's settings inside its device's: the way in from the list, the pages
// and their links, the way back, and what is left when the project goes away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { trackAppListeners } from "./appListeners.js";

vi.mock("../src/api.js", async (original) => ({ ...await original(), fetchDevices: () => new Promise(() => {}) }));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const laptop = { id: "laptop", name: "Laptop", fingerprint: "AABB", status: "offline" };
const project = (id, name, extra) => ({ project_id: id, name, path: `/code/${name}`, base_branch: "main", isolation_effective: "worktree", is_git: true, sources: [], ...extra });
const DOCS = project("p1", "Docs");
const SITE = project("p2", "Site");
const LIST = "#/device/laptop/settings/projects";
const OPEN = `${LIST}/p1`;

let app;
let cache;
let records;
let stopListening;
const root = () => document.querySelector("#root");
const find = (selector) => root().querySelector(selector);
const heading = () => find("#device-settings-heading").textContent;
const row = (id) => vi.waitFor(() => {
  const link = [...root().querySelectorAll("a.projrow")].find((each) => each.getAttribute("href") === `${LIST}/${id}`);
  expect(link).toBeTruthy();
  return link;
});
const hashIs = (hash) => vi.waitFor(() => expect(location.hash).toBe(hash));
const headed = (text) => vi.waitFor(() => expect(heading()).toBe(text));
const choose = (page) => {
  find("#device-project-page").click();
  find(`#device-project-page-${page}`).click();
};
const name = () => vi.waitFor(() => {
  const field = find("#psproject");
  expect(field?.value).toBeTruthy();
  return field;
});
const holdProjects = (projects) => cache.writeCached(records.deviceProjectsAddress("laptop"), projects);

async function start(hash) {
  stopListening?.();
  history.replaceState(null, "", hash);
  vi.resetModules();
  stopListening = trackAppListeners();
  document.body.innerHTML = bodyHtml;
  app = await import("../src/app.js");
  cache = await import("../src/core/localCache.js");
  records = await import("../src/core/settingsRecords.js");
  const { environmentSupportAddress } = await import("../src/core/environmentSupport.js");
  await cache.writeCached(cache.DEVICES_ADDRESS, [laptop]);
  await cache.writeCached(environmentSupportAddress("laptop"), { projectRename: true, archive: true });
  await holdProjects([DOCS, SITE]);
  Object.assign(app.App, { devices: [laptop], gated: false });
  app.initRouter();
  await app.render();
}

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", undefined);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
});
afterEach(() => {
  app.unmountView();
  stopListening();
  stopListening = null;
  vi.unstubAllGlobals();
});

describe("a project's settings in its device's", () => {
  it("open from the whole row, with the device's categories beside them and Projects marked", async () => {
    await start(LIST);
    (await row("p1")).click();
    await hashIs(OPEN);
    await headed("Docs: General");
    expect((await name()).value).toBe("Docs");
    expect(find("[data-settings-categories]").hidden).toBe(false);
    expect(find('[data-settings-section="projects"]').getAttribute("aria-current")).toBe("true");
    expect(find("[data-device-settings] [data-settings-category=projects]").hidden).toBe(true);
    expect(find(".app-settings-scope").textContent).toBe("Applies to: This project");
  });

  it("move between pages from the dropdown, and Back goes page, project, list", async () => {
    await start(LIST);
    (await row("p1")).click();
    await headed("Docs: General");
    choose("sources");
    await hashIs(`${OPEN}/sources`);
    await headed("Docs: Sources");
    expect(find("#device-project-page").textContent).toContain("Sources");
    choose("workspaces");
    await hashIs(`${OPEN}/workspaces`);
    history.back();
    await hashIs(OPEN);
    await headed("Docs: General");
    history.back();
    await hashIs(LIST);
    await headed("Projects");
    await vi.waitFor(() => expect(document.activeElement.getAttribute("href")).toBe(OPEN));
    history.forward();
    await headed("Docs: General");
    history.forward();
    await headed("Docs: Workspaces");
  });

  it.each(["", "/sources", "/workspaces", "/agent-defaults", "/secrets", "/lifecycle"])("stand on their own link %s after a reload", async (page) => {
    await start(OPEN + page);
    await vi.waitFor(() => expect(heading()).toMatch(/^Docs: /));
    expect(location.hash).toBe(OPEN + page);
    expect(find("#device-project-pages [aria-current=page]").getAttribute("href")).toBe(OPEN + page);
  });

  it("lead to the list by its link and by the Projects category, straight from a pasted link", async () => {
    await start(`${OPEN}/sources`);
    await headed("Docs: Sources");
    expect(find("[data-settings-index]").textContent).toBe("All projects");
    find("[data-settings-index]").click();
    await hashIs(LIST);
    await headed("Projects");
    (await row("p2")).click();
    await headed("Site: General");
    find('[data-settings-section="projects"]').click();
    await hashIs(LIST);
  });

  it("keep what is typed while the reader is on another page or the list", async () => {
    await start(OPEN);
    const field = await name();
    field.value = "Handbook";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    choose("sources");
    await headed("Docs: Sources");
    find("[data-settings-index]").click();
    await headed("Projects");
    (await row("p1")).click();
    await headed("Docs: General");
    expect(find("#psproject")).toBe(field);
    expect(field.value).toBe("Handbook");
  });

  it("show an archived project's settings", async () => {
    await start(LIST);
    await holdProjects([{ ...DOCS, archived_at: "2026-01-02T00:00:00Z" }]);
    await vi.waitFor(async () => expect((await row("p1")).textContent).toContain("Archived"));
    (await row("p1")).click();
    await headed("Docs: General");
    await vi.waitFor(() => expect(find("[data-project-page=general]").textContent).toContain("Archived"));
  });

  it("go back to the list when the project is removed elsewhere", async () => {
    await start(OPEN);
    await headed("Docs: General");
    await holdProjects([SITE]);
    await hashIs(LIST);
    await headed("Projects");
    expect(document.body.textContent).toContain("“Docs” is no longer on this device.");
    expect(find("[data-project-page]")).toBeNull();
  });

  it("are found, with each of their pages, by the device's settings search", async () => {
    await start(LIST);
    await row("p1");
    const field = find("[role=search] input");
    const results = () => [...root().querySelectorAll("[data-setting-result]")].map((link) => link.getAttribute("href"));
    const search = (text) => {
      field.value = text;
      field.dispatchEvent(new Event("input"));
    };
    search("docs");
    expect(results()).toContain(OPEN);
    search("docs secrets");
    expect(results()).toEqual([`${OPEN}/secrets`]);
    find("[data-setting-result]").click();
    await headed("Docs: Secrets");
  });

  it("says what is kept in App settings is there, with no device's name before it", async () => {
    await start(LIST);
    const field = find("[role=search] input");
    field.value = "whisper";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    const [result, ...others] = root().querySelectorAll("[data-setting-result]");
    expect(others).toEqual([]);
    expect(result.getAttribute("href")).toBe("#/account/settings/transcription");
    expect(result.querySelector("small").textContent).toBe("App settings › Transcription");
  });
});
