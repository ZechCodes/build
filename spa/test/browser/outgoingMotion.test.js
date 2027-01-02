// A sent message travels from the composer to its row, once (#418), on the
// production rail in Chromium: where it starts, that nothing jumps, and that
// nothing but the press plays it.
import { expect, it } from "vitest";
import { chatMenuModuleGroups, settled } from "./chatMenuSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountSender, NEXT_SEQUENCE, pressSend, rowMotions, sampleSend, SENDER_SIZES } from "./outgoingMotionProbe.mjs";

const session = await useLayoutSession([], chatMenuModuleGroups.map(Object.values));

const onSender = (size, check, { reducedMotion = "no-preference", ...seed } = {}) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion });
  await mountSender(page, basePath, seed);
  await check(page);
}, SENDER_SIZES[size]);

const quiet = async (page) => { await page.waitForTimeout(300); await settled(page); };
const LONG = Array.from({ length: 30 }, (_, line) => `Line ${line} of a long message`).join("\n");

it.each(["desktop", "phone", "keyboard"].flatMap((size) => [[size, "short", "On my way"], [size, "long", LONG]]))(
  "carries a message up from the composer on %s, %s", async (size, length, text) => {
    await onSender(size, async (page) => {
      const { frames, composerBottom } = await sampleSend(page, text);
      await captureLayout(page, `outgoing-${size}-${length}.png`);
      const rest = frames.at(-1);
      const motions = await rowMotions(page);
      expect(motions.map((motion) => motion.kind)).toEqual(["send"]);
      const start = rest.bottom + parseFloat(motions[0].from.slice("translateY(".length));
      expect(Math.abs(start - composerBottom)).toBeLessThan(2);
      expect(rest.opacity).toBe(1);
      expect(Math.abs(rest.fromEnd)).toBeLessThan(2);
      for (const [index, frame] of frames.entries()) {
        expect(frame.copies).toBe(0);
        expect(frame.offset).toBe(rest.offset);
        expect(frame.bottom).toBeLessThanOrEqual(composerBottom + 1);
        if (index) expect(frame.bottom).toBeLessThanOrEqual(frames[index - 1].bottom + 1);
      }
    });
  }, 30_000);

it("never plays again: not for the receipt, a reply, a repaint, or a return visit", async () => {
  await onSender("desktop", async (page) => {
    await pressSend(page, "Only once");
    await page.waitForFunction(() => window.__rowMotions.length === 1);
    const row = await page.evaluateHandle(() => [...document.querySelectorAll(".thread-items > .user")].at(-1));
    await page.waitForFunction(() => window.__answerMenuPost);
    await page.evaluate((sequence) => window.__answerMenuPost(sequence), NEXT_SEQUENCE);
    await page.waitForSelector(`.thread-items > [data-key="${NEXT_SEQUENCE}"]`);
    expect(await row.evaluate((element) => element.isConnected && element.dataset.key)).toBe(String(NEXT_SEQUENCE));
    await page.evaluate(() => window.__repaintMenuAgent({ working: true }));
    await quiet(page);
    await page.evaluate(() => window.__standMenuRail());
    await page.waitForSelector(`.thread-items > [data-key="${NEXT_SEQUENCE}"]`);
    await quiet(page);
    expect((await rowMotions(page)).filter((motion) => motion.text.includes("Only once")).map((motion) => motion.kind)).toEqual(["send"]);
  });
}, 30_000);

it("gives each of several quick sends its own motion", async () => {
  await onSender("phone", async (page) => {
    // The box opens when it takes the focus; the sends follow one another, not that.
    await page.locator("#railinput").focus();
    await settled(page);
    for (const text of ["First quick", "Second quick", "Third quick"]) {
      await page.locator("#railinput").fill(text);
      await page.locator("#rail-composer .composer-send").click();
    }
    await quiet(page);
    const motions = await rowMotions(page);
    expect(motions.map((motion) => motion.kind), JSON.stringify(motions)).toEqual(["send", "send", "send"]);
    expect(motions.map((motion) => motion.text.match(/\w+ quick/)[0])).toEqual(["First quick", "Second quick", "Third quick"]);
  });
}, 30_000);

it("carries a message with a file", async () => {
  await onSender("desktop", async (page) => {
    await page.locator('#rail-composer input[type="file"]').first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
    await page.waitForSelector("#rail-composer .composer-send:not([disabled])");
    const { frames } = await sampleSend(page, "See the notes");
    expect((await rowMotions(page)).map((motion) => motion.kind)).toEqual(["send"]);
    expect(new Set(frames.map((frame) => frame.offset)).size).toBe(1);
  });
}, 30_000);

it("puts the message straight in place under reduced motion", async () => {
  await onSender("phone", async (page) => {
    const { frames } = await sampleSend(page, "No motion please");
    expect((await rowMotions(page)).filter((motion) => motion.kind === "send")).toEqual([]);
    expect(frames.every((frame) => frame.opacity === 1 && Math.abs(frame.bottom - frames.at(-1).bottom) < 1)).toBe(true);
  }, { reducedMotion: "reduce" });
}, 30_000);

it("carries the first message of a new agent once", async () => {
  await onSender("desktop", async (page) => {
    await page.evaluate(() => window.__standMenuRail({ addingAgent: true }));
    await page.waitForFunction(() => !document.querySelector(".thread-items > *"));
    await settled(page);
    await pressSend(page, "Hello new agent");
    await page.waitForFunction(() => document.querySelector(".thread-items")?.textContent.includes("Hello new agent"));
    await quiet(page);
    expect((await rowMotions(page)).map((motion) => motion.kind)).toEqual(["send"]);
  });
}, 30_000);

it.each(["desktop", "phone"])("returns a reader in history to their own send on %s", async (size) => {
  await onSender(size, async (page) => {
    const scroller = page.locator("#rail-body");
    await scroller.evaluate(el => { el.scrollTop = 200; });
    await settled(page);
    const gap = () => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    expect(await gap()).toBeGreaterThan(100);
    await pressSend(page, "Continue from here");
    await page.locator(".thread-items .user .thread-body").getByText("Continue from here", { exact: true }).waitFor();
    await quiet(page);
    expect(await gap()).toBeLessThanOrEqual(1);
  });
}, 30_000);
