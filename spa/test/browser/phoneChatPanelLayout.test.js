// #1720: on a phone an open chat sat under the toolbar, which repeated the
// project the chat's own head already names. Now the panel takes the whole
// screen, so its head is the only one in view. The layout button there
// becomes an X that puts the panel away and gives the page back, chat and
// all. Wider windows keep the floating card and the layout menu. The Inbox
// list fills the phone the same way (phoneInboxPanelLayout.test.js). Measured in
// Chromium on the production page and sheet (sidePanelSeed.mjs).

import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import {
  clickInboxChatTitle, mountSidePanel, sidePanelModuleGroups, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT,
} from "./sidePanelSeed.mjs";

const taskModules = { tracker: "src/core/trackerCache.js" };
const taskPanelGroup = sidePanelModuleGroups(taskModules).at(-1);

let session;
beforeAll(async () => {
  session = await openLayoutSession({ moduleGroups: [...sidePanelModuleGroups(), taskPanelGroup] });
});
afterAll(async () => { await session?.close(); });

const PHONE = { width: 440, height: 900 };
const SMALL_PHONE = { width: 320, height: 640 };
const FLOATING = { width: 760, height: 840 };
const DOCKED = { width: 1180, height: 840 };
const HEAD = '#conversation-host[data-conversation="agent"] #rail-panel .rail-head';

const settle = (page) => page.evaluate(() =>
  Promise.all(document.getAnimations().map((effect) => effect.finished.catch(() => {})))
    .then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))));

async function openChat(page) {
  await page.locator("#inbox-open").click();
  await clickInboxChatTitle(page);
  await page.locator(`${HEAD} [data-chat-back]`).waitFor({ state: "visible" });
  await settle(page);
}

/** Runs in the page: where the panel stands and what in its head can be reached. */
function readPanel() {
  const box = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const shown = rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === "visible";
    return { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height, shown };
  };
  const head = '#conversation-host[data-conversation="agent"] #rail-panel .rail-head';
  const actions = [...document.querySelectorAll(`${head} .chat-head-actions > *`)]
    .filter((node) => node.getBoundingClientRect().width > 0);
  const opener = document.querySelector("#inbox-open").getBoundingClientRect();
  const atOpener = document.elementFromPoint(opener.left + opener.width / 2, opener.top + opener.height / 2);
  const toolbar = document.querySelector("#toolbar").getBoundingClientRect();
  const atToolbar = document.elementFromPoint(toolbar.left + toolbar.width / 2, toolbar.top + toolbar.height / 2);
  return {
    viewport: { width: innerWidth, height: innerHeight },
    open: document.body.classList.contains("panel-open"),
    face: document.body.dataset.panelFace,
    panel: box("#side-panel"),
    back: box(`${head} [data-chat-back]`),
    layoutButton: box(`${head} [data-layout-menu]`),
    close: box(`${head} [data-panel-close]`),
    closeName: document.querySelector(`${head} [data-panel-close]`)?.getAttribute("aria-label") || null,
    lastAction: actions.at(-1)?.matches("[data-panel-close]") ? "close"
      : actions.at(-1)?.matches("[data-layout-menu]") ? "layout" : actions.at(-1)?.className || null,
    openerCovered: Boolean(atOpener?.closest("#side-panel")),
    toolbarCovered: Boolean(atToolbar?.closest("#side-panel")),
    viewInert: document.querySelector("#view").inert,
    controlsInert: document.querySelector("#global-controls").inert,
    composerBottom: document.querySelector(`#conversation-host #rail-panel textarea`)?.getBoundingClientRect().bottom ?? null,
  };
}

async function tabStops(page, count) {
  const stops = [];
  for (let step = 0; step < count; step += 1) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => {
      const active = document.activeElement;
      return active?.closest("#side-panel") ? "panel" : active === document.body ? "body" : (active?.id || active?.className || active?.tagName);
    }));
  }
  return stops;
}

for (const size of [PHONE, SMALL_PHONE]) {
  it(`fills a ${size.width}px phone with the open chat, its head alone in view, and an X in place of the layout button`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountSidePanel(page, basePath);
      await openChat(page);
      const panel = await page.evaluate(readPanel);

      expect(panel.open).toBe(true);
      expect(panel.panel).toMatchObject({ top: 0, left: 0, width: size.width, height: size.height - 45 });
      expect(panel.openerCovered).toBe(true);
      expect(panel.toolbarCovered).toBe(true);
      expect(panel.back.shown).toBe(true);
      expect(panel.back.top).toBeGreaterThanOrEqual(0);
      expect(panel.layoutButton?.shown ?? false).toBe(false);
      expect(panel.close.shown).toBe(true);
      expect(panel.closeName).toBe("Close chat");
      expect(panel.lastAction).toBe("close");
      expect(panel.close.right).toBeLessThanOrEqual(size.width);
      expect(panel.close.width).toBeGreaterThanOrEqual(28);
      expect(panel.composerBottom).toBeLessThanOrEqual(panel.panel.bottom);

      // What the panel covers takes no focus, from the keyboard or a script.
      expect(panel.viewInert).toBe(true);
      expect(panel.controlsInert).toBe(true);
      await page.locator(`${HEAD} [data-chat-back]`).focus();
      // Past the panel's last control Tab leaves the document, never for the page.
      const stops = await tabStops(page, 12);
      expect(stops).toContain("panel");
      expect(stops.filter((stop) => !["panel", "body"].includes(stop))).toEqual([]);
      await page.evaluate(() => document.querySelector("#inbox-open").focus());
      expect(await page.evaluate(() => document.activeElement?.id)).not.toBe("inbox-open");

      // No layout action in this head, from its context menu either.
      await page.locator(`${HEAD} .rail-who`).click({ button: "right" });
      expect(await page.locator(".layout-menu").count()).toBe(0);
    }, size);
  });
}

it("closes the phone panel with the X, gives the page and its controls back, and reopens on the same chat", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath);
    await openChat(page);
    const composer = page.locator("#conversation-host #rail-panel textarea");
    await composer.fill("a draft that outlives the X");

    await page.locator(`${HEAD} [data-panel-close]`).click();
    await settle(page);
    const closed = await page.evaluate(readPanel);
    expect(closed.open).toBe(false);
    expect(closed.panel.shown).toBe(false);
    expect(closed.viewInert).toBe(false);
    expect(closed.controlsInert).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("inbox-open");
    await expect.poll(() => page.evaluate(() => document.elementFromPoint(20, 30)?.closest("#side-panel") || null)).toBe(null);

    await page.locator("#inbox-open").click();
    await settle(page);
    const reopened = await page.evaluate(readPanel);
    expect(reopened.face).toBe("detail");
    expect(reopened.panel).toMatchObject({ top: 0, width: PHONE.width });
    // The opener it was pressed on is covered now: focus goes into the chat.
    await expect.poll(() => page.evaluate(() => document.querySelector("#side-panel").contains(document.activeElement))).toBe(true);
    expect(await composer.inputValue()).toBe("a draft that outlives the X");
  }, PHONE);
});

it("skips covered task layout and reveals the updated board at the same scroll position", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, {
      hash: `#/device/${SIDE_PANEL_DEVICE}/project/${SIDE_PANEL_PROJECT}`, modules: taskModules,
    });
    const pane = page.locator("#project-pane");
    const board = pane.locator(".task-body");
    const first = pane.locator('[data-task="task-0"]');
    const publish = (title) => page.evaluate(async ({ deviceId, projectId, title }) => {
      const { tracker } = window.__layoutModules;
      const tasks = Array.from({ length: 60 }, (_, index) => ({
        id: `task-${index}`, number: 60 - index, state: "open", status: "in_progress",
        title: index === 0 && title ? title : `Task ${index}`,
        assignee: { kind: "user" }, updated_at: "2026-12-31T00:00:00Z",
      }));
      await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(tasks, []));
    }, { deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT, title });
    await pane.locator("[data-dashboard-tab]").first().waitFor();
    await publish(null);
    await first.waitFor();
    await first.evaluate((row) => { window.__firstTaskRow = row; });
    const scrolled = await pane.evaluate((element) => { element.scrollTop = 600; return element.scrollTop; });
    expect(scrolled).toBeGreaterThan(0);

    await openChat(page);
    expect(await board.evaluate((element) => getComputedStyle(element).contentVisibility)).toBe("hidden");
    expect(await pane.evaluate((element) => element.scrollTop)).toBe(scrolled);

    await publish("Earlier task update");
    await expect.poll(() => first.textContent()).toContain("Earlier task update");
    await publish("Updated task");
    await expect.poll(() => first.textContent()).toContain("Updated task");
    await page.evaluate(() => {
      const view = document.getElementById("view");
      window.__revealedTask = new Promise((resolve) => {
        const reveal = new MutationObserver(() => {
          if (view.hasAttribute("inert")) return;
          reveal.disconnect();
          requestAnimationFrame(() => resolve(view.querySelector('[data-task="task-0"] .task-dashboard-title')?.textContent));
        });
        reveal.observe(view, { attributes: true, attributeFilter: ["inert"] });
      });
    });
    await page.locator(`${HEAD} [data-panel-close]`).click();
    expect(await page.evaluate(() => window.__revealedTask)).toBe("Updated task");
    expect(await board.evaluate((element) => getComputedStyle(element).contentVisibility)).toBe("visible");
    expect(await first.textContent()).toContain("Updated task");
    expect(await first.evaluate((row) => row === window.__firstTaskRow)).toBe(true);
    expect(await pane.evaluate((element) => element.scrollTop)).toBe(scrolled);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("inbox-open");
  }, PHONE);
});

// Only a conversation's head carries the X, so the empty face, with no
// conversation chosen, stays a card and leaves the page and its opener live.
it("keeps the card on a phone while no conversation is chosen", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath);
    await page.locator("#inbox-open").click();
    await page.evaluate(() => window.__layoutModules.layout.revealFace("detail"));
    await page.locator('body[data-panel-face="detail"] #conversation-host[data-conversation="none"]').waitFor({ state: "attached" });
    await settle(page);
    const empty = await page.evaluate(readPanel);
    expect(empty.open).toBe(true);
    expect(empty.panel.top).toBeGreaterThan(0);
    expect(empty.viewInert).toBe(false);
    expect(empty.controlsInert).toBe(false);
    await page.locator("#inbox-open").click();
    expect((await page.evaluate(readPanel)).open).toBe(false);
  }, PHONE);
});

it("keeps the phone chat head clear of the device's safe area", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34 } });
    await mountSidePanel(page, basePath);
    await openChat(page);
    const panel = await page.locator("#side-panel").boundingBox();
    const head = await page.locator(HEAD).boundingBox();
    const composer = await page.locator("#conversation-host #rail-panel textarea").boundingBox();
    expect(panel.y).toBe(0);
    expect(head.y).toBeGreaterThanOrEqual(47);
    expect(composer.y + composer.height).toBeLessThanOrEqual(PHONE.height - 34);
  }, PHONE);
});

it("keeps the floating card and the layout menu above the phone width, and the docked panel on a desktop", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath);
    await openChat(page);
    expect((await page.evaluate(readPanel)).panel.top).toBe(0);

    await page.setViewportSize(FLOATING);
    await settle(page);
    const floating = await page.evaluate(readPanel);
    expect(floating.open).toBe(true);
    expect(floating.panel.top).toBeGreaterThan(0);
    expect(floating.panel.width).toBeLessThan(FLOATING.width);
    expect(floating.openerCovered).toBe(false);
    expect(floating.layoutButton.shown).toBe(true);
    expect(floating.close?.shown ?? false).toBe(false);
    expect(floating.lastAction).toBe("layout");
    expect(floating.viewInert).toBe(false);
    expect(floating.controlsInert).toBe(false);

    await page.setViewportSize(DOCKED);
    await settle(page);
    const docked = await page.evaluate(readPanel);
    expect(docked.layoutButton.shown).toBe(true);
    expect(docked.close?.shown ?? false).toBe(false);
    expect(docked.viewInert).toBe(false);
    expect(docked.controlsInert).toBe(false);

    await page.setViewportSize(PHONE);
    await settle(page);
    const back = await page.evaluate(readPanel);
    // A press on the panel kept focus in it, so the phone gets the chat back whole.
    expect(back.open).toBe(back.viewInert);
    if (back.open) expect(back.panel).toMatchObject({ top: 0, width: PHONE.width });
  }, PHONE);
});
