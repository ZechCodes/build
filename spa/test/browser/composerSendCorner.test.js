// Send's corner against the panel's (#299), on the production chat and task
// composers: a circle on the empty collapsed capsule, and a rounded rectangle an
// even distance inside the panel's curve while the composer stands open, or
// keeps a line for a draft.
import { expect, it } from "vitest";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountTaskReply, taskReplyModules } from "./taskReplyFixture.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";

const session = await useLayoutSession([], [...chatMenuModuleGroups.map(Object.values), Object.values(taskReplyModules)]);

const listening = {
  theme: "dark", models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6", audio_input: true }],
  agentOver: { model: "claude-opus-5-6", active_model: "claude-opus-5-6" },
};
const SURFACES = {
  chat: { root: "#rail-composer", mount: (page, basePath, width) => mountChatMenu(page, basePath, String(width), listening) },
  task: { root: "[data-task-composer]", mount: (page, basePath) => mountTaskReply(page, basePath, { theme: "dark" }) },
};
const SIZES = [[320, 640], [390, 844], [1320, 850]];
const HIT_TARGET = 36;
const DRAFT = "A draft that keeps going until it has to wrap, however wide the composer it is written in happens to be. ".repeat(3);

/** Both bottom right corners, measured from the inside of the panel's border. */
const readCorner = (page, root) => page.evaluate((root) => {
  const panel = document.querySelector(`${root} .composer`);
  const send = panel.querySelector(".composer-send");
  const [outer, inner] = [panel, send].map((element) => element.getBoundingClientRect());
  const [panelStyle, sendStyle] = [panel, send].map((element) => getComputedStyle(element));
  const border = parseFloat(panelStyle.borderRightWidth);
  const drawnRadius = (style, box) => {
    const radius = style.borderBottomRightRadius;
    const pixels = radius.endsWith("%") ? parseFloat(radius) / 100 * box.width : parseFloat(radius);
    return Math.min(pixels, box.width / 2, box.height / 2);
  };
  const round = (value) => Math.round(value * 100) / 100;
  const right = outer.right - border - inner.right;
  const bottom = outer.bottom - border - inner.bottom;
  const panelRadius = drawnRadius(panelStyle, outer) - border;
  const sendRadius = drawnRadius(sendStyle, inner);
  // Along the diagonal: an arc of radius r passes its box's corner at r(√2 - 1).
  const curve = Math.hypot(right, bottom) + (sendRadius - panelRadius) * (Math.SQRT2 - 1);
  return {
    expanded: panel.classList.contains("is-expanded"), size: [inner.width, inner.height].map(round),
    right: round(right), bottom: round(bottom), curve: round(curve), sendRadius: round(sendRadius),
  };
}, root);

// Soft, so one run reads and captures every state.
function expectEvenGap({ right, bottom, curve }) {
  expect.soft(bottom).toBeCloseTo(right, 1);
  expect.soft(curve).toBeCloseTo(right, 1);
}

function expectCompact(corner) {
  expect.soft(corner).toMatchObject({ expanded: false, size: [HIT_TARGET, HIT_TARGET], sendRadius: HIT_TARGET / 2 });
  expectEvenGap(corner);
}

function expectFitted(corner, expanded = true) {
  expect.soft(corner).toMatchObject({ expanded, size: [HIT_TARGET, HIT_TARGET] });
  expect.soft(corner.sendRadius).toBeLessThan(HIT_TARGET / 2);
  expectEvenGap(corner);
}

const cases = Object.keys(SURFACES).flatMap((surface) => SIZES.map(([width, height]) => [surface, width, height]));

it.each(cases)("fits Send to the %s composer's corner at %ipx", async (surface, width, height) => {
  const { root, mount } = SURFACES[surface];
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    const read = async (state) => {
      await settled(page);
      const corner = await readCorner(page, root);
      if (process.env.BUILD_LAYOUT_SCREENSHOTS) console.log(surface, width, state, JSON.stringify(corner));
      await captureLayout(page, `send-corner-${surface}-${width}-${state}.png`);
      return corner;
    };
    const field = page.locator(`${root} textarea:visible`).first();
    // A press outside, and the delay: the composer stays open after a press on
    // its own controls. Focusing the field makes the box grow upward, so the
    // place to press is measured once it stands still: measured on the way, it
    // is inside the box by the time the press lands.
    const leave = async () => {
      await settled(page);
      const { x, y, width: across } = await page.locator(root).boundingBox();
      await page.mouse.click(x + across / 2, y - 12);
      await passCollapseDelay(page);
    };
    await installClock(page);
    await page.evaluate(useToneForMicrophone);
    await mount(page, basePath, width);
    expectCompact(await read("compact"));

    await field.click();
    await page.keyboard.type(DRAFT);
    expectFitted(await read("text"));
    await leave();
    expectFitted(await read("text-collapsed"), false);

    await page.locator(`${root} .composer-mic`).click();
    await page.locator(`${root} .composer.has-voice`).waitFor();
    expectFitted(await read("recording"));
    await page.locator(`${root} [data-voice=discard]`).click();
    await leave();
    expectFitted(await read("recording-collapsed"), false);

    await field.fill("");
    await leave();
    expectCompact(await read("emptied-collapsed"));
  }, { width, height, deviceScaleFactor: 2, hasTouch: width <= 640 });
}, 60_000);
