// The order of the conversation composer's row (#576): runtime, message, model,
// paperclip, microphone, send. What gives way on a narrow phone, a tap on the
// runtime, and what is left when a part is missing.
import { expect, it } from "vitest";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { useWebKitButtonFocus } from "./webkitButtonFocus.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession(chatMenuModuleGroups.map(Object.values));
const LONG = "Internal Research Preview Extended Context Model 5.6";
const seed = ({ label = LONG, listens = true, working = true } = {}) => ({
  theme: "dark",
  models: [{ id: "m1", label, audio_input: listens, supports_effort: true }, { id: "deaf", label: "Deaf" }],
  agentOver: { model: "m1", active_model: "m1", working,
    working_time: { since: new Date(Date.now() - 1234 * 3_600_000).toISOString() } },
});

const PARTS = { runtime: ".rail-runtime", field: "#railinput", model: ".composer-model-button",
  attach: ".composer-attach", mic: ".composer-mic", send: "#railsend" };
/** Each part that is shown, from left to right. */
const readRow = (page) => page.evaluate((parts) => {
  const composer = document.querySelector("#rail-composer .composer").getBoundingClientRect();
  const shown = Object.entries(parts).map(([name, selector]) => {
    const { left, right, width, top, bottom } = document.querySelector(selector).getBoundingClientRect();
    return { name, left, right, width, middle: (top + bottom) / 2 };
  }).filter(({ width }) => width > 0).sort((one, other) => one.left - other.left);
  return { order: shown.map(({ name }) => name), left: composer.left, right: composer.right,
    ...Object.fromEntries(shown.map((part) => [part.name, part])) };
}, PARTS);

const withChat = (width, seeded, check) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(8000);
  await mountChatMenu(page, basePath, String(width), seeded);
  await settled(page);
  await check(page);
}, { width, height: 844, hasTouch: width <= 640 });

const expectNoOverlap = (row, order = row.order) => order.slice(1).forEach((name, index) =>
  expect(row[name].left, name).toBeGreaterThanOrEqual(row[order[index]].right - 0.5));

it.each([320, 390, 1320])("puts the controls together on the right at %ipx, and shortens the model first", async (width) => {
  await withChat(width, seed(), async (page) => {
    await page.locator(PARTS.mic).waitFor();
    const row = await readRow(page);
    expect(row.order).toEqual(["runtime", "field", "model", "attach", "mic", "send"]);
    expectNoOverlap(row);
    expect(row.field.width).toBeGreaterThanOrEqual(width === 320 ? 56 : 72);
    expect(row.model.width).toBeGreaterThanOrEqual(28);
    expect(row.right - row.send.right).toBeCloseTo(7, 0);

    await page.locator(PARTS.model).click();
    const popover = page.locator(".composer-settings");
    await popover.waitFor();
    await settled(page);
    const box = await popover.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    await page.keyboard.press("Escape");

    await page.locator(PARTS.field).fill("A draft");
    await settled(page);
    const open = await readRow(page);
    const controls = open.order.filter((name) => name !== "field");
    expect(controls).toEqual(["runtime", "model", "attach", "mic", "send"]);
    expectNoOverlap(open, controls);
    // A phone chat fills the screen. Even at 320px the model reaches its
    // 96px limit once the message has its own row.
    expect(open.model.width).toBeCloseTo(96, 0);
    for (const name of ["model", "attach", "mic", "send"]) expect(open[name].middle, name).toBeCloseTo(open.runtime.middle, 0);
  });
}, 40_000);

it.each([390, 1320])("focuses the message from the runtime at %ipx, in either shape", async (width) => {
  await withChat(width, seed(), async (page) => {
    const press = async () => {
      const { x, y, width: across, height } = await page.locator(PARTS.runtime).boundingBox();
      const point = [x + across / 2, y + height / 2];
      await (width <= 640 ? page.touchscreen.tap(...point) : page.mouse.click(...point));
      await settled(page);
    };
    const state = () => page.locator(PARTS.field).evaluate((input) => ({
      focused: document.activeElement === input, caret: input.selectionStart,
      expanded: input.closest(".composer").classList.contains("is-expanded"),
    }));
    await press();
    expect(await state()).toMatchObject({ focused: true, expanded: true });

    await page.keyboard.type("A draft");
    await page.keyboard.press("Home");
    await page.evaluate(() => {
      window.__blurs = 0;
      document.querySelector("#railinput").addEventListener("blur", () => { window.__blurs += 1; });
    });
    await press();
    expect(await state()).toEqual({ focused: true, expanded: true, caret: 0 });
    expect(await page.evaluate(() => window.__blurs)).toBe(0);
  });
}, 40_000);

it.each([390, 1320])("starts the message at the left edge at %ipx when no runtime shows", async (width) => {
  await withChat(width, seed({ working: false }), async (page) => {
    const row = await readRow(page);
    expect(row.order).toEqual(["field", "model", "attach", "mic", "send"]);
    expect(row.field.left - row.left).toBeCloseTo(7, 0);
  });
}, 30_000);

it("hides the microphone without a gap, and brings it back with a model that can listen", async () => {
  await withChat(390, seed({ label: "Opus" }), async (page) => {
    await page.locator(PARTS.mic).waitFor();
    const heard = await readRow(page);
    await page.locator(PARTS.mic).focus();
    await page.evaluate(() => window.__repaintMenuAgent({ model: "deaf", active_model: "deaf" }));
    await page.locator(PARTS.mic).waitFor({ state: "hidden" });
    await settled(page);
    expect(await page.evaluate(() => document.activeElement.id)).toBe("railinput");
    const deaf = await readRow(page);
    expect(deaf.order).not.toContain("mic");
    expect(deaf.send).toMatchObject({ left: heard.send.left, right: heard.send.right });
    expect(deaf.send.left - deaf.attach.right).toBeLessThanOrEqual(5);

    await page.evaluate(() => window.__repaintMenuAgent({ model: "m1", active_model: "m1" }));
    await page.locator(PARTS.mic).waitFor();
  });
}, 30_000);

it("closes model settings on a second tap with WebKit button focus", async () => {
  await withChat(390, seed(), async (page) => {
    // The conversation host is focusable in the live shell.
    await page.locator("#conversation-host").evaluate((host) => { host.tabIndex = -1; });
    await useWebKitButtonFocus(page);
    const button = page.locator(PARTS.model);
    await button.tap();
    expect(await button.getAttribute("aria-expanded")).toBe("true");
    await button.tap();
    expect(await button.getAttribute("aria-expanded")).toBe("false");
  });
}, 40_000);
