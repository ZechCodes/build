// #303: the chat's Back control in a real browser. The chevron becomes the
// unread bubble and turns back from wherever it stands, while the button, the
// header around it and Back itself stay as they were.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { SIDE_PANEL_DEVICE, inboxChatRow, mountSidePanel, openInboxChat, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { attention: "src/core/inboxAttention.js" };
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(modules) }); });
afterAll(async () => { await session?.close(); });

const BACK = "#conversation-host #rail-panel [data-chat-back]";
const SIZES = [["desktop", { width: 1180, height: 840 }], ["phone", { width: 390, height: 844, hasTouch: true }]];

/** Runs in the page: what the control looks like, and a hand on its motion. */
function installBadgeProbe(selector) {
  const button = () => document.querySelector(selector);
  const box = (node) => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; };
  const effects = () => button().getAnimations({ subtree: true });
  const arm = () => button().querySelector(".back-badge-arm");
  window.__badge = {
    publish: (count) => window.__layoutModules.attention.publishUnreadConversations(count),
    read: () => ({ arm: { width: parseFloat(getComputedStyle(arm()).width), height: parseFloat(getComputedStyle(arm()).height) },
      number: button().querySelector(".back-badge-number").textContent,
      opacity: Number(getComputedStyle(button().querySelector(".back-badge-number")).opacity),
      moving: effects().length, label: button().getAttribute("aria-label") }),
    frame: () => ({ button: box(button()), bar: box(button().parentElement), next: box(button().parentElement.querySelector(".chat-head-crumbs")) }),
    hold: (at) => effects().forEach((effect) => { effect.pause(); effect.currentTime = at; }),
    finish: () => effects().forEach((effect) => effect.finish()),
  };
}

async function openChat(page, basePath, options = {}) {
  await mountSidePanel(page, basePath, { preferred: "one", modules, ...options });
  await openInboxChat(page);
  await page.locator(`${BACK} .back-badge`).waitFor({ state: "visible" });
  await page.evaluate(() => Promise.all(document.getAnimations().map((effect) => effect.finished.catch(() => {}))));
  await page.evaluate(installBadgeProbe, BACK);
}

const settledAt = (page, count) => page.evaluate((count) => {
  window.__badge.publish(count);
  window.__badge.finish();
}, count);

describe.each(SIZES)("the Back badge on a %s", (_name, size) => {
  it("morphs both ways without moving the button or its header", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      await settledAt(page, 0);
      const seen = await page.evaluate(() => {
        const { publish, read, frame, hold, finish } = window.__badge;
        const step = () => ({ ...read(), frame: frame() });
        const chevron = step();
        publish(1); hold(140); const opening = step();
        finish(); const one = step();
        publish(99); finish(); const most = step();
        publish(100); const over = step();
        publish(0); hold(140); const closing = step();
        finish(); const again = step();
        return { chevron, opening, one, most, over, closing, again };
      });
      expect(seen.chevron.arm.width).toBeCloseTo(7, 0);
      expect(seen.chevron.arm.height).toBeLessThan(1.5);
      expect(seen.chevron.opacity).toBe(0);
      for (const half of [seen.opening, seen.closing]) {
        expect(half.moving).toBeGreaterThan(0);
        expect(half.arm.height).toBeGreaterThan(2);
        expect(half.arm.height).toBeLessThan(17.9);
      }
      expect(seen.one).toMatchObject({ arm: { width: 18, height: 18 }, number: "1", opacity: 1 });
      expect(seen.most).toMatchObject({ arm: { width: 22, height: 18 }, number: "99", opacity: 1 });
      expect(seen.over).toMatchObject({ number: "99", moving: 0, label: "Back to Inbox, 100 unread conversations" });
      expect(seen.closing.number).toBe("99");
      expect(seen.again.arm).toEqual(seen.chevron.arm);
      for (const step of Object.values(seen)) expect(step.frame).toEqual(seen.chevron.frame);
      // The widest bubble stays inside the button.
      expect(seen.chevron.frame.button.width).toBeGreaterThanOrEqual(22);
    }, size);
  });

  it.each([
    [0, "", "Back to Inbox"],
    [7, "7", "Back to Inbox, 7 unread conversations"],
  ])("goes back to the list when pressed at %i", async (count, number, label) => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      await settledAt(page, count);
      const back = page.locator("#conversation-host").getByRole("button", { name: label, exact: true });
      expect(await back.evaluate((button, selector) => button.matches(selector), BACK)).toBe(true);
      expect(await back.locator(".back-badge").getAttribute("data-digits")).toBe(String(number.length));
      if (count) expect(await back.locator(".back-badge-number").textContent()).toBe(number);
      expect(await page.evaluate(() => document.body.dataset.panelFace)).toBe("detail");
      // A finger on the phone, a mouse on the desktop.
      await (size.hasTouch ? back.tap() : back.click());
      await page.waitForFunction(() => document.body.dataset.panelFace === "list"
        && document.querySelector("#conversation-host").inert
        && document.querySelector("#inbox-rail").contains(document.activeElement));
      expect(await (await inboxChatRow(page)).isVisible()).toBe(true);
    }, size);
  });

  it("turns round from where it stands, and Back works half way", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      await settledAt(page, 0);
      await page.locator(BACK).focus();
      const turn = await page.evaluate(() => {
        const { publish, read, hold } = window.__badge;
        publish(3); hold(100); const before = read();
        publish(0); const after = read();
        hold(60); const closing = read();
        publish(4); const reopened = read();
        return { before, after, closing, reopened, focused: document.activeElement.matches("[data-chat-back]") };
      });
      expect(turn.after.arm.height).toBeCloseTo(turn.before.arm.height, 1);
      expect(turn.closing.arm.height).toBeLessThan(turn.before.arm.height);
      expect(turn.reopened.arm.height).toBeCloseTo(turn.closing.arm.height, 1);
      expect(turn.focused).toBe(true);
      await page.evaluate((selector) => document.querySelector(selector).click(), BACK);
      expect(await page.evaluate(() => document.body.dataset.panelFace)).toBe("list");
    }, size);
  });
});

it("changes at once with reduced motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { motion: "reduce" });
    const steps = await page.evaluate(() => [0, 5, 0].map((count) => {
      window.__badge.publish(count);
      return window.__badge.read();
    }));
    expect(steps.map((step) => step.moving)).toEqual([0, 0, 0]);
    expect(steps.map((step) => step.arm.height > 17)).toEqual([false, true, false]);
  });
});

it("follows messages and reads as the cache changes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath);
    const setUnread = (unread) => page.evaluate(async ({ deviceId, unread }) => {
      const { cache } = window.__layoutModules;
      const address = { deviceId, entityId: "panel-project-run", kind: "row" };
      const row = (await cache.readCached(address)).value;
      const agents = row.agents.map((agent) => (agent.id === "reviewer"
        ? { ...agent, unread_count: unread, read_through_sequence: 3 - unread } : agent));
      await cache.writeCached(address, { ...row, agents });
    }, { deviceId: SIDE_PANEL_DEVICE, unread });
    const label = (text) => page.locator(`${BACK}[aria-label="${text}"]`).waitFor({ state: "visible" });
    await setUnread(0);
    await label("Back to Inbox");
    await setUnread(2);
    await label("Back to Inbox, 1 unread conversation");
    await setUnread(0);
    await label("Back to Inbox");
  });
});
