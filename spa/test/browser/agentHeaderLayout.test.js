import { afterAll, beforeAll, expect, it } from "vitest";
import { expectHeadNames } from "./headNames.mjs";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { agentHeaderModuleGroups, mountAgentHeader, standHeaderChat } from "./agentHeaderSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

/** Give a page that already stands a left safe area. The override reaches the
 *  page some frames after the command answers, so wait for the page to see it.
 *  What already stands then moves in a transition: reduced motion shortens
 *  those to .01ms, and each still holds its old place until a later frame. The
 *  probe is new and has none, so it says nothing of the rest. */
async function setLeftInset(page, cdp, inset) {
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
  await page.waitForFunction((expected) => {
    const probe = document.createElement("div");
    probe.style.paddingLeft = "env(safe-area-inset-left, 0px)";
    document.body.append(probe);
    const seen = getComputedStyle(probe).paddingLeft;
    probe.remove();
    return seen === `${expected}px`;
  }, inset);
  await page.evaluate(async () => {
    const moving = () => document.getAnimations().filter((effect) => effect instanceof CSSTransition);
    for (let moves = moving(); moves.length; moves = moving()) {
      await Promise.allSettled(moves.map((move) => move.finished));
    }
  });
}

// The chat's head on a phone (#1661): the conversation is a face of the
// floating panel, so its head starts with Back. Since #1720 the chat takes the
// whole screen over the toolbar, and the head ends with an X that closes the
// panel in place of the layout menu. The right rail's pin, and the alignment
// of its harness glyph under the inbox button, went with the rail.
for (const kind of ["project", "workspace"]) for (const directory of [true, false]) for (const inset of [0, 20]) {
  it(`keeps the ${kind} chat's head in the floating panel on a phone, directory ${directory}, safe area ${inset}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath, { kind });
      expect(await page.locator(".rail-head .pinbtn").count()).toBe(0);
      if (!directory) await page.locator("#dir-rail").evaluate((rail) => rail.replaceChildren());
      const cdp = await page.context().newCDPSession(page);
      await setLeftInset(page, cdp, inset);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const facts = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const reachable = (selector) => {
          const element = document.querySelector(selector);
          const box = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        };
        const within = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right
          && inner.top >= outer.top && inner.bottom <= outer.bottom;
        const panel = rect("#side-panel");
        const host = rect("#conversation-host");
        const chat = rect("#agent-rail");
        const head = rect(".rail-head");
        const headerButtons = [".rail-head [data-chat-back]", ".rail-head [data-panel-close]"];
        return {
          layout: document.body.dataset.layout, face: document.body.dataset.panelFace,
          open: document.body.classList.contains("panel-open"),
          inbox: rect("#inbox-open svg").left, panelLeft: panel.left, panelRight: panel.right,
          toolbarBottom: rect("#toolbar").bottom, panelTop: panel.top,
          chatInset: chat.left - host.left, headingInset: head.left - host.left,
          hostInPanel: within(host, panel),
          chatInHost: within(chat, host),
          headInChat: within(head, chat),
          headerButtonsInHead: headerButtons.map((selector) => within(rect(selector), head)),
          harnessInHead: within(rect(".rail-head .rail-harness-icon svg"), head),
          reachable: ["#inbox-open", ...headerButtons, "#railinput"].map(reachable),
          layoutMenuShown: document.querySelector(".rail-head [data-layout-menu]").getBoundingClientRect().width > 0,
          order: [rect(headerButtons[0]).right <= rect(".rail-head .chat-head-crumbs").left,
            rect(".rail-head .chat-head-crumbs").right <= rect(headerButtons[1]).left,
            rect(".rail-head .chat-head-bar").bottom <= rect(".rail-head .rail-who").top],
          overflow: document.documentElement.scrollWidth > innerWidth,
          // Back joined a head that was already full: the name keeps room to
          // be read, and no control is pushed out past the head's end.
          name: rect(".rail-head .rail-who-name").width,
          controlsInHead: [...document.querySelectorAll(".rail-head > :not([hidden])")]
            .every((control) => within(control.getBoundingClientRect(), head)),
        };
      });
      expect(facts).toMatchObject({ layout: "workspace", face: "detail", open: true });
      expect(facts.name).toBeGreaterThanOrEqual(40);
      expect(facts.controlsInHead).toBe(true);
      expect(facts.inbox).toBe(21.5 + inset);
      expect(facts.panelLeft).toBe(0);
      expect(facts.panelRight).toBeLessThanOrEqual(390);
      expect(facts.panelTop).toBe(0);
      expect(facts.layoutMenuShown).toBe(false);
      expect(facts).toMatchObject({
        chatInset: inset, headingInset: inset, hostInPanel: true, chatInHost: true, headInChat: true,
        headerButtonsInHead: [true, true],
      });
      expect(facts.harnessInHead).toBe(true);
      // The opener is under the panel; the X is the way back to it.
      expect(facts.reachable).toEqual([false, true, true, true]);
      expect(facts.order).toEqual([true, true, true]);
      expect(facts.overflow).toBe(false);
      expect(await page.locator(".rail-head .agent-model-badge").count()).toBe(0);
    }, { width: 390, height: 844 });
  }, 30_000);
}

for (const width of [761, 1280]) {
  it(`gives the conversation's head the task head's 20px inset at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath);
      expect(await page.locator(".rail-head").evaluate((head) => parseFloat(getComputedStyle(head).paddingLeft))).toBe(20);
    }, { width, height: 844 });
  }, 30_000);
}

for (const width of [320, 390, 1280]) for (const directory of [true, false]) for (const inset of [0, 20]) {
  it(`keeps the Inbox opener and workspace switcher reachable at ${width}px, directory ${directory}, safe area ${inset}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath);
      if (!directory) await page.locator("#dir-rail").evaluate((rail) => rail.replaceChildren());
      const cdp = await page.context().newCDPSession(page);
      await setLeftInset(page, cdp, inset);
      // A phone's chat covers the page (#1720); its X gives the page back.
      if (width <= 520) await page.locator(".rail-head [data-panel-close]").click();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const controls = page.locator('#inbox-open, [data-select="agents"]');
      const hits = await controls.evaluateAll((nodes) => nodes.map((element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, hits: element.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) };
      }));
      expect(hits).toHaveLength(2);
      expect(hits.every((control) => control.hits)).toBe(true);
      expect(hits.slice(1).every((control) => control.width >= 44 && control.height === 44)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }, { width, height: 844 });
  }, 30_000);
}

for (const kind of ["project", "workspace"]) {
  it.each([
    { width: 320, theme: "light", longNames: true },
    { width: 390, theme: "dark", longNames: true },
    { width: 390, theme: "light", longNames: false },
    { width: 390, theme: "dark", longNames: false },
    { width: 1280, theme: "light", longNames: false },
  ])(`links the project once in a ${kind} chat at $width px, $theme, long names $longNames`, async ({ width, theme, longNames }) => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      page.setDefaultTimeout(5000);
      await mountNavigationBreadcrumbs(page, basePath, { kind, theme, longNames, duplicateNames: true, inboxHeader: true, layout: "one" });
      await standHeaderChat(page, basePath, kind);
      const head = page.locator("#conversation-host .rail-head");
      await head.locator(".chat-head-device").waitFor();
      await page.locator("#conversation-host #railinput").waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.__layoutModules.attention.publishUnreadConversations(2, { asks: 1 });
      });
      await head.locator('[data-chat-back] .back-badge[data-says="ask"]').waitFor();
      expect(await head.getByRole("link", { name: /^Go to project / }).count()).toBe(1);
      expect(await head.getByRole("link", { name: /^Go to workspace / }).count()).toBe(kind === "workspace" ? 1 : 0);
      const link = head.locator(".chat-head-project");
      const icon = link.locator("svg.lucide-folders");
      expect(await icon.isVisible()).toBe(true);
      const bounds = await icon.boundingBox();
      const label = link.locator("span:last-child");
      const text = await label.boundingBox();
      expect([bounds.width, bounds.height, text.x - bounds.x - bounds.width]).toEqual([13, 13, 5]);
      await expectHeadNames(head, longNames ? { cut: ["project"] } : { whole: ["project"] });
      expect(text.x + text.width).toBeLessThanOrEqual((await head.locator(".chat-head-device").boundingBox()).x);
      await captureLayout(page, `chat-${kind}-${width}-${theme}${longNames ? "-long" : ""}.png`);
    }, { width, height: 844, hasTouch: width < 400 });
  }, 30_000);
}
