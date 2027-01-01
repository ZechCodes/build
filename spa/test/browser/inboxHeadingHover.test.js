// The hover on a group's heading (#641): one shade in a row's shape, for as
// long as the pointer is anywhere on the heading, its own buttons included.
// Colours are read off the screen, since that is where two paints add up.
import { afterAll, beforeAll, expect, it } from "vitest";
import { groupedInboxModules as modules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { expandInboxGroup, groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 30_000);
afterAll(() => session?.close());

const GROUPINGS = {
  projects: { view: "projects", group: (page) => projectGroup(page, "device/Build"), control: "[data-project-action=agent]" },
  status: { view: "inbox", group: (page) => page.locator("[data-inbox-group=unread]"), control: "[data-inbox-mark-read]" },
};
const PANELS = {
  docked: { width: 1280, layout: "one" },
  floating: { width: 1280, layout: "workspace" },
  full: { width: 390 },
  narrow: { width: 320 },
};
const CASES = Object.keys(PANELS).flatMap((panel) => ["light", "dark"].flatMap((theme) =>
  Object.keys(GROUPINGS).map((grouping) => ({ panel, theme, grouping }))));

const away = (page) => page.mouse.move(page.viewportSize().width - 1, 1);

async function mountPanel(page, basePath, { panel, theme, grouping }) {
  const { width, layout } = PANELS[panel];
  await mountGroupedInbox(page, basePath, width < 900);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(({ theme, layout }) => {
    const modules = window.__layoutModules;
    modules.theme.applyTheme(theme);
    if (!layout) return;
    modules.layout.setLayoutPreference(layout);
    modules.layout.revealFace("list", { still: true });
  }, { theme, layout });
  await groupInboxBy(page, GROUPINGS[grouping].view);
  await away(page);
  return GROUPINGS[grouping].group(page);
}

/** The colours on screen at some points, as "r,g,b". */
async function coloursAt(page, points) {
  const shot = await page.screenshot({ animations: "disabled" });
  return page.evaluate(async ({ png, points }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return points.map(([x, y]) => [...context.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3).join(","));
  }, { png: shot.toString("base64"), points });
}

/** Where to look on a bar: both edges and the middle, clear of any words. */
async function pointsOf(group) {
  const bar = await group.locator(".conversation-heading").boundingBox();
  const row = await group.locator(".conversation-row [data-conversation-key]").first().boundingBox();
  const middle = bar.y + bar.height / 2;
  return {
    bar, row,
    edges: [[bar.x, middle], [bar.x + bar.width - 1, middle]],
    inside: [[bar.x + 4, middle], [bar.x + bar.width / 2, bar.y + 5], [row.x + row.width / 2, bar.y + bar.height - 5]],
  };
}

const boxes = (group) => group.evaluate((section) =>
  [section, ...section.querySelectorAll("*")].map((node) => node.getBoundingClientRect().toJSON()));

it.each(CASES)("paints one full-width hover on a $grouping heading, $panel, $theme", async (scene) => {
  const { width } = PANELS[scene.panel];
  await session.withPage(async ({ page, basePath }) => {
    const shoot = (name) => captureLayout(page, `${scene.panel}-${scene.theme}-${scene.grouping}-${name}.png`);
    const group = await mountPanel(page, basePath, scene);
    const heading = group.locator(".conversation-heading");
    const control = group.locator(GROUPINGS[scene.grouping].control);
    const { bar, row, edges, inside } = await pointsOf(group);
    const [rest] = await coloursAt(page, edges);
    const still = await boxes(group);

    await group.locator(".conversation-row [data-conversation-key]").first().hover();
    const [rowShade] = await coloursAt(page, [[row.x + row.width / 2, row.y + 3]]);
    await shoot("row");
    expect(rowShade).not.toBe(rest);

    const expectHover = async (where) => {
      expect.soft(await coloursAt(page, inside), `shade, ${where}`).toEqual(inside.map(() => rowShade));
      expect.soft(await coloursAt(page, edges), `at both edges, ${where}`).toEqual([rowShade, rowShade]);
      expect.soft(await boxes(group), `boxes, ${where}`).toEqual(still);
    };
    await page.mouse.move(bar.x + 60, bar.y + bar.height / 2);
    await expectHover("on the heading");
    await shoot("heading");

    const button = await control.boundingBox();
    const face = [[button.x + 4, button.y + button.height / 2]];
    const [quiet] = await coloursAt(page, face);
    await control.hover();
    await expectHover("on its button");
    expect.soft((await coloursAt(page, face))[0], "the button's own hover").not.toBe(quiet);
    await shoot("control");

    // A press keeps to the same shape, and leaves the buttons and the count in sight.
    await page.mouse.move(bar.x + 60, bar.y + bar.height / 2);
    await page.mouse.down();
    await shoot("press");
    const [pressed, left, right] = await coloursAt(page, [inside[1], ...edges]);
    expect.soft(pressed).not.toBe(rest);
    expect.soft([left, right], "pressed").toEqual([pressed, pressed]);
    expect.soft(await heading.evaluate((node) => getComputedStyle(node).filter), "pressed").toBe("none");
    await page.mouse.up();
    await expect.poll(() => heading.getAttribute("aria-expanded")).toBe("false");
    // A folded status group moves to the foot of the list, and its heading hovers alike there.
    await heading.hover();
    const folded = await heading.boundingBox();
    const there = edges.map(([x, y]) => [x, y - bar.y + folded.y]);
    expect.soft(await coloursAt(page, there), "folded").toEqual([rowShade, rowShade]);
    await shoot("folded");
    await away(page);
    expect.soft(await coloursAt(page, there), "after the pointer left").toEqual([rest, rest]);
  }, { width, height: 800 });
}, 30_000);

// Measure the ink of the checkbox. Its SVG viewport includes a clear margin,
// while a project badge fills its viewport.
const iconLeft = (svg) => {
  const stroke = parseFloat(getComputedStyle(svg).strokeWidth);
  const start = svg.getBBox().x - (svg.matches(".lucide") ? stroke / 2 : 0);
  return new DOMPoint(start, 0).matrixTransform(svg.getScreenCTM()).x;
};

async function checkRowFills(page, group, working, width) {
  const button = group.locator("[data-conversation-key]").first();
  const rail = await page.locator(".inbox-scroll").boundingBox();
  const row = await button.boundingBox();
  expect.soft([row.x, row.width]).toEqual([rail.x, rail.width]);
  const edges = [rail.x, rail.x + rail.width - 1].map(x => [x, row.y + row.height / 2]);
  const sample = [rail.x + rail.width / 2, row.y + 3];
  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => window.__layoutModules.theme.applyTheme(value), theme);
    const shoot = state => captureLayout(page, `inbox-${width}-${theme}-${state}.png`);
    const [rest] = await coloursAt(page, [sample]);
    await shoot("rest");
    await button.hover({ position: { x: 50, y: 12 } });
    const [shade, ...ends] = await coloursAt(page, [sample, ...edges]);
    expect.soft(shade).not.toBe(rest);
    expect.soft(ends).toEqual([shade, shade]);
    await shoot("row");
    await page.mouse.down();
    const [press, ...pressedEnds] = await coloursAt(page, [sample, ...edges]);
    expect.soft(press).not.toBe(rest);
    expect.soft(pressedEnds).toEqual([press, press]);
    await away(page);
    await page.mouse.up();
    await working.locator(".conversation-heading").hover();
    await shoot("heading");
    await away(page);
    // Show the selected state without navigating away from the phone list.
    await button.evaluate(node => node.setAttribute("aria-current", "page"));
    const [selected, ...selectedEnds] = await coloursAt(page, [sample, ...edges]);
    expect.soft(selected).not.toBe(rest);
    expect.soft(selectedEnds).toEqual([selected, selected]);
    expect.soft(await button.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.borderRadius, style.borderWidth];
    })).toEqual(["0px", "0px"]);
    await shoot("selected");
    await button.evaluate(node => node.removeAttribute("aria-current"));
  }
}

it.each(["narrow", "full", "docked"])("aligns Inbox rows and separates visible sections, %s", async (panel) => {
  const { width } = PANELS[panel];
  await session.withPage(async ({ page, basePath }) => {
    if (panel === "narrow") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 12 } });
    }
    const group = await mountPanel(page, basePath, { panel, theme: "light", grouping: "status" });
    const working = page.locator("[data-inbox-group=working]");
    const borders = () => page.locator("[data-inbox-group]:visible").evaluateAll(groups =>
      groups.map(node => [node.dataset.inboxGroup, getComputedStyle(node).borderTopWidth]));
    const separated = [["unread", "0px"], ["working", "1px"], ["idle", "1px"], ["done", "1px"]];
    expect.soft(await borders()).toEqual(separated);
    await expandInboxGroup(working);
    await away(page);
    await page.evaluate(() => document.fonts.ready);
    expect.soft(await borders()).toEqual(separated);
    const label = await group.locator(".conversation-heading-label b").boundingBox();
    if (panel === "narrow") expect(label.x).toBeGreaterThan(14);
    for (const selector of [".lucide-square-check", ".identity-badge"]) {
      const left = await group.locator(".conversation-icon " + selector).first().evaluate(iconLeft);
      expect.soft(Math.abs(left - label.x), selector).toBeLessThanOrEqual(0.5);
    }

    const logos = await working.locator(".conversation-icon svg:visible").all();
    expect(logos).toHaveLength(2);
    for (const icon of logos) {
      expect.soft(Math.abs(await icon.evaluate(iconLeft) - label.x), "working chat").toBeLessThanOrEqual(0.5);
    }

    await checkRowFills(page, group, working, width);
    await working.locator(".conversation-heading").click();
    await group.locator(".conversation-heading").click({ position: { x: 40, y: 12 } });
    expect.soft(await borders()).toEqual(separated);
  }, { width, height: 800 });
}, 30_000);

// A finger leaves :hover on what it tapped until the next tap. Chromium drops the emulated one at the next
// frame, so a resting pointer holds it here; the screen itself still says that it cannot hover.
it.each(Object.keys(GROUPINGS))("paints no hover on a touch screen's %s heading or its button", async (grouping) => {
  await session.withPage(async ({ page, basePath }) => {
    const group = await mountPanel(page, basePath, { panel: "full", theme: "light", grouping });
    expect(await page.evaluate(() => matchMedia("(hover:none)").matches)).toBe(true);
    // The page would take this pointer for a real mouse. A finger's leftover :hover sends it no events.
    await page.evaluate(() => { for (const type of ["pointerover", "pointermove"]) addEventListener(type, (event) => event.stopImmediatePropagation(), true); });
    const heading = group.locator(".conversation-heading");
    const control = group.locator(GROUPINGS[grouping].control);
    const { bar, edges, inside } = await pointsOf(group);
    const button = await control.boundingBox();
    const face = [button.x + 4, button.y + button.height / 2];
    const [rest] = await coloursAt(page, edges);
    const quiet = await coloursAt(page, [...inside, face]);
    expect(quiet).toEqual([rest, rest, rest, rest]);
    // A project's buttons are not there until a finger is held on it (#639).
    const onControl = grouping === "status" ? control : heading;
    for (const [hovered, x] of [[heading, bar.x + 60], [onControl, button.x + button.width / 2]]) {
      await page.mouse.move(x, bar.y + bar.height / 2);
      expect(await hovered.evaluate((node) => node.matches(":hover"))).toBe(true);
      expect(await coloursAt(page, [...inside, face])).toEqual(quiet);
    }
    await heading.tap();
    await expect.poll(() => heading.getAttribute("aria-expanded")).toBe("false");
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

it("keeps the keyboard ring above the action strip on a touch screen", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const group = await mountPanel(page, basePath, { panel: "full", theme: "dark", grouping: "status" });
    const button = group.locator("[data-conversation-key]").first();
    await page.keyboard.press("Tab");
    await button.focus();
    await group.locator("[data-actions-shown=focus] .row-actions").waitFor();
    const { x, y, width, height } = await button.boundingBox();
    const [left, right, inside] = await coloursAt(page, [
      [x + 1, y + height / 2], [x + width - 1, y + height / 2], [x + 4, y + height / 2],
    ]);
    expect(left).not.toBe(inside);
    expect(right).toBe(left);
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

it.each(Object.keys(GROUPINGS))("still rings a %s heading reached by keyboard", async (grouping) => {
  await session.withPage(async ({ page, basePath }) => {
    const group = await mountPanel(page, basePath, { panel: "docked", theme: "dark", grouping });
    const heading = group.locator(".conversation-heading");
    await page.keyboard.press("Tab");
    await heading.focus();
    const bar = await heading.boundingBox();
    const [ring, rest, end] = await coloursAt(page, [
      [bar.x + bar.width / 2, bar.y + 1], [bar.x + bar.width / 2, bar.y + 5],
      [bar.x + bar.width - 1, bar.y + bar.height / 2],
    ]);
    expect(ring).not.toBe(rest);
    expect(end).toBe(ring);
    await captureLayout(page, `docked-dark-${grouping}-focus.png`);
  }, { width: 1280, height: 800 });
}, 30_000);
