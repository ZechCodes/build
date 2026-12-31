import { groupInboxBy } from "./inboxGrouping.mjs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCenteredSearch, searchInput, searchRowSelector } from "./globalSearchPage.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModuleGroups } from "./agentHeaderSeed.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { changeWindowControls, chooseLayout, installWindowControls, mountWindowControls, windowControlsGeometry, windowControlsModules } from "./windowControlsSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim], moduleGroups: [...agentHeaderModuleGroups, Object.values(windowControlsModules)],
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

// One column docks the side panel from 901px up; below that, and in Workspace
// at every width, it floats under the toolbar's opener.
const docks = (layout, width) => layout === "one" && width > 900;
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function showProjects(page) {
  await groupInboxBy(page, "projects");
  await page.locator('#inbox-list[data-view="projects"]').waitFor({ state: "attached" });
}

it.each([
  [900, "one", false], [900, "workspace", false], [760, "one", false], [760, "workspace", false],
  [600, "one", false], [600, "workspace", false], [1280, "workspace", false], [1280, "one", true],
])("preserves ordinary inbox card styling under the overlay (%spx, %s, banner=%s)", async (width, layout, banner) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { install: false, layout });
    if (!docks(layout, width)) await page.locator("#inbox-open").click();
    if (banner) await page.locator("#verbar").evaluate((element) => { element.hidden = false; });
    await showProjects(page);
    const presentation = () => page.evaluate(() => {
      const styles = (selector, properties) => {
        const style = getComputedStyle(document.querySelector(selector));
        return Object.fromEntries(properties.map((property) => [property, style.getPropertyValue(property)]));
      };
      return {
        head: styles("#inbox-header", ["height", "min-height", "padding-top", "padding-bottom", "padding-left"]),
        button: styles("#inbox-add button", ["height", "width", "padding-left", "padding-right"]),
      };
    });
    const ordinary = await presentation();
    await installWindowControls(page, basePath);
    expect(await presentation()).toEqual(ordinary);
  }, { width, height: 800 });
}, 30_000);

for (const width of [1280, 901, 900, 600]) for (const layout of ["one", "workspace"]) {
  it(`reserves native controls in the top-left header (${width}px, ${layout})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountWindowControls(page, basePath, { layout });
      const geometry = await windowControlsGeometry(page);
      const docked = docks(layout, width);
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe(docked ? "one" : "workspace");
      expect(geometry.toolbar.y).toBe(0);
      expect(geometry.toolbar.height).toBeGreaterThanOrEqual(44);
      expect(geometry.firstToolbar.height).toBe(44);
      if (docked) {
        expect(geometry.head.y).toBe(0);
        expect(geometry.head.height).toBe(44);
        expect(geometry.firstInbox.x).toBe(84);
        expect(geometry.firstToolbar.x).toBeGreaterThanOrEqual(geometry.toolbar.x);
        expect(geometry.firstToolbar.x).toBeLessThan(geometry.toolbar.x + 84);
        expect(await page.locator("#inbox-rail .inbox-head:not([hidden]) [data-layout-menu]").isVisible()).toBe(true);
        await showProjects(page);
        const bounds = await page.locator("#inbox-header").evaluate(head => ({
          right: head.getBoundingClientRect().right,
          lastButton: head.querySelector("[data-layout-menu]").getBoundingClientRect().right,
        }));
        expect(bounds.lastButton).toBeLessThanOrEqual(bounds.right);
      } else {
        expect(geometry.toggle.x).toBeGreaterThanOrEqual(84);
        expect(geometry.firstToolbar.x).toBeGreaterThanOrEqual(geometry.toggle.right);
        // The card hangs under the toolbar and pays no clearance of its own.
        await page.locator("#inbox-open").click();
        const card = await windowControlsGeometry(page);
        expect(card.head.y).toBeGreaterThanOrEqual(geometry.toolbar.bottom);
        expect(card.firstInbox.x).toBeLessThan(84);
      }
      expect(geometry.scrollWidth).toBeLessThanOrEqual(width);
      // The other layout, chosen from the inbox head's menu.
      await chooseLayout(page, layout === "one" ? "Workspace" : "One column");
      const changed = await windowControlsGeometry(page);
      if (docks(layout === "one" ? "workspace" : "one", width)) expect(changed.firstInbox.x).toBe(84);
      else expect(changed.toggle.x).toBeGreaterThanOrEqual(84);
      expect(changed.scrollWidth).toBeLessThanOrEqual(width);
    }, { width, height: 800 });
  }, 30_000);
}

it("fits the grouping toggle and Layout beside native controls in the narrowest dock", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { layout: "two" });
    await showProjects(page);
    const header = page.locator("#inbox-header");
    const bounds = await header.boundingBox();
    expect(bounds.width).toBe(272);
    expect((await header.locator(".inbox-view-toggle").boundingBox()).x).toBe(84);
    const menuButton = header.getByRole("button", { name: "Projects", exact: true });
    expect(await menuButton.isVisible()).toBe(true);
    await menuButton.click();
    expect(await menuButton.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");
    expect(await menuButton.getAttribute("aria-expanded")).toBe("false");
    expect(await header.locator(".inbox-title").isVisible()).toBe(false);
    for (const x of [104, 84]) {
      await changeWindowControls(page, { x });
      const layout = await header.locator("[data-layout-menu]").boundingBox();
      expect(layout.x + layout.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }

    // A dock with 226px free after the native controls and padding would
    // fit Inbox alone. Wait until either title fits before showing it.
    await page.setViewportSize({ width: 1524, height: 800 });
    await frames(page);
    expect(await header.locator(".inbox-title").isVisible()).toBe(false);
    await page.setViewportSize({ width: 1572, height: 800 });
    await frames(page);
    const title = header.getByRole("heading", { name: "Projects" });
    expect(await title.isVisible()).toBe(true);
    expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    // Without the overlay, the narrowest dock fits the full heading.
    await page.setViewportSize({ width: 1280, height: 800 });
    await changeWindowControls(page, { visible: false });
    expect(await title.isVisible()).toBe(true);
    expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }, { width: 1280, height: 800 });
}, 30_000);

it("follows geometry changes, fullscreen restore and a docked inbox crossing the overlay breakpoint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath);
    await changeWindowControls(page, { x: 104 });
    expect((await windowControlsGeometry(page)).firstInbox.x).toBe(104);
    await page.setViewportSize({ width: 600, height: 800 });
    await frames(page);
    expect(await page.evaluate(() => document.body.dataset.layout)).toBe("workspace");
    expect((await windowControlsGeometry(page)).toggle.x).toBeGreaterThanOrEqual(104);
    await changeWindowControls(page, { visible: false, x: 0, height: 0 });
    const fullscreen = await windowControlsGeometry(page);
    expect(fullscreen.toolbar.y).toBe(10);
    expect(fullscreen.toolbar.drag).toBe("none");
    await changeWindowControls(page);
    expect((await windowControlsGeometry(page)).toolbar.y).toBe(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await frames(page);
    expect((await windowControlsGeometry(page)).firstInbox.x).toBe(84);
  }, { width: 1280, height: 800 });
}, 30_000);

it("drags empty bars and keeps all controls, their children and portalled menus out of drag regions", async () => {
  await session.withPage(async ({ page, basePath }) => {
    // The page's own chat stands in the floating panel, so all three heads are mounted.
    await mountWindowControls(page, basePath, { layout: "workspace", chat: true });
    const geometry = await windowControlsGeometry(page);
    expect(geometry.toolbar.drag).toBe("drag");
    expect(geometry.head.drag).toBe("drag");
    expect(geometry.toggle.drag).toBe("no-drag");
    expect(await page.locator("#conversation-host .rail-head").evaluate((element) => getComputedStyle(element).webkitAppRegion)).toBe("drag");
    await (await openCenteredSearch(page)).fill("Docs");
    expect(await searchInput(page).inputValue()).toBe("Docs");
    const drags = await page.evaluate(() => [...document.querySelectorAll(
      '.toolbar :is(button, a, input, select, textarea), .toolbar :is(button, a) *, .inbox-views, .inbox-views *, .inbox-head button, .inbox-head button *, .rail-head button, .rail-head button *, #inbox-open *, .global-search-dialog, .global-search-dialog *',
    )].map((element) => ({ tag: element.tagName, drag: getComputedStyle(element).webkitAppRegion })));
    expect(drags.length).toBeGreaterThan(12);
    expect(await page.locator("#conversation-host .rail-head button").count()).toBeGreaterThan(1);
    expect(drags.filter(({ drag }) => drag !== "no-drag")).toEqual([]);
    await page.locator(searchRowSelector("project", "nav-device/docs")).click();
    expect(await page.evaluate(() => window.__navigationHarness.navigations.at(-1).projectId)).toBe("docs");
  }, { width: 1280, height: 800 });
}, 30_000);

it("leaves browser and standalone PWA geometry and drag behavior unchanged with an inactive overlay", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { install: false, layout: "workspace" });
    const before = await windowControlsGeometry(page);
    await changeWindowControls(page, { visible: false });
    await installWindowControls(page, basePath);
    expect(await windowControlsGeometry(page)).toEqual(before);
    expect(before.toolbar.drag).toBe("none");
    expect(before.toolbar.y).toBe(10);
  }, { width: 1280, height: 800 });
}, 30_000);

it.each(["one", "workspace"])("clears the version banner when it owns the top-left (%s)", async (layout) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { layout });
    await page.locator("#verbar").evaluate((element) => { element.hidden = false; });
    await frames(page);
    const banner = await page.evaluate(() => {
      const element = document.querySelector("#verbar");
      return { height: element.getBoundingClientRect().height,
        textLeft: element.querySelector("span").getBoundingClientRect().left,
        drag: getComputedStyle(element).webkitAppRegion,
        buttonDrag: getComputedStyle(element.querySelector("button")).webkitAppRegion };
    });
    expect(banner.height).toBeGreaterThanOrEqual(44);
    expect(banner.textLeft).toBeGreaterThanOrEqual(84);
    expect(banner.drag).toBe("drag");
    expect(banner.buttonDrag).toBe("no-drag");
    const geometry = await windowControlsGeometry(page);
    expect(geometry.firstInbox.x).toBeLessThan(84);
    if (layout === "workspace") expect(geometry.toggle.x).toBeLessThan(84);
  }, { width: 1280, height: 800 });
}, 30_000);

it("hangs the floating panel under the toolbar, clear of the native controls its opener stepped around", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { layout: "workspace", chat: true });
    const places = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
      const head = document.querySelector("#conversation-host .rail-head");
      return { open: document.body.classList.contains("panel-open"), face: document.body.dataset.panelFace,
        panel: box("#side-panel"), toolbar: box(".toolbar"), toggle: box("#inbox-open"),
        headPadding: getComputedStyle(head).paddingLeft, head: head.getBoundingClientRect().toJSON() };
    });
    expect(places).toMatchObject({ open: true, face: "detail", headPadding: "20px" });
    expect(places.toggle.x).toBeGreaterThanOrEqual(84);
    expect(places.panel.top).toBeGreaterThanOrEqual(places.toolbar.bottom);
    expect(places.panel.left).toBeGreaterThanOrEqual(0);
    expect(places.head.top).toBeGreaterThanOrEqual(places.panel.top);
  }, { width: 1280, height: 800 });
}, 30_000);

it("gives the conversation's head the clearance when it is the docked panel's face", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { layout: "one", chat: true });
    const head = () => page.evaluate(() => {
      const head = document.querySelector("#conversation-host .rail-head");
      const first = [...(head.querySelector(".chat-head-bar") || head).children].find((child) => child.getBoundingClientRect().width > 0);
      return { face: document.body.dataset.panelFace, y: head.getBoundingClientRect().y,
        firstLeft: first.getBoundingClientRect().left, padding: getComputedStyle(head).paddingLeft };
    });
    const top = await head();
    expect(top).toMatchObject({ face: "detail", y: 0, padding: "20px" });
    expect(top.firstLeft).toBeGreaterThanOrEqual(84);
    await page.locator("#verbar").evaluate((element) => { element.hidden = false; });
    await frames(page);
    const below = await head();
    expect(below.padding).toBe("20px");
    expect(below.firstLeft).toBeLessThan(84);
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps a drag surface on gated screens without overlapping their content", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWindowControls(page, basePath);
    await page.locator("body").evaluate((element) => { element.classList.add("gated"); });
    const strip = await page.locator("#shell").evaluate((element) => {
      const style = getComputedStyle(element, "::before");
      return { drag: style.webkitAppRegion, height: style.height, top: style.top };
    });
    expect(strip).toEqual({ drag: "drag", height: "44px", top: "0px" });
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps header controls clear of native buttons while the layout changes, and through a reversal", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWindowControls(page, basePath);
    const animation = await page.evaluate(async () => {
      const hits = [];
      const paddingValues = [];
      const layouts = [];
      // The inbox head's own menu, pressed as a reader presses it; Workspace
      // puts the panel away, so it is opened again to reach the menu.
      const choose = (mode) => {
        if (document.body.dataset.layout === "workspace" && !document.body.classList.contains("panel-open")) {
          document.querySelector("#inbox-open").click();
        }
        document.querySelector("#inbox-rail .inbox-head:not([hidden]) [data-layout-menu]").click();
        document.querySelector(`.layout-menu [data-layout-choice="${mode}"]`).click();
        layouts.push(document.body.dataset.layout);
      };
      for (const { mode, reverseAfter } of [{ mode: "workspace" }, { mode: "one" }, { mode: "workspace", reverseAfter: 60 }]) {
        choose(mode);
        if (reverseAfter) setTimeout(() => choose(mode === "one" ? "workspace" : "one"), reverseAfter);
        const until = performance.now() + 500;
        do {
          await new Promise(requestAnimationFrame);
          paddingValues.push(parseFloat(getComputedStyle(document.querySelector(".toolbar")).paddingLeft));
          for (const element of document.querySelectorAll('.inbox-head button, .toolbar button, .toolbar a, #inbox-open, #conversation-host button')) {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            // Compare the icon's nearest pixel while the card scales back
            // to its dock. Allow one pixel in motion and none at rest.
            const overlaps = element.matches(".inbox-view-toggle") ? Math.round(rect.left) < 83 : rect.left < 84;
            if (rect.width && rect.height && style.visibility === "visible" && overlaps && rect.right > 12 && rect.top < 28 && rect.bottom > 16) {
              hits.push(element.id || element.className || element.name);
            }
          }
        } while (performance.now() < until);
      }
      return { overlaps: [...new Set(hits)], paddingValues, layouts };
    });
    expect(animation.layouts).toEqual(["workspace", "one", "workspace", "one"]);
    expect(animation.overlaps).toEqual([]);
    expect((await windowControlsGeometry(page)).firstInbox.x).toBe(84);
    expect(animation.paddingValues.some((padding) => padding > 1 && padding < 121)).toBe(true);
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps grouping clear of native controls while entering and leaving a conversation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWindowControls(page, basePath, { layout: "one" });
    const left = await page.evaluate(async () => {
      const toggle = document.querySelector(".inbox-view-toggle");
      let min = toggle.getBoundingClientRect().left;
      for (const face of ["detail", "list"]) {
        window.__layoutModules.layout.revealFace(face);
        const end = performance.now() + 300;
        do {
          await new Promise(requestAnimationFrame);
          if (getComputedStyle(toggle).visibility === "visible") min = Math.min(min, toggle.getBoundingClientRect().left);
        } while (performance.now() < end);
      }
      return min;
    });
    expect(left).toBeGreaterThanOrEqual(83);
    expect((await windowControlsGeometry(page)).firstInbox.x).toBe(84);
  }, { width: 1280, height: 800 });
});

// The pin's own slide kept the outgoing docked header dressed until it had
// left. A layout change has no such stage: the panel is the floating card from
// the frame the layout changes, so each frame wears one presentation or the
// other, whole, and a reversal ends on the one the body names.
it.each([
  ["leaving the dock", ["workspace"]], ["a rapid reversal", ["workspace", "one", "workspace", "one"]],
])("wears one whole header presentation in every frame of %s", async (_name, choices) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mountWindowControls(page, basePath);
    await showProjects(page);
    const result = await page.evaluate(async (choices) => {
      const samples = [];
      const head = document.querySelector("#inbox-header");
      const rowHeight = Math.max(...Array.from(head.children, child => child.offsetHeight));
      const choose = (mode) => {
        if (document.body.dataset.layout === "workspace" && !document.body.classList.contains("panel-open")) {
          document.querySelector("#inbox-open").click();
        }
        head.querySelector("[data-layout-menu]").click();
        document.querySelector(`.layout-menu [data-layout-choice="${mode}"]`).click();
      };
      // The laid-out height: a card on its way in or out is scaled a touch.
      const read = () => ({ layout: document.body.dataset.layout, height: head.offsetHeight,
        paddingTop: getComputedStyle(head).paddingTop });
      const started = performance.now();
      let chosen = 0;
      do {
        samples.push(read());
        if (chosen < choices.length && performance.now() - started >= chosen * 80) {
          choose(choices[chosen]);
          chosen += 1;
          samples.push(read());
        }
        await new Promise(requestAnimationFrame);
      } while (performance.now() - started < 900);
      const moving = ["#shell", "#side-panel", ".toolbar", "#inbox-header"]
        .flatMap((selector) => document.querySelector(selector).getAnimations())
        .filter((animation) => animation.playState === "running").length;
      return { samples, moving, rowHeight, last: read() };
    }, choices);
    const docked = { height: 44, paddingTop: "0px" };
    const floating = { height: result.rowHeight + 10, paddingTop: "9px" };
    expect(result.samples.length).toBeGreaterThan(6);
    expect(result.samples.filter(({ layout, ...worn }) =>
      JSON.stringify(worn) !== JSON.stringify(layout === "one" ? docked : floating))).toEqual([]);
    expect(new Set(result.samples.map(({ layout }) => layout))).toEqual(new Set(["one", "workspace"]));
    expect(result.moving).toBe(0);
    expect(result.last).toEqual({ layout: choices.at(-1), ...(choices.at(-1) === "one" ? docked : floating) });
  }, { width: 1280, height: 800 });
}, 30_000);

it("switches directly to ordinary card styling with reduced motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath);
    await showProjects(page);
    await page.locator("#inbox-header [data-layout-menu]").click();
    const choice = page.getByRole("menuitemradio", { name: /^Workspace/ });
    await choice.waitFor({ state: "visible" });
    const firstFrame = await choice.evaluate(async (item) => {
      const head = document.querySelector("#inbox-header");
      const button = document.querySelector("#inbox-add button");
      const rowHeight = Math.max(...Array.from(head.children, child => child.offsetHeight));
      const changed = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (document.body.dataset.layout !== "workspace") return;
          observer.disconnect();
          // Flush the new styles before a frame can finish even a .01ms transition.
          const transitions = ["#shell", "#side-panel", "#inbox-rail", ".toolbar"]
            .map((selector) => document.querySelector(selector)).concat(head, button)
            .flatMap((element) => element.getAnimations())
            .filter((animation) => animation instanceof CSSTransition);
          for (const transition of transitions) {
            transition.pause();
            transition.currentTime = 0;
          }
          resolve({ height: head.offsetHeight - rowHeight,
            paddingTop: getComputedStyle(head).paddingTop,
            panel: getComputedStyle(document.querySelector("#side-panel")).visibility,
            toolbarPadding: getComputedStyle(document.querySelector(".toolbar")).paddingLeft,
            transitions: transitions.map((transition) => transition.transitionProperty) });
        });
        observer.observe(document.body, { attributes: true, attributeFilter: ["data-layout"] });
      });
      item.click();
      return changed;
    });
    expect(firstFrame).toEqual({ height: 10, paddingTop: "9px", panel: "hidden", toolbarPadding: "122px", transitions: [] });
  }, { width: 1280, height: 800 });
}, 30_000);

it("clears native controls at fractional desktop widths", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    // iframe zoom exposes a fractional layout viewport to media queries even
    // though innerWidth rounds it to 901. Both old integer queries miss it.
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.id = "fractional-overlay-frame";
      frame.style.cssText = "width:900.5px;height:800px;border:0;display:block;zoom:1.1";
      frame.src = location.href;
      document.body.append(frame);
    });
    const element = await page.locator("#fractional-overlay-frame").elementHandle();
    const frame = await element.contentFrame();
    await frame.waitForURL(page.url());
    await frame.waitForLoadState("domcontentloaded");
    await mountWindowControls(frame, basePath, { layout: "one" });
    const viewport = await frame.evaluate(() => ({
      width: document.documentElement.getBoundingClientRect().width,
      innerWidth,
      oldDesktop: matchMedia("(min-width:901px)").matches,
      narrow: matchMedia("(max-width:900px)").matches,
      desktop: matchMedia("(width > 900px)").matches,
    }));
    expect(viewport.width).toBeCloseTo(900.909, 3);
    expect(viewport.innerWidth).toBe(901);
    expect(viewport.oldDesktop).toBe(false);
    expect(viewport.narrow).toBe(false);
    expect(viewport.desktop).toBe(true);
    const geometry = await windowControlsGeometry(frame);
    expect(geometry.head.y).toBe(0);
    expect(geometry.firstInbox.x).toBeCloseTo(84, 1);
  }, { width: 1280, height: 850 });
}, 30_000);

it("applies host geometry changes atomically while the inbox floats", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mountWindowControls(page, basePath, { layout: "workspace", visible: false });
    await page.waitForTimeout(300);
    const failures = await page.evaluate(async () => {
      const failures = [];
      const project = document.querySelector("[data-project-return]");
      for (const x of [84, 104]) {
        const started = performance.now();
        const sample = () => {
          const target = project.getBoundingClientRect();
          const toggle = document.querySelector("#inbox-open").getBoundingClientRect();
          const y = target.top + target.height / 2;
          const points = [target.left + 1, target.left + target.width / 2, target.right - 1];
          const hit = points.every((left) => project.contains(document.elementFromPoint(left, y)));
          if (target.left < x || target.left < toggle.right || !hit) {
            failures.push({ x, elapsed: performance.now() - started,
              targetLeft: target.left, toggleRight: toggle.right, hit });
          }
        };
        const overlay = navigator.windowControlsOverlay;
        overlay.visible = true;
        overlay.getTitlebarAreaRect = () => new DOMRect(x, 0, innerWidth - x, 44);
        overlay.dispatchEvent(new Event("geometrychange"));
        sample();
        do {
          await new Promise(requestAnimationFrame);
          sample();
        } while (performance.now() - started < 300);
      }
      return failures;
    });
    expect(failures).toEqual([]);
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps the docked agent's Back button clear of the native controls", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountWindowControls(page, basePath, { layout: "one", chat: true });
    const back = page.locator(".rail-head [data-chat-back]");
    expect((await back.boundingBox()).x).toBeGreaterThanOrEqual(84);
  }, { width: 1280, height: 800 });
});
