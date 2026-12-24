import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

// The checkout's list column (the file tree, the commit rail) folds away from
// the toggle at the end of the navigation, in a real browser against the
// production sheets: the detail takes the whole width, nothing else moves, and
// where the list column is a drawer the toggle is gone and the drawer works
// whatever the stored choice says.

const rows = Array.from({ length: 14 }, (_, index) => `<div class="pick">file-${index}.md</div>`).join("");
// The product's own skeleton: the one conversation stands in the side panel,
// docked beside the page from 901px and floating shut below it.
const markup = `<div id="shell"><div id="side-panel"><aside id="inbox-rail"></aside>
  <section id="conversation-host" data-conversation="agent"><aside id="agent-rail" aria-label="Agents"><div style="width:280px">Conversation</div></aside></section>
</div><div id="view">
  <div id="view-head"><header id="toolbar">Build / Workspace</header><nav id="dir-rail" aria-label="Directory views"></nav></div>
  <div id="view-body">
    <main id="root" class="surface"><div id="tabbody" class="flush">
      <div class="files pane-split"><div class="ftree pane-list" id="ftree"><div class="ftree-list">${rows}</div></div>
      <div class="fpreview" id="fpreview"><h1 style="padding:0 16px">AGENTS.md</h1></div></div>
    </div></main>
  </div><div id="console-region"></div>
</div></div>`;

const STYLES = "#view{height:calc(100vh - 20px)}";

async function mountCheckout(page, basePath, { collapsed = false } = {}) {
  await mountLayout(page, markup, { basePath, styles: STYLES });
  await loadBrowserModules(page, { rail: "src/core/directoryRail.js", drawer: "src/core/paneDrawer.js", ...hostedLayoutModule }, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate((stored) => {
    document.documentElement.dataset.theme = "dark";
    // The pane is laid out before the rail paints — the order a surface that
    // measures its own pane on mount paints in.
    void document.body.offsetWidth;
    localStorage.setItem(window.__layoutModules.rail.SIDEBAR_COLLAPSED_KEY, String(stored));
    const split = document.querySelector(".pane-split");
    split.insertAdjacentHTML("beforeend", window.__layoutModules.drawer.paneDrawerHtml("files"));
    window.__drawer = window.__layoutModules.drawer.initPaneDrawer(split, {
      list: document.querySelector("#ftree"), closeOnSelect: ".pick",
    });
    window.__layoutModules.rail.paintDirectoryRail(document.querySelector("#dir-rail"), {
      active: "files", onSelect: () => {},
    });
  }, collapsed);
}

/** Where the list is a drawer the side panel floats over the page: put it away
 *  first, as a reader reaching for the page does, then drop the drawer. */
async function openDrawer(page) {
  await page.evaluate(() => window.__layoutModules.layout.setPanelOpen(false));
  await settle(page, "#side-panel");
  await page.click("[data-pane-handle]");
  await settle(page);
}

const geometry = (page) => page.evaluate(() => {
  const box = (selector) => {
    const { x, y, width, height, right, bottom } = document.querySelector(selector).getBoundingClientRect();
    return { x, y, width, height, right, bottom };
  };
  const toggle = document.querySelector("[data-sidebar-toggle]");
  return {
    rail: box("#dir-rail"), list: box("#ftree"), preview: box("#fpreview"), split: box(".pane-split"),
    toolbar: box("#toolbar"), agentRail: box("#agent-rail"),
    toggle: toggle?.getClientRects().length ? box("[data-sidebar-toggle]") : null,
    listVisibility: getComputedStyle(document.querySelector("#ftree")).visibility,
  };
});

/** Wait out the width transition: the list column stops changing size. */
const settle = (page, column = "#ftree") => page.evaluate((selector) => Promise.all(
  document.querySelector(selector).getAnimations().map((animation) => animation.finished.catch(() => {})),
), column);

it("folds the list column away from the header and brings it back at its width", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCheckout(page, basePath);
    const expanded = await geometry(page);
    expect(expanded.list.width).toBeGreaterThan(200);
    // The toggle stands at the very end of the header, in the tab cells' idiom.
    expect(expanded.toggle.width).toBe(36);
    expect(expanded.toggle.height).toBe(32);
    expect(expanded.rail.right - expanded.toggle.right).toBeLessThanOrEqual(8);
    await captureLayout(page, "sidebar-expanded.png");

    await page.click("[data-sidebar-toggle]");
    // The width moves, briefly: the list is still standing mid-transition.
    expect(await page.evaluate(() => document.querySelector("#ftree").getAnimations().length)).toBeGreaterThan(0);
    await settle(page);
    const collapsed = await geometry(page);
    expect(collapsed.list.width).toBe(0);
    expect(collapsed.listVisibility).toBe("hidden");
    // The detail takes the whole width, from one edge of the split to the other.
    expect(collapsed.preview.x).toBeCloseTo(collapsed.split.x, 0);
    expect(collapsed.preview.right).toBeCloseTo(expanded.preview.right, 0);
    // Nothing else on the surface moves.
    expect(collapsed.toolbar).toEqual(expanded.toolbar);
    expect(collapsed.agentRail).toEqual(expanded.agentRail);
    expect(collapsed.rail).toEqual(expanded.rail);
    expect(collapsed.split).toEqual(expanded.split);
    expect(collapsed.toggle).toEqual(expanded.toggle);
    await captureLayout(page, "sidebar-collapsed.png");

    await page.click("[data-sidebar-toggle]");
    await settle(page);
    expect(await geometry(page)).toEqual(expanded);
  }, { width: 1280, height: 820 });
}, 30_000);

// A folder with no git: the legacy branch view's Changes face is an empty list
// column beside the offer to initialize (branchView.js, mountPlainChanges). It
// is the same list column, and the toggle folds it like the other two.
it("folds the list column of a folder with no git", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCheckout(page, basePath);
    // The loader answers from window.__layoutModules once it is set.
    await page.evaluate(() => { delete window.__layoutModules; });
    await loadBrowserModules(page, { branch: "src/views/branchView.js" }, basePath);
    await page.evaluate(() => {
      window.__layoutModules.branch.mountPlainChanges(document.querySelector("#tabbody"), () => {});
    });
    const column = () => page.evaluate(() => {
      const aside = document.querySelector(".crail-host");
      const main = document.querySelector(".folder-git-empty").getBoundingClientRect();
      return { width: aside.getBoundingClientRect().width, visibility: getComputedStyle(aside).visibility,
        offerCentre: main.x + main.width / 2, splitRight: document.querySelector(".pane-split").getBoundingClientRect().right,
        splitLeft: document.querySelector(".pane-split").getBoundingClientRect().left };
    });
    const expanded = await column();
    expect(expanded.width).toBeGreaterThan(100);
    await page.click("[data-sidebar-toggle]");
    await settle(page, ".crail-host");
    const collapsed = await column();
    expect(collapsed.width).toBe(0);
    expect(collapsed.visibility).toBe("hidden");
    // The offer centres itself in what the column leaves: the whole width.
    expect(collapsed.offerCentre).toBeCloseTo((collapsed.splitLeft + collapsed.splitRight) / 2, 0);
  }, { width: 1280, height: 820 });
}, 30_000);

it("takes a folder's empty column out of the flow where the list column is a drawer", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCheckout(page, basePath, { collapsed: true });
    await page.evaluate(() => { delete window.__layoutModules; });
    await loadBrowserModules(page, { branch: "src/views/branchView.js" }, basePath);
    const layout = await page.evaluate(() => {
      window.__layoutModules.branch.mountPlainChanges(document.querySelector("#tabbody"), () => {});
      const split = document.querySelector(".pane-split").getBoundingClientRect();
      const aside = document.querySelector(".crail-host").getBoundingClientRect();
      const offer = document.querySelector(".folder-git-empty").getBoundingClientRect();
      const gutter = parseFloat(getComputedStyle(document.querySelector(".pane-split")).paddingLeft);
      return { splitX: split.x + gutter, splitRight: split.right, asideHeight: aside.height,
        offerCentre: offer.x + offer.width / 2 };
    });
    // Out of the flow like any drawer column, and with nothing in it there is
    // nothing to paint: the offer has the pane to itself.
    expect(layout.asideHeight).toBe(0);
    expect(layout.offerCentre).toBeCloseTo((layout.splitX + layout.splitRight) / 2, 0);
  }, { width: 800, height: 820 });
}, 30_000);

it("moves nothing under reduced motion", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountCheckout(page, basePath);
    await page.click("[data-sidebar-toggle]");
    expect(await page.evaluate(() => document.querySelector("#ftree").getAnimations().length)).toBe(0);
    expect((await geometry(page)).list.width).toBe(0);
  }, { width: 1280, height: 820 });
}, 30_000);

it("paints a stored collapse from the first frame, and a repaint moves nothing", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCheckout(page, basePath, { collapsed: true });
    // Only a press moves the column: arriving on a checkout that was left
    // folded is not a fold.
    expect(await page.evaluate(() => document.querySelector("#ftree").getAnimations().length)).toBe(0);
    expect((await geometry(page)).list.width).toBe(0);
    await page.click("[data-sidebar-toggle]");
    await page.evaluate(() => window.__layoutModules.rail.paintDirectoryRail(document.querySelector("#dir-rail"), {
      active: "changes", onSelect: () => {},
    }));
    await settle(page);
    await page.evaluate(() => {
      document.querySelector("#dir-rail").innerHTML = "";
      void document.body.offsetWidth;
      localStorage.setItem(window.__layoutModules.rail.SIDEBAR_COLLAPSED_KEY, "true");
      window.__layoutModules.rail.paintDirectoryRail(document.querySelector("#dir-rail"), {
        active: "files", onSelect: () => {},
      });
    });
    expect(await page.evaluate(() => document.querySelector("#ftree").getAnimations().length)).toBe(0);
  }, { width: 1280, height: 820 });
}, 30_000);

it("leaves a pane-split off a checkout alone, whatever the rail remembers", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCheckout(page, basePath, { collapsed: true });
    // Leaving a checkout empties the rail (workspaceView, branchView); the
    // attribute it wore is still on it.
    await page.evaluate(() => { document.querySelector("#dir-rail").innerHTML = ""; });
    expect((await geometry(page)).list.width).toBeGreaterThan(200);
  }, { width: 1280, height: 820 });
}, 30_000);

for (const width of [900, 800, 390]) {
  it(`hides the toggle and ignores the stored collapse where the list is a drawer (${width}px)`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountCheckout(page, basePath, { collapsed: true });
      const shut = await geometry(page);
      expect(shut.toggle).toBeNull();
      await openDrawer(page);
      const open = await geometry(page);
      await captureLayout(page, `sidebar-drawer-${width}.png`);
      expect(open.listVisibility).toBe("visible");
      expect(open.list.width).toBeCloseTo(open.split.width, 0);
      expect(open.list.height).toBeGreaterThan(100);
      expect(open.list.y).toBeGreaterThanOrEqual(open.split.y);
    }, { width, height: 820 });
  }, 30_000);
}

// The page's fill is shared by the header and the work, so the drawer that hangs
// over the work brings its own.
for (const theme of ["light", "dark"]) {
  it(`stands the open drawer on its own solid fill, readable over the page (${theme})`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountCheckout(page, basePath);
      await page.evaluate((next) => { document.documentElement.dataset.theme = next; }, theme);
      await openDrawer(page);
      const drawer = await page.evaluate(() => {
        const luminance = (colour) => colour.match(/[\d.]+/g).slice(0, 3).map((part) => part / 255)
          .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
          .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index], 0);
        const fill = getComputedStyle(document.querySelector("#ftree")).backgroundColor;
        const [darker, lighter] = [luminance(fill), luminance(getComputedStyle(document.querySelector("#ftree .pick")).color)].sort((a, b) => a - b);
        return { fill, contrast: (lighter + 0.05) / (darker + 0.05), work: getComputedStyle(document.querySelector("#root")).backgroundColor };
      });
      await captureLayout(page, `drawer-contrast-${theme}.png`);
      expect(drawer.work).toBe("rgba(0, 0, 0, 0)");
      expect(drawer.fill).toMatch(/^rgb\(/);
      expect(drawer.contrast).toBeGreaterThanOrEqual(4.5);
    }, { width: 390, height: 820 });
  }, 30_000);
}
