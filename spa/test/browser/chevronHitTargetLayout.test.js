import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModuleGroups } from "./agentHeaderSeed.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { assertEdgeInput, mainCornerMisses, mountChevron, targetPixels } from "./chevronHitTargetHarness.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

async function appearance(switcher) {
  return switcher.evaluate((button) => {
    const style = getComputedStyle(button);
    const visual = getComputedStyle(button, "::before");
    const radii = (computed) => ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"]
      .map((property) => computed[property]);
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    button.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      buttonRadii: radii(style), buttonOutline: style.outlineStyle, colour: style.color,
      visualContent: visual.content, visualRadii: radii(visual), pointerEvents: visual.pointerEvents,
      visualBackground: visual.backgroundColor, outline: visual.outlineStyle,
      outlineWidth: parseFloat(visual.outlineWidth), outlineColour: visual.outlineColor,
      focusVisible: button.matches(":focus-visible"), accent,
    };
  });
}

for (const width of [390, 1280]) for (const pinned of [false, true]) for (const badge of [false, true]) {
  it(`owns every pixel of the chevron's 24×44 target at ${width}px, agent ${pinned ? "pinned" : "unpinned"}, badge ${badge}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned: !pinned && width <= 760 ? undefined : pinned, badge });
      expect(await page.locator(".rail-head .pinbtn").getAttribute("aria-pressed")).toBe(String(pinned));
      const pixels = await targetPixels(switcher);
      expect(pixels.width).toBe(24);
      expect(pixels.height).toBe(44);
      expect(pixels.sampled).toBe(24 * 44);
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
  await page.waitForFunction(() => document.querySelectorAll(".thread-activity-group-head").length > 10);
}

for (const deviceScaleFactor of [1, 2]) for (const badge of [false, true]) {
  it(`matches the main baseline beside an empty pinned phone workspace, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned: true, badge, kind: "workspace" });
      await assertEdgeInput(page, switcher, "touch", mainCornerMisses);
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);

  it(`matches the main baseline with scrolled activity behind the pinned phone glass, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned: true, badge, kind: "workspace" });
      await populateConversation(page);
      await page.evaluate(() => {
        const body = document.querySelector(".rail-body");
        const summary = body.querySelector(".thread-activity-group-head");
        body.scrollTop += summary.getBoundingClientRect().top - document.querySelector(".rail-head").getBoundingClientRect().top;
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertEdgeInput(page, switcher, "touch", [...mainCornerMisses, "bottom"]);
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}


for (const kind of ["project", "workspace"]) for (const deviceScaleFactor of [1, 2]) for (const badge of [false, true]) {
  it(`matches the main baseline beside the pinned phone ${kind} overview, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned: true, badge, kind });
      await page.locator('[data-bubble="overview"]').click();
      await page.locator(".rail-overview-section-head h2").first().waitFor();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertEdgeInput(page, switcher, "touch", mainCornerMisses);
    }, { width: 390, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}

for (const kind of ["project", "workspace"]) for (const view of ["conversation", "overview"]) {
  it(`keeps the pinned phone ${kind} ${view} scrolling under the glass header`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountChevron(page, basePath, { pinned: true, kind });
      if (view === "overview") {
        await page.locator('[data-bubble="overview"]').click();
        await page.locator(".rail-overview-section-head h2").first().waitFor();
      }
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
  it(`starts the pinned phone ${content} viewport immediately below its visible header`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountChevron(page, basePath, { pinned: true });
      await page.evaluate((content) => {
        const body = document.querySelector(".rail-body");
        if (content === "terminal") body.classList.add("rail-body-tui");
        if (content === "usage banner") body.insertAdjacentHTML("beforebegin",
          '<div class="usage-limit-banners"><div class="usage-limit-banner">Usage limit reached</div></div>');
      }, content);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const bounds = await page.evaluate(() => {
        const body = document.querySelector(".rail-body");
        const above = body.previousElementSibling;
        return { top: body.getBoundingClientRect().top, aboveBottom: above.getBoundingClientRect().bottom };
      });
      expect(bounds.top).toBeCloseTo(bounds.aboveBottom, 1);
    }, { width: 390, height: 844 });
  }, 30_000);
}

for (const width of [390, 1280]) {
  it(`keeps rounded hover and keyboard-focus visuals independent of the rectangular target at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned: true });
      await switcher.hover();
      const hover = await appearance(switcher);
      expect.soft(hover.buttonRadii).toEqual(["0px", "0px", "0px", "0px"]);
      expect.soft(hover.visualContent).toBe('""');
      expect.soft(hover.visualRadii).toEqual(["6px", "6px", "6px", "6px"]);
      expect.soft(hover.pointerEvents).toBe("none");
      expect.soft(hover.visualBackground).toBe("rgba(0, 0, 0, 0)");
      expect.soft(hover.colour).toBe(hover.accent);
      expect.soft((await targetPixels(switcher)).misses).toEqual([]);

      await page.mouse.move(0, 0);
      await page.keyboard.press("Tab");
      await switcher.focus();
      const focused = await appearance(switcher);
      expect.soft(focused.focusVisible).toBe(true);
      expect.soft(focused.buttonRadii).toEqual(["0px", "0px", "0px", "0px"]);
      expect.soft(focused.buttonOutline).toBe("none");
      expect.soft(focused.visualRadii).toEqual(["4px", "4px", "4px", "4px"]);
      expect.soft(focused.outline).toBe("solid");
      expect.soft(focused.outlineWidth).toBe(2);
      expect.soft(focused.outlineColour).toBe(focused.accent);
      expect.soft(focused.pointerEvents).toBe("none");
      expect.soft((await targetPixels(switcher)).misses).toEqual([]);
    }, { width, height: 844 });
  }, 30_000);
}
