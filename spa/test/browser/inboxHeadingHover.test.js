// The hover on a group's heading (#641): one shade in a row's shape, for as
// long as the pointer is anywhere on the heading, its own buttons included.
// Colours are read off the screen, since that is where two paints add up.
import { afterAll, beforeAll, expect, it } from "vitest";
import { groupedInboxModules as modules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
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

/** Where to look on a bar: past the ends of a row's box, and inside it clear of any words. */
async function pointsOf(group) {
  const bar = await group.locator(".conversation-heading").boundingBox();
  const row = await group.locator(".conversation-row [data-conversation-key]").first().boundingBox();
  const middle = bar.y + bar.height / 2;
  return {
    bar, row,
    outside: [[bar.x + 1, middle], [bar.x + bar.width - 1, middle]],
    inside: [[row.x + 2, middle], [bar.x + bar.width / 2, bar.y + 5], [row.x + row.width / 2, bar.y + bar.height - 5]],
  };
}

const boxes = (group) => group.evaluate((section) =>
  [section, ...section.querySelectorAll("*")].map((node) => node.getBoundingClientRect().toJSON()));

it.each(CASES)("paints one row-shaped hover on a $grouping heading, $panel, $theme", async (scene) => {
  const { width } = PANELS[scene.panel];
  await session.withPage(async ({ page, basePath }) => {
    const shoot = (name) => captureLayout(page, `${scene.panel}-${scene.theme}-${scene.grouping}-${name}.png`);
    const group = await mountPanel(page, basePath, scene);
    const heading = group.locator(".conversation-heading");
    const control = group.locator(GROUPINGS[scene.grouping].control);
    const { bar, row, outside, inside } = await pointsOf(group);
    const [rest] = await coloursAt(page, outside);
    const still = await boxes(group);

    await group.locator(".conversation-row [data-conversation-key]").first().hover();
    const [rowShade] = await coloursAt(page, [[row.x + row.width / 2, row.y + 3]]);
    await shoot("row");
    expect(rowShade).not.toBe(rest);

    const expectHover = async (where) => {
      expect.soft(await coloursAt(page, inside), `shade, ${where}`).toEqual(inside.map(() => rowShade));
      expect.soft(await coloursAt(page, outside), `past its ends, ${where}`).toEqual([rest, rest]);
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
    expect.soft(await coloursAt(page, outside), "past its ends, pressed").toEqual([rest, rest]);
    expect.soft(await heading.evaluate((node) => getComputedStyle(node).filter), "pressed").toBe("none");
    await page.mouse.up();
    await expect.poll(() => heading.getAttribute("aria-expanded")).toBe("false");
    // A folded status group moves to the foot of the list, and its heading hovers alike there.
    await heading.hover();
    const folded = await heading.boundingBox();
    const there = inside.slice(0, 2).map(([x, y]) => [x, y - bar.y + folded.y]);
    expect.soft(await coloursAt(page, there), "folded").toEqual([rowShade, rowShade]);
    await shoot("folded");
    await away(page);
    expect.soft(await coloursAt(page, there), "after the pointer left").toEqual([rest, rest]);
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
    const { bar, outside, inside } = await pointsOf(group);
    const button = await control.boundingBox();
    const face = [button.x + 4, button.y + button.height / 2];
    const [rest] = await coloursAt(page, outside);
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

it.each(Object.keys(GROUPINGS))("still rings a %s heading reached by keyboard", async (grouping) => {
  await session.withPage(async ({ page, basePath }) => {
    const group = await mountPanel(page, basePath, { panel: "docked", theme: "dark", grouping });
    const heading = group.locator(".conversation-heading");
    await page.keyboard.press("Tab");
    await heading.focus();
    const bar = await heading.boundingBox();
    const [ring, rest] = await coloursAt(page, [[bar.x + bar.width / 2, bar.y + 1], [bar.x + bar.width / 2, bar.y + 5]]);
    expect(ring).not.toBe(rest);
    await captureLayout(page, `docked-dark-${grouping}-focus.png`);
  }, { width: 1280, height: 800 });
}, 30_000);
