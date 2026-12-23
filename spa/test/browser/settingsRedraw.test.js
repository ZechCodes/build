import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  sheet: "src/sheets/projectSettings.js",
  cache: "src/core/localCache.js",
  environments: "src/core/environmentCache.js",
  settings: "src/core/settingsRecords.js",
  support: "src/core/environmentSupport.js",
  secrets: "src/core/secretMetadataCache.js",
};
const session = await useLayoutSession([], [Object.values(modules)]);

async function openProject(page, basePath) {
  await mountLayout(page, '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async () => {
    const { sheet, cache, environments, settings, support, secrets } = window.__layoutModules;
    const deviceId = "device";
    const folders = prefix => Array.from({ length: 12 }, (_, index) => ({
      id: `${prefix}-${index}`, name: `Folder ${index}`, path: `/${prefix}/${index}`, is_git: false,
    }));
    const added = folders("project");
    const inherited = folders("environment");
    const project = {
      project_id: "project", name: "Project", environment_id: "env", added_sources: added,
      sources: [...inherited, ...added],
    };
    const environment = { environment_id: "env", name: "Environment", home_path: "/environment", sources: inherited };
    const projectAddress = settings.projectSettingsAddress(deviceId, project.project_id);
    const environmentAddress = environments.environmentsAddress(deviceId);
    const supportAddress = support.environmentSupportAddress(deviceId);
    const projectsAddress = { deviceId, entityId: "", kind: "projects" };
    const metadataAddress = secrets.secretMetadataAddress(deviceId, { environmentId: "env" });
    const grants = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"].map(name => ({
      secret_id: name, request_id: name, name, grant: { scope: "environment", environment_id: "env" },
      scope: { owner_id: "agent", conversation_id: "conversation", generation: "generation", draft_id: "draft" },
      created_at: 1, attached_at: 1, expires_at: null, ttl_seconds: null, revoked_at: null, revision: 1, status: "available",
    }));
    await cache.writeCached(projectAddress, project);
    await cache.writeCached(environmentAddress, [environment]);
    await cache.writeCached(supportAddress, { projectRename: true, environmentRename: true, secrets: true });
    await cache.writeCached(projectsAddress, [project]);
    await cache.writeCached(metadataAddress, { secrets: grants });
    const mounted = sheet.openProjectSettings(project.project_id, {
      deviceId, callRpc: async method => method === "project.list" ? { projects: [project] } : {},
    });
    await mounted.whenCachePainted();
    window.settingsFixture = {
      project, environment, projectAddress, environmentAddress, projectsAddress, grants, metadataAddress, mounted,
    };
  });
  await page.locator("[data-project-environment]").waitFor();
}

async function typeAndHold(page, selector) {
  const input = page.locator(selector);
  await input.scrollIntoViewIfNeeded();
  await input.fill("A locally typed draft");
  const before = await input.evaluate((field, selector) => {
    field.setSelectionRange(2, 9, "backward");
    const frame = document.querySelector(".settings-sheet-frame");
    const body = frame.querySelector(".settings-sheet-body");
    window.heldSettings = { field, frame, body, selector, card: field.closest("article") };
    return body.scrollTop;
  }, selector);
  expect(before).toBeGreaterThan(0);
  return before;
}

async function expectHeldDraft(page, scrollTop) {
  const actual = await page.evaluate(() => {
    const { field, frame, body, selector, card } = window.heldSettings;
    const next = document.querySelector(selector);
    return {
      sameFrame: document.querySelector(".settings-sheet-frame") === frame,
      sameBody: document.querySelector(".settings-sheet-body") === body,
      sameCard: next.closest("article") === card,
      sameInput: next === field,
      focused: document.activeElement === field,
      value: next.value,
      selection: [next.selectionStart, next.selectionEnd, next.selectionDirection],
      scrollTop: document.querySelector(".settings-sheet-body").scrollTop,
    };
  });
  expect(actual).toEqual({
    sameFrame: true, sameBody: true, sameCard: true, sameInput: true, focused: true,
    value: "A locally typed draft", selection: [2, 9, "backward"], scrollTop,
  });
}

it("leaves the project sheet untouched by repeat settings and unrelated board writes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath);
    const scroll = await typeAndHold(page, '[data-source-id="project-7"] [data-field="name"]');
    const mutations = await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { project, projectAddress, projectsAddress, mounted } = window.settingsFixture;
      const observer = new MutationObserver(records => changes.push(...records));
      const changes = [];
      observer.observe(document.querySelector("#sheet"), { subtree: true, childList: true, attributes: true, characterData: true });
      await cache.writeCached(projectsAddress, [project, { project_id: "other", name: "Unrelated project" }]);
      await cache.writeCached(projectAddress, { ...project, workspaces: 99 });
      await mounted.whenCachePainted();
      observer.disconnect();
      return changes.length;
    });
    await expectHeldDraft(page, scroll);
    expect(mutations).toBe(0);
  });
}, 30_000);

it("patches changed project settings around an edited source without moving its input", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath);
    const scroll = await typeAndHold(page, '[data-source-id="project-7"] [data-field="name"]');
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { project, projectAddress, mounted } = window.settingsFixture;
      const sources = project.sources.filter(source => source.id !== "project-2");
      await cache.writeCached(projectAddress, { ...project, sources, name: "Renamed project" });
      await mounted.whenCachePainted();
    });
    expect(await page.locator("#psproject").inputValue()).toBe("Renamed project");
    expect(await page.locator('[data-source-id="project-2"]').count()).toBe(0);
    await expectHeldDraft(page, scroll);
  });
}, 30_000);

it("reorders project sources while an edited row keeps its focused input", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath);
    const scroll = await typeAndHold(page, '[data-source-id="project-7"] [data-field="name"]');
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { project, projectAddress, mounted } = window.settingsFixture;
      const sources = [...project.sources];
      const index = sources.findIndex(source => source.id === "project-7");
      sources.splice(index, 2, sources[index + 1], sources[index]);
      await cache.writeCached(projectAddress, { ...project, sources });
      await mounted.whenCachePainted();
    });
    const order = await page.locator('[data-source-group="added"] [data-source-id]').evaluateAll(
      cards => cards.map(card => card.dataset.sourceId),
    );
    expect(order.slice(6, 10)).toEqual(["project-6", "project-8", "project-7", "project-9"]);
    await expectHeldDraft(page, scroll);
  });
}, 30_000);

it("patches environment and board records in the sheet opened from Project settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath);
    await page.locator("[data-project-environment]").click();
    const scroll = await typeAndHold(page, '[data-source-id="environment-7"] [data-field="name"]');
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { environment, environmentAddress, project, projectsAddress } = window.settingsFixture;
      await cache.writeCached(projectsAddress, [project, { ...project, project_id: "neighbor", name: "Neighbor" }]);
      await cache.writeCached(environmentAddress, [{ ...environment, home_path: "/updated-home" }]);
    });
    await page.waitForFunction(() => document.querySelector("#eshome")?.value === "/updated-home");
    await page.getByText("also used by Project · also used by Neighbor").first().waitFor();
    await expectHeldDraft(page, scroll);
  });
}, 30_000);

it("retains the focused secret action when metadata refreshes and removes an earlier row", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath);
    await page.locator("[data-project-environment]").click();
    const audit = page.locator('[data-secret-audit="second"]');
    await audit.scrollIntoViewIfNeeded();
    await audit.focus();
    const scroll = await audit.evaluate(button => {
      window.heldAudit = button;
      return button.closest(".settings-sheet-body").scrollTop;
    });
    expect(scroll).toBeGreaterThan(0);
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { grants, metadataAddress } = window.settingsFixture;
      await cache.writeCached(metadataAddress, { secrets: grants });
      await cache.writeCached(metadataAddress, { secrets: [{ ...grants[1], name: "Updated label" }, ...grants.slice(2)] });
    });
    await page.getByText(/Updated label/).waitFor();
    expect(await audit.evaluate(button => ({
      sameButton: button === window.heldAudit,
      focused: document.activeElement === button,
      scrollTop: button.closest(".settings-sheet-body").scrollTop,
    }))).toEqual({ sameButton: true, focused: true, scrollTop: scroll });
  });
}, 30_000);
