import { expect, it } from "vitest";
import { groupInboxBy } from "./inboxGrouping.mjs";
import { groupedInboxModules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession([], [Object.values(groupedInboxModules)]);
const title = page => page.locator("#inbox-header .inbox-title");
const icons = page => page.locator("#inbox-header .inbox-view-toggle > svg");
const controls = page => page.locator("#inbox-header button:visible:not(.inbox-view-button)")
  .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
const count = page => title(page).evaluate(el => el.getAnimations({ subtree: true }).length);

async function expectIcon(page, name) {
  expect(await icons(page).count()).toBe(1);
  expect(await icons(page).getAttribute("class")).toContain(`lucide-${name}`);
}

it.each([320, 1280])("rolls one accessible title without moving its controls at %ipx", async width => {
  const mobile = width === 320;
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, mobile);
    if (!mobile) await page.evaluate(() => window.__layoutModules.layout.setLayoutPreference("two"));
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(async () => (await page.locator("#inbox-header").boundingBox()).width).toBe(mobile ? 320 : 272);
    expect(await count(page)).toBe(0);
    await expectIcon(page, "inbox");
    const before = await controls(page);
    await groupInboxBy(page, "projects");
    const roll = await title(page).evaluate(el => {
      const animations = el.getAnimations({ subtree: true });
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 140;
      }
      const frames = animations.flatMap(a => a.effect.getKeyframes());
      return {
        hidden: animations.filter(a => a.effect.target.closest('[aria-hidden="true"]')).length,
        duration: animations[0]?.effect.getTiming().duration,
        transforms: new Set(animations.map(a => getComputedStyle(a.effect.target).transform)).size,
        properties: [...new Set(frames.flatMap(frame => Object.keys(frame)))],
      };
    });
    expect(roll.hidden).toBe("InboxProjects".length);
    expect(roll.duration).toBeGreaterThanOrEqual(300);
    expect(roll.duration).toBeLessThanOrEqual(400);
    expect(roll.transforms).toBeGreaterThan(3);
    for (const prop of roll.properties) expect(["offset", "computedOffset", "easing", "composite", "transform", "filter", "opacity"]).toContain(prop);
    expect(await page.locator("#inbox-header").getByRole("heading", { name: "Projects", exact: true }).count()).toBe(1);
    expect(await controls(page)).toEqual(before);
    await title(page).evaluate(el => el.getAnimations({ subtree: true }).forEach(a => a.play()));
    await expect.poll(() => count(page)).toBe(0);
    expect(await title(page).innerText()).toBe("Projects");
    await expectIcon(page, "folders");
    expect(await title(page).locator("[aria-hidden]").count()).toBe(0);
    expect(await controls(page)).toEqual(before);
  }, { width, height: 800, hasTouch: mobile });
});

it("reverses the same roll through rapid switches and a mid-roll list repaint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    await groupInboxBy(page, "projects");
    const states = await title(page).evaluate(async el => {
      const toggle = document.querySelector(".inbox-view-toggle");
      const getRoll = () => [...el.getAnimations({ subtree: true }),
        ...toggle.getAnimations({ subtree: true }).filter(a => a.effect.target !== toggle)];
      const animations = getRoll();
      if (!animations.length) return [];
      const sample = () => animations.map(a => [a.currentTime, getComputedStyle(a.effect.target).transform]);
      const results = [];
      for (const face of ["inbox", "projects", "inbox"]) {
        for (const animation of animations) {
          animation.pause();
          animation.currentTime = 165;
        }
        await Promise.all(animations.map(a => a.ready));
        const before = sample();
        window.__layoutModules.rail.inboxRouteChanged();
        const changed = new Promise(resolve => {
          const observer = new MutationObserver(() => {
            if (document.querySelector("#inbox-list").dataset.view !== face) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(el, { childList: true, subtree: true, characterData: true });
        });
        toggle.click();
        await changed;
        const current = getRoll();
        results.push({ text: el.textContent, icons: current.filter(a => toggle.contains(a.effect.target)).length,
          same: current.length === animations.length && animations.every(a => current.includes(a)),
          continuous: JSON.stringify(sample()) === JSON.stringify(before) });
      }
      return results;
    });
    expect(states).toEqual(["Inbox", "Projects", "Inbox"].map(text => ({ text, icons: 2, same: true, continuous: true })));
    await expect.poll(() => count(page)).toBe(0);
    expect(await title(page).innerText()).toBe("Inbox");
    await expectIcon(page, "inbox");
    expect(await title(page).locator("[aria-hidden]").count()).toBe(0);
  }, { width: 1440, height: 820 });
});

it("skips both rolls for reduced motion and rolls only the icon when the overlay hides the title", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await groupInboxBy(page, "projects");
    expect(await count(page)).toBe(0);
    expect(await title(page).innerText()).toBe("Projects");
    await expectIcon(page, "folders");
    await page.evaluate(async () => {
      await window.__layoutModules.layout.setLayoutPreference("two");
      document.documentElement.dataset.windowControlsOverlay = "";
      document.documentElement.style.setProperty("--window-controls-x", "84px");
    });
    await title(page).waitFor({ state: "hidden" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await groupInboxBy(page, "inbox");
    expect(await count(page)).toBe(0);
    expect(await title(page).textContent()).toBe("Inbox");
    expect(await icons(page).evaluateAll(nodes => nodes.map(svg => svg.getAnimations().length))).toEqual([1, 1]);
    await expect.poll(() => icons(page).count()).toBe(1);
    await expectIcon(page, "inbox");
  }, { width: 1280, height: 820 });
});

it("plays the return trip backwards and settles if reduced motion changes mid-roll", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    await groupInboxBy(page, "projects");
    await expect.poll(() => count(page)).toBe(0);
    await groupInboxBy(page, "inbox");
    const directions = await title(page).evaluate(el => el.getAnimations({ subtree: true }).map(a => {
      a.pause();
      return a.effect.getTiming().direction;
    }));
    expect(new Set(directions)).toEqual(new Set(["reverse"]));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => count(page)).toBe(0);
    expect(await title(page).innerText()).toBe("Inbox");
    await expectIcon(page, "inbox");
    expect(await title(page).locator("[aria-hidden]").count()).toBe(0);
  }, { width: 1440, height: 820 });
});

it("does not rewind to the far end for a second press before the first frame", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    await groupInboxBy(page, "projects");
    await title(page).evaluate(el => {
      for (const animation of el.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = 0;
      }
    });
    await groupInboxBy(page, "inbox");
    expect(await count(page)).toBe(0);
    expect(await title(page).innerText()).toBe("Inbox");
    await expectIcon(page, "inbox");
  }, { width: 1440, height: 820 });
});
