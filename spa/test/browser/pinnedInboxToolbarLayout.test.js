import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [Object.values(navigationFixtureModules(true))],
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

// The pin this file was named for is gone. What it guarded is not: the
// toolbar gives the inbox opener its slot while the side panel floats
// (Workspace) and takes it back once the panel is docked (One column), with
// the same nodes, focus, scroll and console bounds on every frame between.
const settle = (page) => page.waitForTimeout(450);

/** Open the layout menu from the inbox head's own button, as a reader does:
 *  in Workspace the panel is opened from the toolbar first. */
async function openLayoutMenu(page) {
  if (await page.evaluate(() => document.body.dataset.layout === "workspace" && !document.body.classList.contains("panel-open"))) {
    await page.locator("#inbox-open").click();
  }
  await page.locator("#inbox-rail [data-layout-menu]:visible").first().click();
  await page.locator('[role="menuitemradio"][data-layout-choice]').first().waitFor();
}

const toolbarGeometry = (page) => page.evaluate(() => {
  const bar = document.querySelector("#toolbar").getBoundingClientRect();
  const inset = (selector) => document.querySelector(selector).getBoundingClientRect().left - bar.left;
  const inbox = document.querySelector("#inbox-open svg").getBoundingClientRect();
  return { inboxGlyph: inbox.width ? inbox.left - bar.left : null, project: inset(".tb-project"),
    workspaces: inset('[data-select="workspace"]'), height: bar.height };
});

// Observe the real CSS/grid animation, rather than comparing only the
// resulting markup. The toolbar must retain its nodes and focus on every frame.
// With the layout menu open the change is the press of its row; otherwise it
// is the controller's own, as a width fallback or a restored preference makes it.
async function sampleLayoutChange(page, mode, { reverseToward = null } = {}) {
  return page.evaluate(async ({ mode, reverseToward }) => {
    const choose = (wanted) => {
      const row = document.querySelector(`[role="menuitemradio"][data-layout-choice="${wanted}"]`);
      if (row) row.click();
      else window.__layoutModules.layout.setLayoutPreference(wanted);
    };
    const viaMenu = Boolean(document.querySelector('[role="menuitemradio"][data-layout-choice]'));
    const toolbar = document.querySelector(".toolbar");
    const nodes = [toolbar, ...toolbar.querySelectorAll("*")];
    const visibleNodes = nodes.filter((node) => getComputedStyle(node).display !== "none");
    for (let parent = toolbar.parentElement; parent; parent = parent.parentElement) visibleNodes.push(parent);
    const controls = [".tb-workspace", ".tb-project"].map((selector) => toolbar.querySelector(selector));
    const focused = document.activeElement;
    const scroll = document.querySelector("#console-scroll");
    const scrollTop = scroll?.scrollTop;
    let childChanges = 0;
    const observer = new MutationObserver((records) => { childChanges += records.length; });
    observer.observe(toolbar, { childList: true, subtree: true });
    const frames = [];
    const sample = () => {
      const bar = document.querySelector("#toolbar").getBoundingClientRect();
      const current = [document.querySelector(".toolbar"), ...document.querySelectorAll(".toolbar *")];
      const target = controls[0].getBoundingClientRect();
      const points = [0.5, target.width / 2, target.width - 0.5]
        .map((x) => ({ x: target.left + x, y: target.top + target.height / 2 }));
      const hitNodes = points.map(({ x, y }) => document.elementFromPoint(x, y));
      const pane = document.querySelector("#inbox-rail");
      const paneRect = pane.getBoundingClientRect();
      const paneStyle = getComputedStyle(pane);
      // A pane on its way out is inert at once, however much of it still shows.
      const paneVisible = paneStyle.visibility === "visible" && paneStyle.pointerEvents !== "none"
        && !pane.closest("[inert]") && paneRect.width >= 2;
      frames.push({
        retained: current.length === nodes.length && nodes.every((node, index) => node === current[index] && node.isConnected),
        visible: visibleNodes.every((node) => {
          const style = getComputedStyle(node);
          return !node.hidden && style.display !== "none" && style.visibility === "visible" && Number(style.opacity) > 0;
        }),
        // A choice in the menu hands focus on (to the menu's button, or to the
        // opener when the panel floats shut): it must land somewhere live.
        focus: viaMenu
          ? document.activeElement !== document.body && !document.activeElement.closest("[inert]")
          : document.activeElement === focused,
        // The panel may cover the bar while it moves. Covered points must
        // stay owned by the pane; uncovered target edges work.
        hit: hitNodes.every((node, index) => {
          const { x, y } = points[index];
          const covered = paneVisible && x > paneRect.left && x < paneRect.right && y > paneRect.top && y < paneRect.bottom;
          return covered ? pane.contains(node) : controls[0].contains(node);
        }),
        paneEdge: !paneVisible || pane.contains(document.elementFromPoint(paneRect.right - 1, paneRect.top + 22)),
        hitNodes: hitNodes.map((node) => node?.id || node?.getAttribute("class") || node?.tagName),
        separate: target.left >= controls[1].getBoundingClientRect().right,
        contained: target.left >= bar.left && target.right <= bar.right,
        content: document.querySelector("#dir-rail").getBoundingClientRect().left === bar.left,
        console: document.querySelector('#console-region[data-size="full"]')?.getBoundingClientRect().left ?? bar.left,
        barLeft: bar.left,
        scroll: !scroll || scroll.scrollTop === scrollTop,
        projectInset: controls[1].getBoundingClientRect().left - bar.left,
        sizes: controls.map((control) => {
          const rect = control.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        }),
      });
    };
    sample();
    choose(mode);
    let pending = reverseToward !== null;
    const reverse = () => {
      pending = false;
      choose(mode === "one" ? "workspace" : "one");
    };
    // Use the project breadcrumb's moving inset to wait for visible progress.
    // A timer can undo the change before Chromium delivers a single frame.
    // Reduced motion has no intermediate position, so keep its timed reversal.
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (pending && reduced) setTimeout(reverse, 80);
    const started = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        sample();
        const elapsed = performance.now() - started;
        if (pending && !reduced && elapsed < 450) {
          const start = frames[0].projectInset;
          const progress = (frames.at(-1).projectInset - start) / (reverseToward - start);
          if (progress >= 0.5 && progress < 1) reverse();
        }
        if (elapsed >= 450) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    observer.disconnect();
    return { frames, childChanges };
  }, { mode, reverseToward });
}

function expectStableTransition({ frames, childChanges }, { animated = true } = {}) {
  expect(childChanges).toBe(0);
  expect(frames.length).toBeGreaterThan(2);
  const positions = frames.map(({ projectInset }) => projectInset);
  if (animated) expect(positions.some((left) => left > Math.min(...positions) + 1
    && left < Math.max(...positions) - 1)).toBe(true);
  for (const frame of frames) {
    expect(frame.retained).toBe(true);
    expect(frame.visible).toBe(true);
    expect(frame.focus).toBe(true);
    expect(frame.hit, JSON.stringify(frame)).toBe(true);
    expect(frame.paneEdge).toBe(true);
    expect(frame.separate).toBe(true);
    expect(frame.contained).toBe(true);
    expect(frame.content).toBe(true);
    expect(frame.console).toBe(frame.barLeft);
    expect(frame.scroll).toBe(true);
    expect(frame.sizes[0].width).toBeGreaterThanOrEqual(44);
    for (const size of frame.sizes) {
      expect(size.width).toBeGreaterThan(0);
      expect(size.height).toBe(44);
    }

  }
}

for (const width of [901, 1280]) for (const theme of ["light", "dark"]) {
  it(`reclaims the docked inbox's slot with the same toolbar nodes throughout a layout change ${width}px ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationBreadcrumbs(page, basePath, { theme, kind: "project", inboxHeader: true, layout: "workspace" });
      await settle(page);
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe("workspace");
      const floating = await toolbarGeometry(page);
      await captureLayout(page, `docked-inbox-${width}-${theme}-floating.png`);
      expect(floating.inboxGlyph).not.toBeNull();
      expect(floating.project).toBeGreaterThan(floating.inboxGlyph);
      expect(floating.workspaces).toBeGreaterThan(floating.project);
      await openLayoutMenu(page);
      const dock = await sampleLayoutChange(page, "one");
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe("one");
      const docked = await toolbarGeometry(page);
      await captureLayout(page, `docked-inbox-${width}-${theme}-docked.png`);
      expect(await page.locator("#inbox-open").isVisible()).toBe(false);
      const target = await page.locator(".tb-workspace").boundingBox();
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBe(44);
      expect(target.x).toBeGreaterThanOrEqual((await page.locator("#toolbar").boundingBox()).x);
      for (const x of [target.x + 0.5, target.x + target.width / 2, target.x + target.width - 0.5]) {
        const hit = await page.evaluate(({ x, y }) => {
          const target = document.elementFromPoint(x, y);
          return { switcher: !!target?.closest(".tb-workspace"), node: target?.outerHTML?.slice(0, 140) };
        }, { x, y: target.y + target.height / 2 });
        expect(hit.switcher, JSON.stringify({ target, x, hit })).toBe(true);
      }
      const paneEdge = await page.evaluate(() => {
        const pane = document.querySelector("#inbox-rail");
        const rect = pane.getBoundingClientRect();
        window.__paneEdgeHit = false;
        pane.addEventListener("pointerdown", () => { window.__paneEdgeHit = true; }, { once: true });
        return { x: rect.right - 1, y: document.querySelector(".tb-workspace").getBoundingClientRect().top + 22 };
      });
      await page.mouse.click(paneEdge.x, paneEdge.y);
      expect(await page.evaluate(() => window.__paneEdgeHit)).toBe(true);
      await openLayoutMenu(page);
      const float = await sampleLayoutChange(page, "workspace");
      expectStableTransition(dock);
      expectStableTransition(float);
      expect(docked.workspaces).toBeGreaterThan(docked.project);
      expect(floating.project).toBeGreaterThan(docked.project);
      expect(docked.height).toBe(44);
      // Back in Workspace the panel floats shut and the opener has the focus
      // the menu gave up.
      expect(await page.evaluate(() => ({ layout: document.body.dataset.layout,
        open: document.body.classList.contains("panel-open"), focus: document.activeElement?.id })))
        .toEqual({ layout: "workspace", open: false, focus: "inbox-open" });
      expect(await toolbarGeometry(page)).toEqual(floating);
      expect(await page.locator("#inbox-open").isVisible()).toBe(true);
      // Toolbar spacing must not move a full console.
      await page.evaluate(() => {
        const console = document.querySelector("#console-region");
        console.innerHTML = '<div class="console">Console</div>';
        console.dataset.size = "full";
      });
      expect(await page.evaluate(() => document.querySelector("#console-region").getBoundingClientRect().left))
        .toBe(await page.evaluate(() => document.querySelector("#toolbar").getBoundingClientRect().left));
    }, { width, height: 800 });
  }, 30_000);
}

for (const motion of ["no-preference", "reduce"]) {
  it(`retains nodes, console bounds, scroll and focus across reversal and resizing with ${motion} motion`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: motion });
      await mountNavigationBreadcrumbs(page, basePath, { kind: "project", inboxHeader: true, layout: "workspace" });
      await page.evaluate(async () => {
        const console = document.querySelector("#console-region");
        console.innerHTML = '<div class="console"><div class="console-head">Console</div><div id="console-scroll" style="overflow:auto"><button class="btn" id="console-focus" style="position:sticky;top:12px;margin:12px">Console focus</button><div style="height:2000px">Console content</div></div></div>';
        console.dataset.size = "full";
        document.querySelector("#console-scroll").scrollTop = 180;
        document.querySelector("#console-focus").focus({ preventScroll: true });
        window.__keptSwitcher = document.querySelector(".tb-workspace");
      });
      await settle(page);
      const dock = await sampleLayoutChange(page, "one");
      expectStableTransition(dock, { animated: motion !== "reduce" });
      expectStableTransition(await sampleLayoutChange(page, "workspace"), { animated: motion !== "reduce" });
      const reverseToward = dock.frames.at(-1).projectInset;
      expectStableTransition(await sampleLayoutChange(page, "one", { reverseToward }), { animated: motion !== "reduce" });
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe("workspace");
      // A narrower window while the dock is still moving falls back to
      // Workspace, and the wider one restores the choice.
      await page.evaluate(() => window.__layoutModules.layout.setLayoutPreference("one"));
      await page.waitForTimeout(60);
      await page.setViewportSize({ width: 900, height: 800 });
      await settle(page);
      expect(await page.evaluate(() => [document.body.dataset.layout, document.body.dataset.layoutPref])).toEqual(["workspace", "one"]);
      expect(await page.locator("#view").evaluate((view) => {
        const style = getComputedStyle(view);
        return [style.marginLeft, style.paddingLeft];
      })).toEqual(["0px", "0px"]);
      await page.setViewportSize({ width: 1280, height: 800 });
      await settle(page);
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe("one");
      expect(await page.evaluate(() => document.querySelector(".tb-workspace") === window.__keptSwitcher)).toBe(true);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("console-focus");
      expect(await page.locator("#console-scroll").evaluate((scroll) => scroll.scrollTop)).toBe(180);
      expect(await page.evaluate(() => document.querySelector("#console-region").getBoundingClientRect().left))
        .toBe(await page.evaluate(() => document.querySelector("#toolbar").getBoundingClientRect().left));
    }, { width: 1280, height: 800 });
  }, 30_000);
}

// Below this a phone's open Inbox covers the toolbar and its opener (#236).
for (const width of [560, 900]) {
  it(`keeps the narrow floating inbox's opener and its toolbar spacing ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      // One column is the saved choice; this width has no room to dock it.
      await mountNavigationBreadcrumbs(page, basePath, { kind: "project", inboxHeader: true, layout: "one" });
      await settle(page);
      const before = await toolbarGeometry(page);
      expect(before.workspaces).toBeGreaterThan(before.project);
      expect(await page.evaluate(() => [document.body.dataset.layout, document.body.dataset.layoutPref])).toEqual(["workspace", "one"]);
      expect(await page.locator("#inbox-open").isVisible()).toBe(true);
      await page.locator("#inbox-open").tap();
      await page.locator("body.panel-open").waitFor({ state: "attached" });
      expect(await page.locator("#inbox-rail").isVisible()).toBe(true);
      expect(await page.locator("#inbox-open").isVisible()).toBe(true);
      await page.locator("#inbox-open").tap();
      await page.locator("body:not(.panel-open)").waitFor({ state: "attached" });
      await settle(page);
      expect(await page.locator("#inbox-rail").isVisible()).toBe(false);
      expect(await toolbarGeometry(page)).toEqual(before);
      await captureLayout(page, `docked-inbox-${width}-narrow.png`);
    }, { width, height: 844, hasTouch: true });
  }, 30_000);
}
