import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { expandInboxGroup, groupInboxBy } from "./inboxGrouping.mjs";
import { actionsAreReachable, revealActions } from "./inboxRowPress.mjs";
import { mountQuietInbox, projectNamed, quietInboxModules } from "./quietInboxSeed.mjs";

const session = await useLayoutSession([], [Object.values(quietInboxModules)]);

// Enough work to scroll past the folded status headings, with one-, two- and
// three-digit totals in each grouping.
async function addConversations(page, dock) {
  await page.evaluate(async (dock) => {
    const { cache, layout } = window.__layoutModules;
    if (dock) layout.setLayoutPreference("two");
    const address = { kind: "feed", deviceId: "device", entityId: "" };
    const { value } = await cache.readCached(address);
    for (const [project, count, working] of [["Build", 9, true], ["Notes", 100, false]]) {
      const item = value.items.find((row) => row.project_id === project);
      for (let i = 1; i <= count; i++) item.agents.push({
        ...item.agents[0], id: `${project}-extra-${i}`, name: `Review change ${i}`, project_role: "worker", unread_count: 0, working,
      });
    }
    await cache.writeCached(address, value);
  }, dock);
  if (dock) await expect.poll(async () => (await page.locator("#inbox-rail").boundingBox()).width).toBe(272);
  await page.locator("[data-inbox-group=idle] .conversation-group-count").filter({ hasText: "99+" }).waitFor();
  await expandInboxGroup(page.locator("[data-inbox-group=working]"));
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
}

// Use the actual digits, since an end-aligned text run can drift inside a fixed box.
const positions = (page) => page.locator(".inbox-scroll").evaluate((scroll) => {
  const measure = (selector, text = false) => [...scroll.querySelectorAll(selector)]
    .filter((node) => node.getClientRects().length)
    .map((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { left, right } = (text ? range : node).getBoundingClientRect();
      return { label: node.textContent, center: (left + right) / 2, right };
    });
  return {
    counts: measure(".conversation-group-count", true),
    bubbles: measure(".conversation-row .conversation-count"),
    spinners: measure(".conversation-working"),
    scrollbar: scroll.offsetWidth - scroll.clientWidth,
    overflow: scroll.scrollHeight > scroll.clientHeight,
  };
});

function checkColumn({ counts, bubbles, spinners, overflow, scrollbar }) {
  expect(overflow).toBe(true);
  expect(scrollbar).toBeGreaterThan(0);
  const round = bubbles.find(({ label }) => label === "!");
  expect(round).toBeDefined();
  expect(bubbles.some(({ label }) => label === "?2")).toBe(true);
  expect(spinners.length).toBeGreaterThan(0);
  for (const mark of bubbles) expect.soft(Math.abs(mark.right - round.right), mark.label).toBeLessThanOrEqual(0.5);
  for (const spinner of spinners) expect.soft(Math.abs(spinner.center - round.center)).toBeLessThanOrEqual(0.5);
  expect(counts.map(({ label }) => label)).toEqual(expect.arrayContaining([
    expect.stringMatching(/^\d$/), expect.stringMatching(/^\d\d$/), "99+",
  ]));
  for (const count of counts) {
    if (count.label === "99+") expect.soft(count.right).toBeLessThanOrEqual(round.right + 0.5);
    else expect.soft(Math.abs(count.center - round.center), count.label).toBeLessThanOrEqual(0.5);
  }
  return round;
}

async function checkProjectHeadings(page, viewport, round) {
  for (const project of ["Finance", "Home media"]) {
    const group = projectNamed(page, project);
    await group.locator(".conversation-heading").click({ position: { x: 24, y: 12 } });
    const bubble = await group.locator(".conversation-heading-bubble").boundingBox();
    expect(Math.abs(bubble.x + bubble.width - round.right)).toBeLessThanOrEqual(0.5);
  }
  // The first 14px of the project strip fade in. Its opaque part must
  // cover a combined question/unread bubble and the widest count.
  for (const [name, text] of [["Finance", "?2"], ["Notes", "99+"]]) {
    const group = projectNamed(page, name);
    const heading = group.locator(".conversation-heading");
    const mark = heading.locator(".conversation-heading-bubble:visible, .conversation-group-count:visible");
    expect(await mark.textContent()).toBe(text);
    await revealActions(page, heading, viewport);
    expect(await actionsAreReachable(group)).toBe(true);
    const strip = await group.locator(":scope > .row-actions").boundingBox();
    const box = await mark.boundingBox();
    expect(strip.y).toBeLessThanOrEqual(box.y);
    expect(strip.y + strip.height).toBeGreaterThanOrEqual(box.y + box.height);
    expect(strip.x + 14).toBeLessThanOrEqual(box.x);
    expect(strip.x + strip.width).toBeGreaterThanOrEqual(box.x + box.width);
  }
}

it.each([
  { width: 390, height: 844, hasTouch: true, dock: false, capture: true },
  { width: 390, height: 844, hasTouch: false, dock: false },
  { width: 1280, height: 820, hasTouch: false, dock: false, capture: true },
  { width: 1280, height: 820, hasTouch: true, dock: false },
  { width: 1280, height: 820, hasTouch: false, dock: true },
  { width: 1280, height: 820, hasTouch: true, dock: true },
])("lines up both Inbox groupings at $width px, touch $hasTouch, narrow dock $dock", async (viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountQuietInbox(page, basePath, { ...viewport, grouping: "inbox" });
    // Headless Chromium hides native scrollbars. Exercise a real, non-overlay gutter.
    await page.addStyleTag({ content: `
      .inbox-scroll { scrollbar-gutter: stable; }
      .inbox-scroll::-webkit-scrollbar { width: 10px; }
      .inbox-scroll::-webkit-scrollbar-thumb { background: var(--line); border-radius: 5px; }
    ` });
    await addConversations(page, viewport.dock);
    for (const view of ["inbox", "projects"]) {
      if (view === "projects") await groupInboxBy(page, view);
      await page.locator(".inbox-scroll").evaluate((node) => { node.scrollTop = 0; });
      await page.mouse.move(0, 0);
      if (viewport.capture) for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => window.__layoutModules.theme.applyTheme(theme), theme);
        await captureLayout(page, `counts-${viewport.width}-${view}-${theme}.png`);
      }
      const round = checkColumn(await positions(page));
      if (view === "inbox") {
        const foot = page.locator(".inbox-anchored");
        const before = await foot.boundingBox();
        const scrolled = await page.locator(".inbox-scroll").evaluate((node) => { node.scrollTop = 48; return node.scrollTop; });
        expect(scrolled).toBeGreaterThan(0);
        expect(await foot.boundingBox()).toEqual(before);
      } else {
        await checkProjectHeadings(page, viewport, round);
      }
    }
  }, viewport);
}, 30_000);
