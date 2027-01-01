// One Create agent draft open in two real tabs (#283): separate pages of one
// browser context, so they share IndexedDB and its announcements and keep their
// own sessionStorage. A write is delayed by holding the store's transaction.
import { expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { create: "src/core/inboxCreate.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const SIZES = [{ form: "desktop", width: 1180, height: 840 }, { form: "phone", width: 390, height: 760 }];

async function openForm(page, basePath) {
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, "<button id=opener>New</button>", { basePath });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(() => window.__layoutModules.create.openInboxCreate("agent", {
    projects: [{ id: "build", name: "Build", deviceId: "dev", projectKey: "dev/build" }],
    workspaces: [], devices: [{ id: "dev", name: "Laptop" }], items: [], projectKey: "dev/build",
  }).ready);
  await name(page).waitFor();
}

const name = (page) => page.locator(".inbox-create [name=agent-label]");
const others = (page) => page.locator("[data-other-draft] [data-other-name]").allTextContents();
const settled = (page) => page.waitForTimeout(450);

async function reloadForm(page, basePath) {
  await page.reload();
  await openForm(page, basePath);
}

/** "Rail" is open in both tabs, then the second saves "Newer". */
async function twoTabs(first, basePath) {
  await openForm(first, basePath);
  await name(first).fill("Rail");
  await settled(first);
  const second = await first.context().newPage();
  await second.setViewportSize(first.viewportSize());
  await second.goto(first.url());
  await openForm(second, basePath);
  expect(await name(second).inputValue()).toBe("Rail");
  await name(second).fill("Newer");
  await settled(second);
  return second;
}

/** Hold every write to the UI store until `window.__release()`. */
const holdWrites = (page) => page.evaluate(() => new Promise((held) => {
  indexedDB.open("build-ui").onsuccess = ({ target }) => {
    const store = target.result.transaction("records", "readwrite").objectStore("records");
    let done = false;
    window.__release = () => { done = true; };
    const spin = () => { if (!done) store.get("none").onsuccess = spin; else target.result.close(); };
    spin();
    held();
  };
}));

it.each(SIZES)("keeps both tabs' edits through a reload on $form", async ({ form, ...size }) => {
  await session.withPage(async ({ page: stale, basePath }) => {
    const newer = await twoTabs(stale, basePath);
    await stale.locator("[name=workspace]").selectOption("new_workspace");
    await stale.locator("[name=workspace-label]").fill("Branch");
    await name(stale).fill("Stale edit");
    await expect.poll(() => others(stale)).toEqual(["Newer"]);
    expect(await name(stale).inputValue()).toBe("Stale edit");
    await captureLayout(stale, `inbox-create-two-tabs-${form}.png`);
    const [outer, row] = [await stale.locator(".inbox-create").boundingBox(), await stale.locator("[data-other-draft]").boundingBox()];
    expect(row.x).toBeGreaterThanOrEqual(outer.x);
    expect(row.x + row.width).toBeLessThanOrEqual(outer.x + outer.width);

    await reloadForm(stale, basePath);
    expect(await name(stale).inputValue()).toBe("Newer");
    await expect.poll(() => others(stale)).toEqual(["Stale edit"]);
    await stale.locator("[data-other-show]").click();
    await expect.poll(() => name(stale).inputValue()).toBe("Stale edit");
    expect(await stale.locator("[name=workspace]").inputValue()).toBe("new_workspace");
    expect(await stale.locator("[name=workspace-label]").inputValue()).toBe("Branch");
    expect(await newer.locator("[name=workspace]").inputValue()).toBe("project");
    await expect.poll(() => others(stale)).toEqual(["Newer"]);
    expect(await name(newer).inputValue()).toBe("Newer");
  }, size);
}, 60_000);

it("keeps both when the stale tab reloads before its delayed write lands", async () => {
  await session.withPage(async ({ page: stale, basePath }) => {
    const newer = await twoTabs(stale, basePath);
    await holdWrites(newer);
    await name(stale).fill("Delayed edit");
    await settled(stale);
    await stale.reload();
    await newer.evaluate(() => window.__release());
    await openForm(stale, basePath);
    expect(await name(stale).inputValue()).toBe("Newer");
    await expect.poll(() => others(stale)).toEqual(["Delayed edit"]);
    await reloadForm(newer, basePath);
    expect(await name(newer).inputValue()).toBe("Newer");
    await expect.poll(() => others(newer)).toEqual(["Delayed edit"]);
  });
}, 60_000);

it("keeps a draft set aside through an edit, an undo and a reload", async () => {
  await session.withPage(async ({ page: stale, basePath }) => {
    const newer = await twoTabs(stale, basePath);
    await name(stale).fill("Aside");
    await expect.poll(() => others(newer)).toEqual(["Aside"]);
    await reloadForm(stale, basePath);
    await stale.locator("[data-other-show]").click();
    await expect.poll(() => name(stale).inputValue()).toBe("Aside");
    await name(stale).fill("Aside, edited");
    await expect.poll(() => others(newer)).toEqual(["Aside, edited"]);
    await name(stale).fill("Aside");
    await settled(stale);
    for (const page of [stale, newer]) {
      await reloadForm(page, basePath);
      expect(await name(page).inputValue()).toBe("Newer");
      await expect.poll(() => others(page)).toEqual(["Aside"]);
    }
  });
}, 60_000);
