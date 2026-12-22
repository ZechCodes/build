import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModuleGroups } from "./agentHeaderSeed.mjs";
import { hoverNavigationControl, navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { assertCoveredByChat, assertEdgeInput, mountWorkspaceSwitcher, standPanel, targetPixels } from "./chevronHitTargetHarness.mjs";

// The conversation floats over the page in the Workspace layout (#1667). Open,
// its head lies just under the toolbar, where the old rail's did; closed, the
// page is clear. The Agents overview is the page's own Agents button: the
// strip's bubble is gone. On a phone the open panel covers that button, so the
// panel is put away first, as a press on the page would. A phone's open chat
// fills the screen (#1720): the switcher is covered until the chat's X.
const openOverview = async (page) => {
  await standPanel(page, "closed");
  await page.locator("#agents-open").click();
  await page.locator(".rail-overview-section-head h2").first().waitFor();
  await page.locator("body.panel-open").waitFor({ state: "attached" });
};

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

async function appearance(switcher) {
  return switcher.evaluate((button) => {
    const style = getComputedStyle(button);
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    button.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      colour: style.color, outline: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth), outlineColour: style.outlineColor,
      focusVisible: button.matches(":focus-visible"), accent,

    };
  });
}

for (const width of [390, 1280]) for (const panel of ["closed", "open"]) for (const badge of [false, true]) {
  it(`owns every pixel of the workspace switcher target at ${width}px, conversation ${panel}, badge ${badge}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { panel, badge });
      expect(await page.evaluate(() => ({ layout: document.body.dataset.layout, open: document.body.classList.contains("panel-open") })))
        .toEqual({ layout: "workspace", open: panel === "open" });
      if (width <= 520 && panel === "open") {
        await assertCoveredByChat(page, switcher);
        await standPanel(page, "closed");
      }
      const pixels = await targetPixels(switcher);
      expect(pixels.width).toBeGreaterThanOrEqual(44);
      expect(pixels.height).toBe(44);
      expect(pixels.sampled).toBe(Math.round(pixels.width) * 44);
      expect(pixels.misses).toEqual([]);
    }, { width, height: 844, hasTouch: true });
  }, 30_000);
}

async function populateConversation(page) {
  await page.evaluate(async () => {
    const items = [];
    let sequence = 0;
    for (let index = 0; index < 30; index++) {
      items.push({ type: "message", data: { sequence: ++sequence, role: "user", body: `Inspect file ${index}.` } });
      items.push({ type: "event", data: { sequence: ++sequence, event: "tool_use", summary: `Read file-${index}.js` } });
      items.push({ type: "event", data: { sequence: ++sequence, event: "tool_use", summary: `Test file-${index}.js` } });
      items.push({ type: "message", data: { sequence: ++sequence, role: "agent", body: `Finished file ${index}.` } });
    }
    await window.__layoutModules.cache.writeCached(
      { deviceId: "nav-device", entityId: "current", kind: "thread", sub: "header-agent" },
      { items, deliveredSequence: sequence },
    );
  });
  await page.waitForFunction(() => document.querySelectorAll(".thread-activity-group-toggle").length > 10);
}

for (const deviceScaleFactor of [1, 2]) for (const badge of [false, true]) {
  it(`covers the workspace picker with an empty phone workspace conversation until its X, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { badge, kind: "workspace" });
      await assertCoveredByChat(page, switcher);
      await assertEdgeInput(page, switcher, "touch", "closed");
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);

  it(`covers the workspace picker with a scrolled phone conversation until its X, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { badge, kind: "workspace" });
      await populateConversation(page);
      await page.evaluate(() => {
        const body = document.querySelector(".rail-body");
        const head = body.querySelector(".thread-activity-group-head");
        body.scrollTop += head.getBoundingClientRect().top - document.querySelector(".rail-head").getBoundingClientRect().top;
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertCoveredByChat(page, switcher);
      await assertEdgeInput(page, switcher, "touch", "closed");
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}


for (const kind of ["project", "workspace"]) for (const deviceScaleFactor of [1, 2]) for (const badge of [false, true]) {
  it(`covers the workspace picker with the phone ${kind} Agents overview until its X, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { badge, kind });
      await openOverview(page);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertCoveredByChat(page, switcher);
      await assertEdgeInput(page, switcher, "touch", "closed");
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}

for (const kind of ["project", "workspace"]) for (const view of ["conversation", "overview"]) {
  it(`keeps the phone ${kind} ${view} scrolling under the glass header`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountWorkspaceSwitcher(page, basePath, { kind });
      if (view === "overview") await openOverview(page);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const bounds = await page.evaluate(() => {
        const head = document.querySelector(".rail-head");
        const body = document.querySelector(".rail-body, .rail-overview-list");
        return {
          headTop: head.getBoundingClientRect().top, headHeight: head.getBoundingClientRect().height,
          bodyTop: body.getBoundingClientRect().top, paddingTop: parseFloat(getComputedStyle(body).paddingTop),
          backdrop: getComputedStyle(head).backdropFilter,
        };
      });
      expect(bounds.bodyTop).toBeCloseTo(bounds.headTop, 1);
      expect(bounds.paddingTop).toBeGreaterThan(bounds.headHeight);
      expect(bounds.backdrop).toContain("blur(");
    }, { width: 390, height: 844 });
  }, 30_000);
}

for (const content of ["usage banner", "terminal"]) {
  it(`starts the phone ${content} viewport immediately below its visible header`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountWorkspaceSwitcher(page, basePath);
      await page.evaluate((content) => {
        const body = document.querySelector(".rail-body");
        if (content === "terminal") body.classList.add("rail-body-tui");
        if (content === "usage banner") body.insertAdjacentHTML("beforebegin",
          '<div class="usage-limit-banners"><div class="usage-limit-banner">Usage limit reached</div></div>');
      }, content);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const bounds = await page.evaluate(() => {
        const body = document.querySelector(".rail-body");
        // The activity panel's host stands between them and takes no room (#261).
        let above = body.previousElementSibling;
        while (above.matches(".floating-panels")) above = above.previousElementSibling;
        return { top: body.getBoundingClientRect().top, aboveBottom: above.getBoundingClientRect().bottom };
      });
      expect(bounds.top).toBeCloseTo(bounds.aboveBottom, 1);
    }, { width: 390, height: 844 });
  }, 30_000);
}

for (const width of [390, 1280]) {
  it(`keeps hover and keyboard focus visible across the workspace switcher target at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { panel: width <= 520 ? "closed" : "open" });
      await hoverNavigationControl(page, switcher);
      await expect.poll(async () => {
        const hover = await appearance(switcher);
        return hover.colour === hover.accent;
      }).toBe(true);
      expect.soft((await targetPixels(switcher)).misses).toEqual([]);

      await page.mouse.move(0, 0);
      await page.keyboard.press("Tab");
      await switcher.focus();
      await expect.poll(async () => {
        const focused = await appearance(switcher);
        return { focusVisible: focused.focusVisible, outline: focused.outline, outlineWidth: focused.outlineWidth,
          accentOutline: focused.outlineColour === focused.accent };
      }).toEqual({ focusVisible: true, outline: "solid", outlineWidth: 2, accentOutline: true });
      expect.soft((await targetPixels(switcher)).misses).toEqual([]);
    }, { width, height: 844 });
  }, 30_000);
}
