import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

// The project's and the workspace's navigation stands in the header, beside the
// breadcrumbs: icons with words, then icons, then one menu, by the width the
// header has. Real toolbar, real navigation, production sheets.

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: [Object.values(navigationFixtureModules())] });
}, 30_000);
afterAll(async () => { await session?.close(); });

const PROJECT_KINDS = ["project", "projectTask"];

/** The seed paints a bare checkout; stand up the surface's own faces. */
async function mountHeader(page, basePath, { kind, active = "files", longNames = true, theme = "light", layout = "workspace", pages = [] }) {
  await mountNavigationBreadcrumbs(page, basePath, { kind, longNames, theme, layout });
  await page.evaluate(({ project, active, pages }) => {
    const { paintDirectoryRail, paintFaceCount, PROJECT_TABS, WORKSPACE_TABS } = window.__layoutModules.directoryRail;
    const host = document.querySelector("#dir-rail");
    const extra = pages.map(label => ({ id: "page:" + label, label, icon: PROJECT_TABS[2].icon }));
    window.__selected = [];
    const paint = (face) => {
      paintDirectoryRail(host, {
        tabs: project ? [...PROJECT_TABS, ...extra] : WORKSPACE_TABS, active: face, sidebar: ["files", "changes"].includes(face),
        settings: { onOpen: () => window.__selected.push("settings"), label: project ? "Project settings" : "Workspace settings" },
        onSelect: (next) => { window.__selected.push(next); paint(next); },
      });
      paintFaceCount(host.querySelector("[data-tab=tasks]"), 12);
    };
    paint(active);
  }, { project: PROJECT_KINDS.includes(kind), active, pages });
}

/** What stands in the header, left to right, and whether any of it is cut. */
const headerOf = (page) => page.evaluate(() => {
  const shown = (element) => element.getClientRects().length > 0;
  const box = (element) => {
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  };
  const head = document.querySelector("#view-head");
  const cells = [...head.querySelectorAll(":is(#toolbar a, #toolbar button, #dir-rail > button, .dirmenu button)")].filter(shown);
  const project = head.querySelector("[data-project-return]");
  return {
    head: box(head), opener: box(document.querySelector("#inbox-open")), cells: cells.map((cell) => ({ name: cell.getAttribute("aria-label") || cell.textContent.trim(), ...box(cell) })),
    labels: [...head.querySelectorAll(".dirtab-label")].filter(shown).map((label) => label.textContent),
    trigger: shown(head.querySelector("[data-rail-menu]")),
    projectIcon: shown(project.querySelector(".identity-kind")), projectName: shown(project.querySelector(".tb-name")),
    workspaceName: head.querySelector(".tb-workspace-link .tb-name")?.getBoundingClientRect().width,
    projectLabel: project.getAttribute("aria-label"),
    scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth, workLeft: box(document.querySelector("#view-body")).left,
  };
});

function expectNoOverlap(header) {
  const evidence = JSON.stringify(header);
  expect(header.head.height, evidence).toBe(44);
  expect(header.scrollWidth, evidence).toBeLessThanOrEqual(header.viewport);
  expect(header.workLeft, evidence).toBe(header.head.left);
  header.cells.reduce((previous, cell) => {
    expect(cell.left, `${cell.name} after ${previous.name}: ${evidence}`).toBeGreaterThanOrEqual(previous.right - 0.5);
    expect(cell.right, evidence).toBeLessThanOrEqual(header.head.right + 0.5);
    expect(cell.width, evidence).toBeGreaterThanOrEqual(32);
    return cell;
  }, { name: "the inbox opener", ...header.opener });
}

const WIDTHS = [
  { width: 1440, tier: "labels" }, { width: 1024, tier: "labels" },
  { width: 760, tier: "icons" }, { width: 600, tier: "icons" },
  { width: 390, tier: "menu" }, { width: 320, tier: "menu" },
];
const LABELS = { project: ["Tasks", "Changes", "Files", "Settings"], workspace: ["Changes", "Files", "Tasks", "Settings"] };

for (const { width, tier } of WIDTHS) for (const kind of ["project", "workspace", "projectTask"]) {
  it(`shows the ${kind} navigation as ${tier} at ${width}px with nothing overlapping`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      for (const longNames of [false, true]) {
        await mountHeader(page, basePath, { kind, longNames, active: kind === "projectTask" ? "tasks" : "files" });
        const header = await headerOf(page);
        await captureLayout(page, `header-navigation-${kind}-${width}${longNames ? "-long" : ""}.png`);
        expectNoOverlap(header);
        expect(header.trigger).toBe(tier === "menu");
        expect(header.labels).toEqual(tier === "labels" ? LABELS[PROJECT_KINDS.includes(kind) ? "project" : "workspace"] : []);
        // The project is always one press away: its icon never leaves, and its
        // name gives way on a phone only to a workspace's.
        expect(header.projectIcon).toBe(true);
        expect(header.projectName).toBe(!(tier === "menu" && kind === "workspace"));
        if (kind === "workspace") expect(header.workspaceName, JSON.stringify(header)).toBeGreaterThanOrEqual(width === 320 ? 40 : 60);
        expect(header.projectLabel).toMatch(/^Open project /);
      }
    }, { width, height: 740, hasTouch: width < 600 });
  }, 45_000);
}

it("changes shape by width alone, at one height, through every width between", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountHeader(page, basePath, { kind: "workspace" });
    const tiers = [];
    for (let width = 1100; width >= 320; width -= 20) {
      await page.setViewportSize({ width, height: 740 });
      const header = await headerOf(page);
      expectNoOverlap(header);
      tiers.push(header.trigger ? "menu" : header.labels.length ? "labels" : "icons");
    }
    expect(tiers.filter((tier, index) => tier !== tiers[index - 1])).toEqual(["labels", "icons", "menu"]);
  }, { width: 1100, height: 740 });
}, 45_000);

for (const theme of ["light", "dark"]) for (const active of ["tasks", "changes", "files"]) {
  it(`shares the page background between the header and ${active} (${theme})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountHeader(page, basePath, { kind: "project", active, theme });
      const fills = await page.evaluate(() => ["#view-head", "#toolbar", "#dir-rail", ".dirtab.active", "#view-body", "#root"]
        .map((selector) => getComputedStyle(document.querySelector(selector)).backgroundColor));
      expect(new Set(fills)).toEqual(new Set(["rgba(0, 0, 0, 0)"]));
      expect(await page.evaluate(() => getComputedStyle(document.querySelector(".dirtab.active"), "::before").content)).toBe("none");
    }, { width: 1280, height: 740 });
  }, 30_000);
}

for (const kind of ["project", "workspace"]) for (const width of [390, 320]) {
  it(`collects the ${kind} actions in a menu with icons and words at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountHeader(page, basePath, { kind });
      await page.locator("[data-rail-menu]").tap();
      await captureLayout(page, `header-navigation-menu-${kind}-${width}.png`);
      const menu = await page.evaluate(() => {
        const panel = document.querySelector(".dirmenu");
        const { left, right, top, bottom } = panel.getBoundingClientRect();
        return { left, right, top, bottom, fill: getComputedStyle(panel).backgroundColor, width: innerWidth, height: innerHeight,
          rows: [...panel.querySelectorAll("button")].map((row) => ({
            label: row.querySelector(".dirtab-label").textContent, icon: row.querySelector("svg").getBoundingClientRect().width,
            height: row.getBoundingClientRect().height,
            onTop: row.contains(document.elementFromPoint(row.getBoundingClientRect().left + 20, row.getBoundingClientRect().top + 20)),
          })) };
      });
      expect(menu.rows.map((row) => row.label)).toEqual(LABELS[kind]);
      expect(menu.rows.every((row) => row.icon === 18 && row.height >= 44 && row.onTop), JSON.stringify(menu)).toBe(true);
      expect(menu.fill).not.toBe("rgba(0, 0, 0, 0)");
      expect(menu.left).toBeGreaterThanOrEqual(0);
      expect(menu.right).toBeLessThanOrEqual(menu.width);
      expect(menu.bottom).toBeLessThanOrEqual(menu.height);

      await page.locator('.dirmenu [data-tab="tasks"]').tap();
      expect(await page.evaluate(() => window.__selected)).toEqual(["tasks"]);
      expect(await page.locator(".dirmenu").isVisible()).toBe(false);
      expect(await page.evaluate(() => document.activeElement.matches("[data-rail-menu]"))).toBe(true);
      expect(await page.locator("[data-rail-menu]").getAttribute("aria-label")).toBe("Navigation menu, Tasks, 12 unread");
    }, { width, height: 740, hasTouch: true });
  }, 30_000);
}

for (const width of [390, 320]) {
  it(`reaches the project from the keyboard with a workspace open at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountHeader(page, basePath, { kind: "workspace" });
      const link = page.locator("[data-project-return]");
      await page.locator("#inbox-open").focus();
      await page.keyboard.press("Tab");
      await expect.poll(() => link.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { focused: element.matches(":focus-visible"), outline: getComputedStyle(element).outlineWidth, width,
          onTop: element.contains(document.elementFromPoint(left + width / 2, top + height / 2)) };
      })).toEqual({ focused: true, outline: "2px", width: width === 320 ? 32 : 44, onTop: true });
      await captureLayout(page, `header-navigation-project-focus-${width}.png`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "project", projectId: "build" });
    }, { width, height: 740, hasTouch: true });
  }, 30_000);
}

// The page's gaps leave the header 20px narrower than the window, and a 420px
// header is the first to tighten its spacing.
const AGENTS_WIDTHS = [
  { width: 441, head: 421 }, { width: 440, head: 420 }, { width: 421, head: 401 }, { width: 390, head: 370 }, { width: 320, head: 300 },
];
for (const { width, head } of AGENTS_WIDTHS) for (const longNames of [false, true]) {
  it(`keeps the workspace name clear of an Agents button that opens by tap at ${width}px${longNames ? ", long names" : ""}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountHeader(page, basePath, { kind: "workspace", longNames });
      const agents = page.locator('[data-select="agents"]');
      const facts = await page.evaluate(() => {
        const button = document.querySelector('[data-select="agents"]');
        const name = document.querySelector(".tb-workspace-link .tb-name").getBoundingClientRect();
        const target = button.getBoundingClientRect();
        return { head: document.querySelector("#view-head").getBoundingClientRect().width, buttonWidth: target.width, buttonHeight: target.height, nameRight: name.right, nameWidth: name.width, buttonLeft: target.left, text: button.innerText,
          icons: [...button.querySelectorAll("svg")].filter((icon) => icon.getClientRects().length > 0).length };
      });
      expect(facts.nameRight, JSON.stringify(facts)).toBeLessThanOrEqual(facts.buttonLeft);
      expect(facts.nameWidth, JSON.stringify(facts)).toBeGreaterThanOrEqual(40);
      expect(facts.buttonWidth, JSON.stringify(facts)).toBeGreaterThanOrEqual(44);
      expect(facts).toMatchObject({ head, text: "", icons: 2, buttonHeight: 44 });
      expect(await agents.getAttribute("aria-label")).toMatch(/^Agents in /);

      await agents.tap();
      const picker = page.locator(".tb-picker");
      await picker.waitFor();
      const box = await picker.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await agents.getAttribute("aria-expanded")).toBe("true");
      await captureLayout(page, `header-navigation-agents-${width}${longNames ? "-long" : ""}.png`);
    }, { width, height: 740, hasTouch: true });
  }, 30_000);
}

for (const active of ["tasks", "files"]) {
  it(`fits the labelled Tasks tab to its badge with ${active} selected and reduced motion`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountHeader(page, basePath, { kind: "project", active });
      for (const [unread, face, asks = 0] of [[0, ""], [4, "4"], [12, "12"], [120, "99+"], [120, "?99+", 1], [0, ""]]) {
        const spacing = await page.locator("[data-tab=tasks]").evaluate(async (tab, { unread, asks }) => {
          window.__layoutModules.directoryRail.paintFaceCount(tab, unread, { asks, updates: 0 });
          await Promise.resolve();
          const box = selector => tab.querySelector(selector).getBoundingClientRect();
          const icon = box("svg"), label = box(".dirtab-label"), badge = box(".dirtab-count");
          const { left, right } = tab.getBoundingClientRect();
          const padding = parseFloat(getComputedStyle(tab.nextElementSibling).paddingRight);
          return {
            face: tab.querySelector(".dirtab-count").textContent,
            start: icon.left - left - padding, end: right - (badge.width ? badge.right : label.right) - padding,
            gap: badge.width ? badge.left - label.right : label.left - icon.right,
            moving: tab.getAnimations({ subtree: true }).length,
          };
        }, { unread, asks });
        expect(spacing).toEqual({ face, start: 0, end: 0, gap: 6, moving: 0 });
      }
    }, { width: 1280, height: 740 });
  });
}

it("glides the Tasks tab and its neighbour through badge arrival, growth and removal", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mountHeader(page, basePath, { kind: "workspace" });
    await page.addStyleTag({ content: ":root { --motion-panel:1000ms; --motion-ease:linear }" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const count of [0, 1, 25, 120]) {
      const [before, start, middle, end] = await page.locator("[data-tab=tasks]").evaluate(async (tab, unread) => {
        const measure = () => [tab.getBoundingClientRect().width, tab.previousElementSibling.getBoundingClientRect().left];
        const before = measure();
        window.__layoutModules.directoryRail.paintFaceCount(tab, unread);
        await Promise.resolve();
        const animations = tab.getAnimations({ subtree: true });
        const seek = time => {
          for (const animation of animations) { animation.pause(); animation.currentTime = time; }
          return measure();
        };
        const start = seek(0), middle = seek(500);
        for (const animation of animations) animation.finish();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [before, start, middle, measure()];
      }, count);
      start.forEach((value, i) => expect(value).toBeCloseTo(before[i], 1));
      expect(end[0]).not.toBe(before[0]);
      expect(end[1]).not.toBe(before[1]);
      middle.forEach((value, i) => expect(value).toBeCloseTo((before[i] + end[i]) / 2, 0));
    }
  }, { width: 1280, height: 740 });
});

it("keeps the widest badge and scrolling page tabs clear of the toolbar from a 760px head", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountHeader(page, basePath, { kind: "project", pages: ["Assets", "Calendar", "Notes", "Schedule"] });
    await page.locator("[data-tab=tasks]").evaluate(tab =>
      window.__layoutModules.directoryRail.paintFaceCount(tab, 120, { asks: 1, updates: 0 }));
    for (const width of [760, 850, 1024, 1280]) {
      await page.setViewportSize({ width: width + 20, height: 740 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const row = await page.locator("#view-head").evaluate(head => {
        const box = selector => head.querySelector(selector).getBoundingClientRect();
        const strip = box(".dirtabs");
        return {
          width: head.clientWidth, spill: head.scrollWidth - head.clientWidth,
          clear: box("#toolbar [data-select=agents]").right <= strip.left && strip.right <= box(".dirsettings").left,
          visible: box("[data-tab=tasks] .dirtab-label").width > 0 && box("[data-tab=tasks] .dirtab-count").right <= strip.right,
        };
      });
      expect(row).toEqual({ width, spill: 0, clear: true, visible: true });
    }
  }, { width: 1440, height: 740 });
});

it.each([[760, "Schedule"], [800, "Calendar"]])("keeps the selected page visible at %ipx and lets the reader scroll back to Tasks", async (width, active) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountHeader(page, basePath, { kind: "project", pages: ["Assets", "Calendar", "Notes", "Schedule"], active: "page:" + active });
    const strip = page.locator(".dirtabs");
    const clipped = (count) => strip.evaluate(async (row, unread) => {
      window.__layoutModules.directoryRail.paintFaceCount(row.querySelector("[data-tab=tasks]"), unread, { asks: 1, updates: 0 });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return row.querySelector(".active").getBoundingClientRect().right - row.getBoundingClientRect().right;
    }, count);
    expect(await clipped(120)).toBeLessThan(1);
    await strip.evaluate(row => { row.scrollLeft = 0; });
    await clipped(1);
    expect(await strip.evaluate(row => row.scrollLeft)).toBe(0);
  }, { width: width + 20, height: 740 });
});

// 1024 shows words, 600 icons alone, 390 the trigger and, opened, its menu.
for (const width of [1024, 600, 390, 320]) {
  it(`keeps a count clear of the word and the caret beside it at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountHeader(page, basePath, { kind: "workspace" });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const positions = () => page.locator("#dir-rail button:visible").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left));
      const before = await positions();
      await page.evaluate(() => {
        window.__layoutModules.directoryRail.paintFaceCount(document.querySelector("[data-tab=tasks]"), 1250, { asks: 1, updates: 0 });
      });
      if (width < 1024) expect(await positions()).toEqual(before);
      expect(await page.locator("[data-tab=tasks] .dirtab-count").textContent()).toBe("?99+");
      if (width < 560) await page.locator("[data-rail-menu]").tap();
      const covered = await page.evaluate(() => [...document.querySelectorAll("#dir-rail .dirtab-count")]
        .filter((badge) => badge.getClientRects().length > 0).map((badge) => {
          const count = badge.getBoundingClientRect();
          const cell = badge.closest(".dirtab");
          const beside = [...cell.querySelectorAll(".dirtab-label, .dirtab-caret path")].filter((part) => part.getClientRects().length > 0);
          const meets = (part) => {
            const box = part.getBoundingClientRect();
            return box.left < count.right && count.left < box.right && box.top < count.bottom && count.top < box.bottom;
          };
          return { beside: beside.length, covers: beside.filter(meets).length, inside: count.right <= cell.getBoundingClientRect().right + 8 && count.top >= document.querySelector("#view-head").getBoundingClientRect().top };
        }));
      await captureLayout(page, `header-navigation-count-${width}.png`);
      const cell = { beside: 1, covers: 0, inside: true };
      expect(covered).toEqual({ 1024: [cell], 600: [{ ...cell, beside: 0 }] }[width] || [cell, cell]);
    }, { width, height: 740, hasTouch: width < 600 });
  }, 30_000);
}

it("closes the menu when the header grows a row, and by a press on the page", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountHeader(page, basePath, { kind: "project" });
    const isOpen = () => page.evaluate(() => document.querySelector("#dir-rail").dataset.menu === "open");
    await page.locator("[data-rail-menu]").click();
    expect(await isOpen()).toBe(true);
    await page.mouse.click(60, 600);
    expect(await isOpen()).toBe(false);
    await page.locator("[data-rail-menu]").click();
    await page.setViewportSize({ width: 1100, height: 740 });
    await page.waitForFunction(() => document.querySelector("#dir-rail").dataset.menu !== "open");
  }, { width: 390, height: 740 });
}, 30_000);
