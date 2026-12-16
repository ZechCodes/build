import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { settled } from "./chatMenuSeed.mjs";
import { hoverNavigationControl, mountNavigationBreadcrumbs, navigationAppShim, navigationControlAppearance, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim], moduleGroups: [Object.values(navigationFixtureModules(true))],
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const toolbarControls = [".tb-project", ".tb-sel", ".tb-jump"];
const LAYOUT_BUTTON = "[data-layout-menu]";

// The side panel's three standings beside the navigation bar: floating and
// shut, docked (One column; a window too narrow to dock it floats instead),
// and floating open under the toolbar.
const STANDINGS = {
  floating: { layout: "workspace", open: false },
  docked: { layout: "one", open: false },
  "floating open": { layout: "workspace", open: true },
};

async function expectPanel(page, layout, open) {
  await page.waitForFunction(({ layout, open }) =>
    document.body.dataset.layout === layout &&
    document.body.classList.contains("panel-open") === open, { layout, open }, { timeout: 5000 });
  await settled(page);
  expect(await page.evaluate(() => [document.body.dataset.layout, document.body.classList.contains("panel-open")]))
    .toEqual([layout, open]);
}

/** Stand the saved layout, and open the floating panel from its own opener. */
async function standPanel(page, basePath, { theme, standing, width }) {
  const { layout, open } = STANDINGS[standing];
  await mountNavigationBreadcrumbs(page, basePath, { theme, kind: "projectTask", inboxHeader: true, layout });
  if (open) await page.locator("#inbox-open").click();
  const effective = width > 900 ? layout : "workspace";
  await expectPanel(page, effective, open);
  return effective;
}

/** Every control that shows and takes a press in the toolbar's own row, the
 *  global controls and a docked inbox head to its left included. The picker
 *  and body controls lie outside this row, regardless of ancestry. Each is
 *  marked so it can be found again whatever its markup. */
const barControls = (page) => page.evaluate(() => {
  const toolbar = document.querySelector("#toolbar").getBoundingClientRect();
  const name = (element) => {
    if (element.matches("[data-layout-menu]")) return "[data-layout-menu]";
    if (element.matches("[data-inbox-jump]")) return "[data-inbox-jump]";
    if (element.closest("#inbox-add")) return "#inbox-add button";
    return element.id ? `#${element.id}` : `.${element.classList[0]}`;
  };
  document.querySelectorAll("[data-bar-control]").forEach((element) => element.removeAttribute("data-bar-control"));
  return [...document.querySelectorAll('button, a[href], [role="button"], [role="tab"]')]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top >= toolbar.top && rect.bottom <= toolbar.bottom
        && rect.left >= 0 && rect.right <= toolbar.right && getComputedStyle(element).visibility === "visible"
        && element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }).map((element, index) => {
      element.dataset.barControl = String(index);
      return { selector: `[data-bar-control="${index}"]`, name: name(element),
        head: Boolean(element.closest("#inbox-rail .inbox-head")), selected: element.matches('.on, [aria-pressed="true"]') };
    });
});

async function expectInkOnlyHover(page, { selector, name, selected }, width) {
  const control = page.locator(selector);
  await page.mouse.move(width - 1, 843);
  const before = await navigationControlAppearance(control);
  await hoverNavigationControl(page, control);
  const hover = await navigationControlAppearance(control);
  const { accent } = hover;
  expect.soft(hover.colour, name).toBe(accent);
  // Selection may keep its indication; hovering must not add any fill.
  if (selected) expect.soft(hover.background, name).toBe(before.background);
  else expect.soft(hover.background, name).toBe("rgba(0, 0, 0, 0)");
  expect.soft(hover.shadow, name).toBe("none");
  expect.soft(hover.icons.every((colour) => colour === accent), name).toBe(true);
  expect(hover.bounds, name).toEqual(before.bounds);
  await page.mouse.move(width - 1, 843);
  await page.keyboard.press("Tab");
  await control.focus();
  const focus = await navigationControlAppearance(control);
  expect(focus.focusVisible, name).toBe(true);
  expect(focus.outline, name).toBe("solid");
  expect(focus.outlineWidth, name).toBeGreaterThanOrEqual(2);
  expect(focus.outlineColour, name).toBe(accent);
}

const names = (controls) => controls.map(({ name }) => name);

for (const width of [390, 1280]) for (const theme of ["light", "dark"]) for (const standing of Object.keys(STANDINGS)) {
  it(`every control in the visible navigation bar uses ink-only hover, inbox ${standing} ${width}px ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const docked = await standPanel(page, basePath, { theme, standing, width }) === "one";
      const controls = await barControls(page);
      const head = controls.filter((control) => control.head);
      // Docked, the inbox's head is the left end of the bar and carries the
      // way to the layout menu. Floating, only the opener stands there: the
      // card hangs under the bar and leaves every toolbar control in reach.
      expect(names(controls.filter((control) => !control.head)))
        .toEqual(docked ? toolbarControls : ["#inbox-open", ...toolbarControls]);
      if (docked) expect(names(head)).toContain(LAYOUT_BUTTON);
      else expect(names(head)).toEqual([]);
      for (const control of controls) await expectInkOnlyHover(page, control, width);
      if (docked) {
        // The Projects face wears its own head in the same row. The switch
        // between the faces stands at the list's foot, outside the bar: the
        // standing face keeps its fill under the pointer, and takes the shade
        // every control outside the bar takes.
        await page.locator('[data-inbox-view="projects"]').click();
        await page.mouse.move(width - 1, 843);
        const selected = page.locator('[data-inbox-view="projects"]');
        await expect.poll(() => selected.getAttribute("aria-pressed")).toBe("true");
        const background = await selected.evaluate((element) => getComputedStyle(element).backgroundColor);
        expect(background).not.toBe("rgba(0, 0, 0, 0)");
        await selected.hover();
        expect(await selected.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(background);
        expect.soft(await selected.evaluate((element) => getComputedStyle(element).boxShadow)).toContain("inset");
        const projectsHead = (await barControls(page)).filter((control) => control.head);
        expect(names(projectsHead)).toEqual(expect.arrayContaining(["#inbox-new-project", LAYOUT_BUTTON]));
        for (const control of projectsHead) await expectInkOnlyHover(page, control, width);
      }
    }, { width, height: 844 });
  }, 30_000);
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"]) {
  it(`the floating inbox keeps its outside-bar hover treatment ${width}px ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await standPanel(page, basePath, { theme, standing: "floating open", width });
      const bar = await page.locator("#toolbar").boundingBox();
      const buttons = page.locator("#inbox-header button:visible");
      const count = await buttons.count();
      const seen = [];
      for (let index = 0; index < count; index += 1) {
        const control = buttons.nth(index);
        const label = await control.evaluate((element) => element.getAttribute("aria-label") || element.title || element.className);
        seen.push(await control.evaluate((element, selector) => element.matches(selector), LAYOUT_BUTTON));
        const bounds = await control.boundingBox();
        expect(bounds.y, label).toBeGreaterThan(bar.y + bar.height);
        await hoverNavigationControl(page, control);
        const style = await navigationControlAppearance(control);
        // Filter and Jump have their own hover fill. An extra inset would darken it twice.
        if (await control.evaluate((button) => button.matches(".inbox-tool"))) expect(style.shadow, label).toBe("none");
        else expect(style.shadow, label).toContain("inset");
        expect(style.background, label).not.toBe("rgba(0, 0, 0, 0)");
      }
      // The card's head is there to be measured, the layout button with it.
      expect(seen).toContain(true);
      // Hovering took no press: the card is still open.
      await expectPanel(page, "workspace", true);
    }, { width, height: 844 });
  }, 30_000);
}
