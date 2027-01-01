import { expect, it } from "vitest";
import { settled } from "./chatMenuSeed.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { create: "src/core/inboxCreate.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

async function openForm(page, basePath, kind) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="scrim"><div id="sheet"></div></div>', { basePath });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(async (kind) => {
    const rows = (label) => Array.from({ length: 400 }, (_, i) => ({
      id: String(i), deviceId: "dev", projectKey: label === "Project" ? `dev/${i}` : "dev/80",
      name: i === 399 ? "Zephyr" : `${label} ${String(i).padStart(3, "0")}`,
    }));
    await window.__layoutModules.create.openInboxCreate(kind, {
      projects: rows("Project"), projectKey: "dev/80", devices: [{ id: "dev", name: "Laptop" }],
      items: [], workspaces: rows("Workspace"),
    }).ready;
  }, kind);
}

async function captureThemes(page, name) {
  if (!process.env.BUILD_LAYOUT_SCREENSHOTS) return;
  for (const theme of ["light", "dark"]) {
    await page.evaluate(async (theme) => {
      document.documentElement.dataset.theme = theme;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    }, theme);
    await settled(page);
    await captureLayout(page, `${name}-${page.viewportSize().width}-${theme}.png`);
  }
}

// A bounding box alone misses an option clipped by the picker or covered by the footer.
async function visibleRow(option) {
  const row = await option.evaluate((el) => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const hit = (y) => document.elementFromPoint((left + right) / 2, y) === el;
    return { label: el.label, top, bottom, visible: hit(top + 2) && hit(bottom - 2) };
  });
  expect(row.visible, JSON.stringify(row)).toBe(true);
  return row;
}

async function exerciseMenu(page, picker, label) {
  await picker.click();
  await page.waitForSelector("select:open");
  const create = picker.locator("option").last();
  const footer = await visibleRow(create);
  expect(footer.label).toBe(`New ${label.toLowerCase()}…`);
  expect((await visibleRow(picker.locator("option:checked"))).label).toBe(`${label} 080`);
  for (let i = 81; i <= 95; i++) {
    await page.keyboard.press("ArrowDown");
    const focused = await visibleRow(picker.locator("option:focus"));
    expect(focused.label).toBe(`${label} 0${i}`);
    expect(focused.bottom).toBeLessThanOrEqual(footer.top + 1);
  }
  await page.keyboard.press("z");
  expect((await visibleRow(picker.locator("option:focus"))).label).toBe("Zephyr");
  expect(Math.abs((await visibleRow(create)).bottom - footer.bottom)).toBeLessThan(1);

  const middle = picker.locator("option").nth(201);
  await middle.evaluate((option) => option.scrollIntoView({ block: "center" }));
  expect((await visibleRow(middle)).label).toBe(`${label} 200`);
  expect(await visibleRow(create)).toEqual(footer);
  await captureThemes(page, `${label.toLowerCase()}-picker`);
  // A locator click can scroll a hidden option into view before clicking it.
  const box = await create.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

for (const width of [1280, 390]) {
  it(`keeps creation and keyboard focus visible among 400 projects at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openForm(page, basePath, "task");
      await exerciseMenu(page, page.locator("[data-create-project]"), "Project");
      await page.locator("#scrim.show #nrform").waitFor({ timeout: 3000 });
    }, { width, height: 844 });
  }, 30_000);

  it(`keeps creation and keyboard focus visible among 400 workspaces at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openForm(page, basePath, "agent");
      const picker = page.locator("[name=workspace]");
      expect(await picker.inputValue()).toBe("project");
      await captureThemes(page, "new-agent");
      await picker.selectOption({ label: "Workspace 080" });
      await exerciseMenu(page, picker, "Workspace");
      expect(await picker.locator("option:checked").textContent()).toBe("New workspace…");
      await page.locator("[name=workspace-label]:focus").waitFor({ timeout: 3000 });
      await captureThemes(page, "new-workspace");
    }, { width, height: 844 });
  }, 30_000);
}

it("offers one divider and keyboard creation when a project has no workspaces", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openForm(page, basePath, "agent");
    await page.locator("[data-create-project]").selectOption("dev/81");
    const picker = page.locator("[name=workspace]");
    await picker.press("Space");
    await page.waitForSelector("select:open");
    expect(await picker.locator("hr").count()).toBe(0);
    const first = await visibleRow(picker.locator("option").first());
    const last = await visibleRow(picker.locator("option").last());
    expect(first.label).toBe("Project (no workspace)");
    expect(last.label).toBe("New workspace…");
    expect(last.top).toBeCloseTo(first.bottom);
    expect(await picker.locator("option").last().evaluate(el => getComputedStyle(el).borderTopWidth)).toBe("1px");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.locator("[name=workspace-label]:focus").waitFor({ timeout: 3000 });
  });
}, 30_000);
