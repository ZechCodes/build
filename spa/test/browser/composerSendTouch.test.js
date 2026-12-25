// One tap on Send sends the draft once (#369), on the production chat and task
// composers: real touches from Chromium, a stand-in keyboard, and Safari's focus.
import { expect, it } from "vitest";
import { COLLAPSE_DELAY_MS } from "../../src/core/composerExpansion.js";
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountTask } from "./taskCommentPageFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountTaskReply } from "./taskReplyFixture.mjs";

const session = await useLayoutSession([deviceShim]);

const SURFACES = {
  chat: {
    root: "#rail-composer", sent: () => window.__menuPosts,
    mount: (page, basePath) => mountChatMenu(page, basePath, "touch", { theme: "dark", agentOver: { working: false } }),
  },
  "task chat": {
    root: "[data-task-composer]", sent: () => window.__taskReplies,
    mount: (page, basePath) => mountTaskReply(page, basePath, { theme: "dark" }),
  },
  "task page": {
    root: "[data-task-composer]", sent: () => window.__floatingBar.sent, mount: mountTask,
  },
};
const PHONE = { width: 390, height: 844 };
const KEYBOARD_HEIGHT = 336;
const DRAFT = "First line\nSecond line\nThird line";

/** The page as a phone has it. The conversation host takes focus, as
 *  core/conversationHost.js stands it, and the window loses the keyboard's
 *  height while a field has focus. */
async function standPhone(page) {
  await page.exposeFunction("__showKeyboard", (shown) =>
    page.setViewportSize({ ...PHONE, height: PHONE.height - (shown ? KEYBOARD_HEIGHT : 0) }));
  await page.evaluate(() => {
    document.querySelector("#conversation-host")?.setAttribute("tabindex", "-1");
    const follow = (shown) => (event) => { if (event.target.matches("textarea")) void window.__showKeyboard(shown); };
    document.addEventListener("focusin", follow(true));
    document.addEventListener("focusout", follow(false));
  });
}

/** Safari gives a pressed button no focus. Its nearest focusable ancestor gets
 *  it, or nothing does. This is the press's default action, so it comes last. */
const focusLikeSafari = () => window.addEventListener("mousedown", (event) => {
  const button = event.target.closest("button");
  if (!button || event.defaultPrevented) return;
  event.preventDefault();
  const ancestor = button.parentElement.closest("[tabindex]");
  if (ancestor) ancestor.focus({ preventScroll: true });
  else document.activeElement.blur();
});

async function touchscreen(page) {
  const cdp = await page.context().newCDPSession(page);
  const dispatch = (type, point) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: point ? [{ ...point, radiusX: 10, radiusY: 10, force: 1 }] : [],
  });
  return {
    down: (point) => dispatch("touchStart", point), move: (point) => dispatch("touchMove", point),
    up: () => dispatch("touchEnd"), cancel: () => dispatch("touchCancel"),
  };
}

async function withComposer(surface, check, { safari = false } = {}) {
  const { root, sent, mount } = SURFACES[surface];
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await installClock(page);
    await mount(page, basePath);
    await standPhone(page);
    if (safari) await page.evaluate(focusLikeSafari);
    const field = page.locator(`${root} textarea:visible`).first();
    const send = page.locator(`${root} .composer-send`);
    const read = () => page.evaluate((root) => {
      const input = [...document.querySelectorAll(`${root} textarea`)].find((node) => node.getClientRects().length);
      return { expanded: input.closest(".composer").classList.contains("is-expanded"),
        focused: document.activeElement === input, value: input.value };
    }, root);
    await field.tap();
    await page.waitForFunction((height) => window.innerHeight === height, PHONE.height - KEYBOARD_HEIGHT);
    await settled(page);
    await check({
      page, field, send, read, touch: await touchscreen(page),
      sentBodies: async () => (await page.evaluate(sent)).map((params) => params.body),
      write: async (text) => { await field.fill(text); await settled(page); },
      middleOfSend: async () => {
        const box = await send.boundingBox();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      },
    });
  }, { ...PHONE, hasTouch: true });
}

/** Long enough for a late or a second send, and the box's motion, to show. */
const afterGesture = async (page) => { await page.waitForTimeout(400); await settled(page); };

const surfaces = Object.keys(SURFACES);
const browsers = [["Chromium", false], ["Safari", true]];

it.each(surfaces.flatMap((surface) => browsers.map((browser) => [surface, ...browser])))(
  "sends a %s draft with one tap, on %s's focus", async (surface, browser, safari) => {
    await withComposer(surface, async ({ page, touch, read, sentBodies, write, middleOfSend }) => {
      const shot = (state) => captureLayout(page, `send-tap-${surface.replace(" ", "-")}-${browser}-${state}.png`);
      await write(DRAFT);
      expect(await read()).toEqual({ expanded: true, focused: true, value: DRAFT });
      await shot("before");
      await touch.down(await middleOfSend());
      await page.waitForTimeout(60);
      expect(await sentBodies()).toEqual([]);
      await touch.up();
      await afterGesture(page);
      await shot("after");
      expect.soft(await sentBodies()).toEqual([DRAFT]);
      expect.soft(await read()).toMatchObject({ expanded: true, focused: true });
    }, { safari });
  }, 30_000);

/** How long the field has been out of use when Send is tapped, and whether
 *  the composer still stands open. */
const LEFT = [["before it collapses", 5_000, true], ["from its one line", COLLAPSE_DELAY_MS, false]];

it.each(surfaces.flatMap((surface) => LEFT.map((left) => [surface, ...left])))(
  "sends a %s draft that was left, with one tap %s", async (surface, _when, ms, expanded) => {
    await withComposer(surface, async ({ page, field, read, touch, sentBodies, write, middleOfSend }) => {
      await write(DRAFT);
      await field.evaluate((input) => input.blur());
      await page.waitForFunction((height) => window.innerHeight === height, PHONE.height);
      await passCollapseDelay(page, ms);
      expect((await read()).expanded).toBe(expanded);
      await touch.down(await middleOfSend());
      await page.waitForTimeout(60);
      await touch.up();
      await afterGesture(page);
      expect(await sentBodies()).toEqual([DRAFT]);
    }, { safari: true });
  }, 30_000);

it.each(surfaces)("sends nothing from a %s gesture that ends elsewhere, and keeps the draft", async (surface) => {
  await withComposer(surface, async ({ page, touch, read, sentBodies, write, middleOfSend }) => {
    await write(DRAFT);
    const point = await middleOfSend();
    await touch.down(point);
    await touch.cancel();
    await afterGesture(page);
    expect(await sentBodies()).toEqual([]);

    await touch.down(point);
    await touch.move({ x: point.x - 60, y: point.y - 60 });
    await touch.move({ x: point.x - 160, y: point.y - 160 });
    await touch.up();
    await afterGesture(page);
    expect(await sentBodies()).toEqual([]);
    expect((await read()).value).toBe(DRAFT);
  }, { safari: true });
}, 30_000);

it.each(surfaces)("leaves a %s Send with nothing to send disabled, and sends by keyboard", async (surface) => {
  await withComposer(surface, async ({ page, touch, read, send, sentBodies, write, middleOfSend }) => {
    expect(await send.isDisabled()).toBe(true);
    await touch.down(await middleOfSend());
    await touch.up();
    await afterGesture(page);
    expect(await sentBodies()).toEqual([]);
    expect(await send.isDisabled()).toBe(true);

    await write(DRAFT);
    expect((await read()).value).toBe(DRAFT);
    await page.keyboard.press("Control+Enter");
    await afterGesture(page);
    expect(await sentBodies()).toEqual([DRAFT]);
  }, { safari: true });
}, 30_000);
