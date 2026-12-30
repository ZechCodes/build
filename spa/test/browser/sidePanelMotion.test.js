// #1667: the side panel's movement in a real browser. A face that leaves is
// inert and unfocused at once and hidden only when its slide ends; a reversal
// half way starts from where the pane stands; and with reduced motion every
// change is whole in the frame that made it. The page is the production one
// (sidePanelSeed.mjs) under the production stylesheet, whose global reduced
// motion rule is the one the panel's own rule has to beat.

import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, inboxChatRow, mountSidePanel, sidePanelChatKey, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups() }); });
afterAll(async () => { await session?.close(); });

const ONE_COLUMN = { width: 1180, height: 840 };
const FLOATING = { width: 760, height: 840 };
const WIDE = { width: 1720, height: 900 };
const frames = (page, count = 3) => page.evaluate((count) => new Promise((resolve) => {
  const step = (left) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve());
  step(count);
}), count);
const focusIn = (page, selector) => page.waitForFunction((selector) =>
  document.querySelector(selector).contains(document.activeElement), selector);

/** Runs in the page. What a face of the panel looks like right now. */
function installPanelProbe() {
  const PANES = { list: "#inbox-rail", detail: "#conversation-host", panel: "#side-panel", shell: "#shell" };
  const element = (name) => document.querySelector(PANES[name]);
  // A transition that takes time: the delayed `visibility` has none of its own.
  const slides = (name) => element(name).getAnimations().filter((effect) => effect.effect.getComputedTiming().duration > 1);
  const pane = (name) => {
    const node = element(name);
    const style = getComputedStyle(node);
    return { x: new DOMMatrixReadOnly(style.transform).m41, opacity: Number(style.opacity), visibility: style.visibility,
      inert: node.inert, focused: node.contains(document.activeElement), width: node.getBoundingClientRect().width,
      slides: slides(name).length };
  };
  window.__panelProbe = {
    pane,
    /** Every running effect on a part the layout moves. */
    moving: () => Object.keys(PANES).reduce((count, name) => count + element(name).getAnimations().length, 0),
    /** Parts inside the panel still on their way to being seen or unseen. A
     * part that transitions `visibility` hands the change to its children a
     * frame late, so one of these is a face that arrives a level at a time. */
    trailing: () => element("panel").getAnimations({ subtree: true })
      .filter((effect) => effect.transitionProperty === "visibility").length,
    read: () => ({ face: document.body.dataset.panelFace, layout: document.body.dataset.layout,
      open: document.body.classList.contains("panel-open"), list: pane("list"), detail: pane("detail"), panel: pane("panel"),
      viewLeft: document.querySelector("#view").getBoundingClientRect().left }),
    /** Hold the pane's slide at its midpoint, the delayed visibility with it. */
    holdHalfway: (name) => {
      const effects = element(name).getAnimations();
      for (const effect of effects) {
        effect.pause();
        const { duration } = effect.effect.getComputedTiming();
        if (duration > 1) effect.currentTime = duration / 2;
      }
      return effects.length;
    },
    chatRow: (key) => [...document.querySelectorAll("#inbox-list .conversation-row")]
      .find((row) => row.dataset.key === key)?.querySelector("button"),
  };
}

async function openChat(page, agentId) {
  await clickInboxChatTitle(page, agentId);
  // The conversation's own head: a project's rail stands up after a cache read,
  // behind a stand-in head that already has Back.
  await page.locator('#conversation-host[data-conversation="agent"] #rail-panel [data-chat-back]').waitFor({ state: "attached" });
}

/** Let what is moving finish, and wait for the frames a move of focus needs. */
async function settle(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((effect) => effect.finished.catch(() => {}))));
  await frames(page);
}

it("turns a conversation back half way through leaving, from where it stands, with no late end to undo it", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "one" });
    await page.evaluate(installPanelProbe);
    expect(await page.evaluate(() => document.body.dataset.layout)).toBe("one");
    await openChat(page);
    await settle(page);
    // Focus waited on the panel while the rail stood up, then went into it.
    await focusIn(page, "#rail-panel");

    const turn = await page.evaluate((key) => {
      const probe = window.__panelProbe;
      const before = probe.read();
      document.querySelector("#conversation-host [data-chat-back]").click();
      const held = probe.holdHalfway("detail");
      const halfway = probe.read();
      probe.chatRow(key).click();
      return { before, held, halfway, reopened: probe.read() };
    }, sidePanelChatKey());

    expect(turn.before.detail).toMatchObject({ x: 0, visibility: "visible", inert: false, focused: true });
    // Leaving: state, focus and inertness are committed while the pane is
    // still on its way out and still painted.
    expect(turn.halfway.face).toBe("list");
    expect(turn.held).toBeGreaterThan(0);
    expect(turn.halfway.detail.slides).toBeGreaterThan(0);
    expect(turn.halfway.detail.x).toBeGreaterThan(1);
    expect(turn.halfway.detail.x).toBeLessThan(turn.halfway.detail.width - 1);
    expect(turn.halfway.detail).toMatchObject({ visibility: "visible", inert: true, focused: false });
    expect(turn.halfway.list.inert).toBe(false);
    // Turned back: the same pane, from where it stood, answering again.
    expect(turn.reopened.face).toBe("detail");
    expect(turn.reopened.detail).toMatchObject({ visibility: "visible", inert: false });
    expect(Math.abs(turn.reopened.detail.x - turn.halfway.detail.x)).toBeLessThan(2);
    expect(turn.reopened.list.inert).toBe(true);

    await focusIn(page, "#conversation-host");
    await settle(page);
    const shown = { x: 0, opacity: 1, visibility: "visible", inert: false, focused: true };
    expect((await page.evaluate(() => window.__panelProbe.read())).detail).toMatchObject(shown);
    // Longer than the slide the reader interrupted: nothing of it comes due.
    await page.waitForTimeout(450);
    const later = await page.evaluate(() => window.__panelProbe.read());
    expect(later.face).toBe("detail");
    expect(later.detail).toMatchObject(shown);
    expect(later.list).toMatchObject({ visibility: "hidden", inert: true, focused: false });
  }, ONE_COLUMN);
}, 60000);

it("turns the list back half way through giving way to a conversation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "one" });
    await page.evaluate(installPanelProbe);
    const row = await inboxChatRow(page);
    await row.focus();

    const turn = await page.evaluate((key) => {
      const probe = window.__panelProbe;
      probe.chatRow(key).click();
      const held = probe.holdHalfway("list") + probe.holdHalfway("detail");
      const halfway = probe.read();
      document.querySelector("#conversation-host [data-chat-back]").click();
      return { held, halfway, back: probe.read() };
    }, sidePanelChatKey());

    expect(turn.held).toBeGreaterThan(0);
    expect(turn.halfway.face).toBe("detail");
    expect(turn.halfway.list.slides).toBeGreaterThan(0);
    expect(turn.halfway.list).toMatchObject({ visibility: "visible", inert: true, focused: false });
    expect(turn.halfway.list.opacity).toBeGreaterThan(0);
    expect(turn.halfway.list.opacity).toBeLessThan(1);
    expect(turn.halfway.detail.x).toBeGreaterThan(1);
    expect(turn.back.face).toBe("list");
    expect(turn.back.list).toMatchObject({ visibility: "visible", inert: false });
    expect(Math.abs(turn.back.list.opacity - turn.halfway.list.opacity)).toBeLessThan(0.05);
    expect(turn.back.detail.inert).toBe(true);

    await focusIn(page, "#inbox-rail");
    await settle(page);
    await page.waitForTimeout(450);
    const later = await page.evaluate(() => window.__panelProbe.read());
    expect(later.face).toBe("list");
    expect(later.list).toMatchObject({ x: 0, opacity: 1, visibility: "visible", inert: false, focused: true });
    expect(later.detail).toMatchObject({ visibility: "hidden", inert: true, focused: false });
    // Back lands on the row the reader came from.
    expect(await row.evaluate((button) => document.activeElement === button)).toBe(true);
  }, ONE_COLUMN);
}, 60000);

it("turns the floating panel back half way through closing, and Escape returns focus to its opener", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "one" });
    await page.evaluate(installPanelProbe);
    expect(await page.evaluate(() => window.__panelProbe.read())).toMatchObject({ layout: "workspace", open: false });
    const opener = page.locator("#inbox-open");
    await opener.click();
    await settle(page);
    expect((await page.evaluate(() => window.__panelProbe.read())).panel).toMatchObject({ opacity: 1, visibility: "visible", inert: false });

    const turn = await page.evaluate(() => {
      const probe = window.__panelProbe;
      const opener = document.querySelector("#inbox-open");
      opener.click();
      const held = probe.holdHalfway("panel");
      const halfway = probe.read();
      opener.click();
      return { held, halfway, reopened: probe.read() };
    });
    expect(turn.held).toBeGreaterThan(0);
    expect(turn.halfway.open).toBe(false);
    expect(turn.halfway.panel).toMatchObject({ visibility: "visible", inert: true });
    expect(turn.halfway.panel.opacity).toBeGreaterThan(0);
    expect(turn.halfway.panel.opacity).toBeLessThan(1);
    expect(turn.reopened.open).toBe(true);
    expect(turn.reopened.panel).toMatchObject({ visibility: "visible", inert: false });
    expect(Math.abs(turn.reopened.panel.opacity - turn.halfway.panel.opacity)).toBeLessThan(0.05);

    await settle(page);
    await page.waitForTimeout(450);
    expect(await page.evaluate(() => window.__panelProbe.read())).toMatchObject({ open: true,
      panel: { opacity: 1, visibility: "visible", inert: false } });
    await (await inboxChatRow(page)).focus();
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.body.classList.contains("panel-open"))).toBe(false);
    await page.waitForFunction(() => document.activeElement === document.querySelector("#inbox-open"));
    expect(await opener.getAttribute("aria-expanded")).toBe("false");
  }, FLOATING);
}, 60000);

/** Runs in the page. The production sheet's global rule, found in the sheets
 *  the page actually loaded, imports included. */
function globalReducedMotionRule() {
  const found = [];
  const walk = (rules, reduced) => {
    for (const rule of rules) {
      if (rule.styleSheet) walk(rule.styleSheet.cssRules, reduced);
      else if (rule.media) walk(rule.cssRules, reduced || /prefers-reduced-motion:\s*reduce/.test(rule.media.mediaText));
      else if (reduced && rule.style?.getPropertyValue("transition-duration")) {
        found.push({ selector: rule.selectorText, duration: rule.style.getPropertyValue("transition-duration"),
          priority: rule.style.getPropertyPriority("transition-duration") });
      }
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules, false);
  return found;
}

it("settles every panel change in its own frame under reduced motion, against the production sheet", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { motion: "reduce", preferred: "one" });
    await page.evaluate(installPanelProbe);
    // The conflict this guards: a .01ms duration forced on everything.
    const global = await page.evaluate(globalReducedMotionRule);
    expect(global.some((rule) => /\*/.test(rule.selector) && parseFloat(rule.duration) > 0 && rule.priority === "important")).toBe(true);
    await (await inboxChatRow(page)).waitFor({ state: "visible" });

    const opened = await page.evaluate((key) => {
      const probe = window.__panelProbe;
      probe.chatRow(key).click();
      return { ...probe.read(), moving: probe.moving(), trailing: probe.trailing(),
        row: getComputedStyle(probe.chatRow(key)).visibility };
    }, sidePanelChatKey());
    expect(opened.face).toBe("detail");
    expect(opened.moving).toBe(0);
    // The page-wide rule reaches every part inside the faces too: none of them
    // may take a frame of its own to follow its face in or out of sight.
    expect([opened.trailing, opened.row]).toEqual([0, "hidden"]);
    expect(opened.list).toMatchObject({ visibility: "hidden", inert: true });
    expect(opened.detail).toMatchObject({ x: 0, opacity: 1, visibility: "visible", inert: false });

    await page.locator("#conversation-host [data-chat-back]").waitFor({ state: "visible" });
    const closed = await page.evaluate(() => {
      const probe = window.__panelProbe;
      const back = document.querySelector("#conversation-host [data-chat-back]");
      const key = document.querySelector("#inbox-list .conversation-row").dataset.key;
      back.click();
      return { ...probe.read(), moving: probe.moving(), trailing: probe.trailing(),
        back: getComputedStyle(back).visibility, row: getComputedStyle(probe.chatRow(key)).visibility };
    });
    expect(closed.face).toBe("list");
    expect(closed.moving).toBe(0);
    expect([closed.trailing, closed.back, closed.row]).toEqual([0, "hidden", "visible"]);
    expect(closed.detail).toMatchObject({ visibility: "hidden", inert: true });
    expect(closed.list).toMatchObject({ x: 0, opacity: 1, visibility: "visible", inert: false });

    // The layout itself, from the menu the reader uses.
    for (const [label, layout] of [["Two columns", "two"], ["Workspace", "workspace"], ["One column", "one"]]) {
      if (layout === "one") await page.locator("#inbox-open").click();
      await page.locator("#inbox-rail [data-layout-menu]:visible").first().click();
      const choice = page.getByRole("menuitemradio", { name: new RegExp(`^${label}`) });
      await choice.waitFor({ state: "visible" });
      const changed = await choice.evaluate((item) => {
        const probe = window.__panelProbe;
        item.click();
        return { ...probe.read(), moving: probe.moving(), trailing: probe.trailing() };
      });
      expect([label, changed.layout, changed.moving, changed.trailing]).toEqual([label, layout, 0, 0]);
      await frames(page);
      const after = await page.evaluate(() => window.__panelProbe.read());
      expect([label, after.viewLeft]).toEqual([label, changed.viewLeft]);
    }
  }, WIDE);
}, 60000);

it("drops a slide in flight when reduced motion turns on", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "one" });
    await page.evaluate(installPanelProbe);
    await openChat(page);
    await settle(page);
    const held = await page.evaluate(() => {
      document.querySelector("#conversation-host [data-chat-back]").click();
      const count = window.__panelProbe.holdHalfway("detail");
      return { count, ...window.__panelProbe.read() };
    });
    expect(held.count).toBeGreaterThan(0);
    expect(held.detail.visibility).toBe("visible");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await frames(page, 2);
    const after = await page.evaluate(() => ({ ...window.__panelProbe.read(), moving: window.__panelProbe.moving() }));
    expect(after.moving).toBe(0);
    expect(after.detail).toMatchObject({ visibility: "hidden", inert: true });
    expect(after.list).toMatchObject({ x: 0, opacity: 1, visibility: "visible", inert: false });
  }, ONE_COLUMN);
}, 60000);
