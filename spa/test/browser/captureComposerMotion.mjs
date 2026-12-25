// Record how the conversation's composer and activity panel move (#261): a
// screencast, and what each change measured frame by frame. Fails when the
// composer's bottom edge travels, when a reversed change jumps, or when
// anything moves under reduced motion.
// Run from spa/: node test/browser/captureComposerMotion.mjs <directory>
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { installClock } from "./composerCollapse.mjs";
import { COLLAPSE_DELAY_MS } from "../../src/core/composerExpansion.js";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { recordScreencast } from "./screencast.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
const seed = { theme: "dark", agentOver: { can_interrupt: true } };
const failures = [];

/** Sample the composer and the panel on every frame while `act` runs. */
async function sampled(page, act) {
  await page.evaluate(() => {
    const state = window.__motion = { frames: [], on: true };
    const height = (item) => item?.getBoundingClientRect().height ?? 0;
    const read = (now) => {
      const box = document.querySelector("#rail-composer .composer").getBoundingClientRect();
      state.frames.push({ now, box: box.height, bottom: box.bottom, panel: height(document.querySelector("#rail-activity [data-floating-panels-clip]")) });
      if (state.on) requestAnimationFrame(read);
    };
    read(performance.now());
  });
  await act();
  await settled(page);
  // Without motion everything lands between two frames: let one follow it.
  return page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    window.__motion.on = false;
    resolve(window.__motion.frames);
  }))));
}

/** When `key` started and stopped changing, and its largest step in one frame. */
function movement(frames, key) {
  const steps = frames.slice(1).map((frame, index) => ({ by: Math.abs(frame[key] - frames[index][key]), from: frames[index].now, to: frame.now }));
  const moving = steps.filter((step) => step.by > 0.05);
  if (!moving.length) return { ms: 0, frames: 0, largest: 0, distance: 0 };
  const values = frames.map((frame) => frame[key]);
  return { ms: Math.round(moving.at(-1).to - moving[0].from), frames: moving.length,
    largest: Math.round(Math.max(...moving.map((step) => step.by))), distance: Math.round(Math.max(...values) - Math.min(...values)) };
}

const focusInput = (page) => page.evaluate(() => document.querySelector("#railinput").focus());
/** Leave the field, with the delay before it closes already behind it. */
async function closeComposer(page) {
  await page.evaluate(() => document.activeElement.blur());
  await page.clock.fastForward(COLLAPSE_DELAY_MS);
}
const toggle = (page) => page.evaluate(() => document.querySelector('[data-floating-panel="subagents"]').click());

/** Each change, what it moves, and how many presses it takes. */
const CHANGES = [
  ["composer opens", "box", 1, focusInput],
  ["composer closes", "box", 1, closeComposer],
  ["composer reversed twice", "box", 3, async (page) => { await focusInput(page); await page.waitForTimeout(70); await closeComposer(page); await page.waitForTimeout(50); await focusInput(page); }],
  ["composer closes again", "box", 1, closeComposer],
  ["panel opens", "panel", 1, toggle],
  ["panel closes", "panel", 1, toggle],
  ["panel reversed twice", "panel", 3, async (page) => { await toggle(page); await page.waitForTimeout(70); await toggle(page); await page.waitForTimeout(50); await toggle(page); }],
  ["panel closes again", "panel", 1, toggle],
];

const session = await openLayoutSession({ moduleGroups: chatMenuModuleGroups.map(Object.values) });
try {
  const cases = [["390", 390, 844, "no-preference"], ["1320", 1320, 850, "no-preference"], ["390-reduced", 390, 844, "reduce"]];
  // One at a time: a busy page would drop the frames being measured.
  for (const [name, width, height, reducedMotion] of cases) await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion });
    await installClock(page);
    await mountChatMenu(page, basePath, name, seed);
    await recordScreencast(page, join(directory, name), async () => {
      for (const [change, key, presses, act] of CHANGES) {
        const frames = await sampled(page, () => act(page));
        const read = movement(frames, key);
        const bottoms = frames.map((frame) => frame.bottom);
        const drift = Math.max(...bottoms) - Math.min(...bottoms);
        console.log(JSON.stringify({ name, change, ...read, bottomDrift: Math.round(drift * 10) / 10 }));
        if (drift > 1) failures.push(`${name} ${change}: the composer's bottom edge moved ${drift}px`);
        if (!read.distance) failures.push(`${name} ${change}: nothing changed`);
        // A press may take two frames: the panel's rows can follow its heading by one.
        if (reducedMotion === "reduce" && read.frames > presses * 2) failures.push(`${name} ${change}: moved over ${read.frames} frames`);
        if (reducedMotion !== "reduce" && read.largest > read.distance * 0.6) failures.push(`${name} ${change}: jumped ${read.largest} of ${read.distance}px in one frame`);
        await page.waitForTimeout(250);
      }
    });
  }, { width, height });
} finally {
  await session.close();
}
if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
