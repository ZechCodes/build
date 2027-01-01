import { expect, it } from "vitest";
import { settled } from "./chatMenuSeed.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { create: "src/core/inboxCreate.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

async function openTask(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="scrim"><div id="sheet"></div></div>', { basePath });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(async () => {
    const projectKey = "dev/build";
    const project = {
      id: "build", name: "Build", deviceId: "dev", projectKey, assignProjectAgent: true,
      projectRoster: { pinned_agent_id: "pin", agents: [{ id: "pin", name: "Build Bot", project_role: "coordinator" }] },
    };
    const workspaces = Array.from({ length: 80 }, (_, i) => ({
      projectKey, id: String(i), name: i === 79 ? "Zephyr" : `Release ${i + 1}`,
    }));
    const items = workspaces.map(({ id }) => ({
      projectKey, entity_id: id,
      agents: ["Design", "Development", "Testing", "Review"].map((name, i) => ({ id: `${id}-${i}`, name })),
    }));
    await window.__layoutModules.create.openInboxCreate("task", {
      projects: [project], projectKey, devices: [{ id: "dev", name: "Laptop" }], workspaces, items,
    }).ready;
  });
}

async function captureThemes(page, state, row) {
  if (!row && !process.env.BUILD_LAYOUT_SCREENSHOTS) return;
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await settled(page);
    if (row) {
      const colors = await row.evaluate(el => ({
        row: getComputedStyle(el).backgroundColor,
        menu: getComputedStyle(el.closest("select"), "::picker(select)").backgroundColor,
      }));
      expect(colors.row, theme).toBe(colors.menu);
    }
    await captureLayout(page, `assignee-${state}-${page.viewportSize().width}-${theme}.png`);
  }
}

// Hit-test both edges so a row hidden behind the sticky action fails, too.
async function visibleRow(option) {
  const row = await option.evaluate(el => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const x = (left + right) / 2;
    const visible = [top + 2, bottom - 2].every(y => document.elementFromPoint(x, y) === el);
    return { label: el.label, x, top, bottom, visible };
  });
  expect(row.visible, JSON.stringify(row)).toBe(true);
  return row;
}

for (const width of [1280, 390]) {
  it(`pins New agent and keeps focus visible among 320 grouped agents at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openTask(page, basePath);
      const assignee = page.locator("[data-assignee-select]");
      await assignee.click();
      await page.waitForSelector("select:open");
      const create = assignee.locator("option").last();
      const footer = await visibleRow(create);
      expect(footer.label).toBe("New agent…");
      for (let i = 1; i <= 18; i++) {
        await page.keyboard.press("ArrowDown");
        const focused = await visibleRow(assignee.locator("option:focus"));
        expect(focused.label).toBe(await assignee.locator("option").nth(i).textContent());
        expect(focused.bottom).toBeLessThanOrEqual(footer.top + 1);
      }
      await page.keyboard.press("z");
      expect((await visibleRow(assignee.locator("option:focus"))).label).toBe("Zephyr · Design");
      const middle = assignee.locator('option[value="agent:40-0"]');
      await middle.evaluate(el => el.scrollIntoView({ block: "center" }));
      await visibleRow(middle);
      expect(await visibleRow(create)).toEqual(footer);
      await captureThemes(page, "scrolled", middle);
      // Click the original coordinates without Playwright scrolling to the option.
      await page.mouse.click(footer.x, (footer.top + footer.bottom) / 2);
      const workspace = page.locator("[data-assignee-workspace]");
      expect(await workspace.locator("option:checked").textContent()).toBe("Project (no workspace)");
      await captureThemes(page, "project");
      await workspace.selectOption({ label: "Release 41" });
      await captureThemes(page, "existing");
      await workspace.selectOption({ label: "New workspace…" });
      await captureThemes(page, "new");
    }, { width, height: 844 });
  }, 30_000);
}
