import { afterAll, beforeAll, expect, it } from "vitest";
import { contrast } from "../themeTokens.js";
import {
  clearInboxFilter, closeInboxFilters, groupInboxBy, inboxFilterPress, openInboxFilters, projectGroup, toggleInboxFilter,
} from "./inboxGrouping.mjs";
import { groupedInboxModules as modules, mountGroupedInbox as mount } from "./groupedInboxSeed.mjs";
import { actionsAreReachable, revealActions } from "./inboxRowPress.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); });
afterAll(() => session?.close());

const groupsIn = (list, stack) => list.locator(`.${stack} > [data-inbox-group]:not([hidden])`)
  .evaluateAll(nodes => nodes.map(node => node.dataset.inboxGroup));

// The shared pointer feedback paints a light inset shadow over buttons; inbox surfaces paint their own shade instead.
// A heading's is its section's (inboxHeadingHover.test.js).
async function expectOneHoverPaint(page, list) {
  for (const selector of ["#group-unread .conversation-row button", "[data-inbox-mark-read]"]) {
    const surface = list.locator(selector).first();
    await surface.hover();
    expect(await surface.evaluate(el => getComputedStyle(el).boxShadow), selector).toBe("none");
    expect(await surface.evaluate(el => getComputedStyle(el).backgroundColor), selector).not.toBe("rgba(0, 0, 0, 0)");
  }
  await page.mouse.move(0, 0);
}

/** A heading fills its bar from edge to edge, and only another control's own box interrupts it. */
async function expectWholeBarFolds(page, group) {
  const heading = group.locator(".conversation-heading");
  const bar = await heading.boundingBox();
  const scroller = await page.locator(".inbox-scroll").evaluate(node => {
    const { left } = node.getBoundingClientRect();
    return { left: left + node.clientLeft, right: left + node.clientLeft + node.clientWidth };
  });
  expect(bar.x).toBeCloseTo(scroller.left, 0);
  expect(bar.x + bar.width).toBeCloseTo(scroller.right, 0);
  expect(await heading.evaluate(node => getComputedStyle(node).borderRadius)).toBe("0px");
  // A project's buttons lie over its count while the pointer is there.
  const count = group.locator(":scope:not([data-inbox-project]) > .conversation-group-count");
  const counted = await count.count() ? await count.boundingBox() : null;
  const points = [bar.x + 2, bar.x + bar.width / 2, ...(counted ? [counted.x + counted.width / 2] : []), bar.x + bar.width - 2];
  for (const x of points) {
    const before = await heading.getAttribute("aria-expanded");
    const now = await heading.boundingBox();
    await page.mouse.move(x, now.y + now.height / 2);
    expect(await heading.evaluate(node => node.matches(":hover")), `hover at ${x}`).toBe(true);
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(() => heading.getAttribute("aria-expanded"), `press at ${x}`).not.toBe(before);
    await page.waitForFunction(() => !document.querySelector(".inbox-travelling"));
  }
}

it.each([1280, 390])("folds a section from anywhere on its bar at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expectWholeBarFolds(page, page.locator("[data-inbox-group=idle]"));
    await groupInboxBy(page, "projects");
    await expectWholeBarFolds(page, projectGroup(page, "device/Build"));
    const build = projectGroup(page, "device/Build");
    const before = await build.locator(".conversation-heading").getAttribute("aria-expanded");
    await revealActions(page, build.locator(".conversation-heading"), { hasTouch: mobile });
    await build.locator('[data-project-action="agent"]').click();
    await page.locator("[role=dialog]:visible").last().waitFor();
    expect(await build.locator(".conversation-heading").getAttribute("aria-expanded")).toBe(before);
  }, { width, height: 800, hasTouch: mobile });
}, 30_000);

/** Where every row and heading of the list sits, to see that nothing moves. */
const listLayout = list => list.evaluate(node => [...node.querySelectorAll(".conversation-heading, .conversation-row")]
  .map(el => el.getBoundingClientRect().toJSON()));

// A project's buttons lie over the end of its heading (#639): the rows stay
// where they are and the section stays folded or open, for the last project in
// a scrolled list too.
it.each([1280, 390, 320])("shows a project's buttons over its heading, moving nothing, at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, ["Docs", "Infra", "Mobile", "Website"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await groupInboxBy(page, "projects");
    const list = page.locator("#inbox-list");
    for (const name of ["Build", "Website"]) {
      const project = projectGroup(page, `device/${name}`);
      const heading = project.locator(".conversation-heading");
      await heading.evaluate(node => node.scrollIntoView({ block: "end" }));
      const folded = await heading.getAttribute("aria-expanded");
      const before = await listLayout(list);
      await revealActions(page, heading, { hasTouch: mobile });
      expect(await project.getAttribute("data-actions-shown")).toBe(mobile ? "hold" : "pointer");
      expect(await actionsAreReachable(project)).toBe(true);
      expect(await listLayout(list)).toEqual(before);
      expect(await heading.getAttribute("aria-expanded")).toBe(folded);
      const bar = await heading.boundingBox();
      for (const button of await project.locator("[data-project-action]").all()) {
        const box = await button.boundingBox();
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(mobile ? 36 : 26);
        expect(box.y).toBeGreaterThanOrEqual(bar.y);
        expect(box.y + box.height).toBeLessThanOrEqual(bar.y + bar.height);
      }
    }
  }, { width, height: mobile ? 640 : 720, hasTouch: mobile });
}, 30_000);

// Focusing an off-screen button scrolls it into view, and that scroll's event
// lands after a prompt Enter has opened its list (#206).
it.each([1280, 390])("keeps a list opened as its button scrolls into view at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, Array.from({ length: 16 }, (_, index) => `Extra ${index}`));
    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { deviceId: "device", entityId: "", kind: "device-method-support" }, { methods: ["inbox.snooze"] }));
    await groupInboxBy(page, "projects");
    const scroller = page.locator("#inbox-list .inbox-scroll");
    const snooze = projectGroup(page, "device/Extra 15").locator('[data-row-action="snooze"]').last();
    const menu = page.locator(".inbox-row-menu");
    await snooze.waitFor({ state: "attached" });
    await scroller.evaluate(node => { node.scrollTop = 0; });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

    const late = await snooze.evaluate(async (button) => {
      const list = button.closest(".inbox-scroll");
      const from = list.scrollTop;
      let openAtScroll = null;
      const seen = new Promise(done => list.addEventListener("scroll", () => {
        openAtScroll = Boolean(document.querySelector(".inbox-row-menu"));
        done();
      }, { once: true }));
      button.focus();
      button.click();
      const opened = Boolean(document.querySelector(".inbox-row-menu"));
      await seen;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return { scrolled: list.scrollTop !== from, opened, openAtScroll };
    });
    expect(late).toEqual({ scrolled: true, opened: true, openAtScroll: true });
    expect(await menu.count()).toBe(1);
    expect(await snooze.getAttribute("aria-expanded")).toBe("true");

    await page.keyboard.press("ArrowDown");
    expect(await menu.locator(".mi").nth(1).evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    expect(await menu.count()).toBe(0);
    expect(await snooze.evaluate(button => button === document.activeElement)).toBe(true);

    await page.keyboard.press("Enter");
    await menu.waitFor();
    await scroller.evaluate(node => { node.scrollTop -= 40; });
    await expect.poll(() => menu.count()).toBe(0);
  }, { width, height: mobile ? 640 : 720, hasTouch: mobile });
}, 30_000);

async function chooseProject(page, key) {
  await openInboxFilters(page);
  await toggleInboxFilter(page, "project", key);
  await closeInboxFilters(page);
}

async function openAndCloseSearch(page, search) {
  await search.press("Enter");
  const panel = page.getByRole("dialog", { name: "Search" });
  await panel.waitFor();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
}

async function expectHeaderSpacing(head, controlGap) {
  const gaps = await head.evaluate(node => {
    const box = selector => node.querySelector(selector).getBoundingClientRect();
    const filter = box("[data-inbox-filter-open]");
    const search = box("[data-inbox-search]");
    const add = box("#inbox-add button");
    return {
      filterToSearch: search.left - filter.right,
      searchToAdd: add.left - search.right,
    };
  });
  expect(gaps).toEqual({ filterToSearch: controlGap, searchToAdd: controlGap });
}

/** Icons are 15px and a badge 16px, the smallest its letters stay readable at.
 *  A row still travelling to its new place measures a hair off. */
async function expectIconSizes(icons, count) {
  await icons.page().waitForFunction(() => !document.querySelector(".inbox-travelling"));
  const sizes = await icons.evaluateAll(nodes => nodes.map(node => {
    const { width, height } = node.getBoundingClientRect();
    const due = node.matches(".identity-badge") ? 16 : 15;
    return { width, height, due };
  }));
  expect(sizes).toHaveLength(count);
  for (const { width, height, due } of sizes) expect([width, height]).toEqual([due, due]);
}

const headerBoxes = head => head.locator(".inbox-views label, .inbox-title, button:visible")
  .evaluateAll(controls => controls.map(el => el.getBoundingClientRect().toJSON()));

async function expectNeutralSelection(views) {
  const { thumb, track, icon } = await views.evaluate(el => ({
    thumb: getComputedStyle(el, "::before").backgroundColor,
    track: getComputedStyle(el).backgroundColor,
    icon: getComputedStyle(el.querySelector("input:checked + svg")).color,
  }));
  const hex = rgb => "#" + rgb.match(/\d+/g).map(n => Number(n).toString(16).padStart(2, "0")).join("");
  expect(new Set(thumb.match(/\d+/g)).size, thumb).toBe(1);
  expect(contrast(hex(thumb), hex(track))).toBeGreaterThanOrEqual(3);
  expect(contrast(hex(thumb), hex(icon))).toBeGreaterThanOrEqual(3);
}

async function expectGroupingPill(views, mobile) {
  const track = await views.boundingBox();
  expect(track.height).toBe(mobile ? 26 : 22);
  expect(track.width / 2).toBeGreaterThan(track.height);
  const shape = await views.evaluate(el => {
    const thumb = getComputedStyle(el, "::before");
    return { trackRadius: parseFloat(getComputedStyle(el).borderRadius),
      thumbRadius: parseFloat(thumb.borderRadius), inset: thumb.borderTopWidth };
  });
  expect(Math.min(shape.trackRadius, shape.thumbRadius)).toBeGreaterThanOrEqual(track.height / 2);
  expect(shape.inset).toBe("2px");
  for (const [index, label] of (await views.locator("label").all()).entries()) {
    const icon = await label.locator("svg").boundingBox();
    expect([icon.width, icon.height]).toEqual([14, 14]);
    expect(icon.x + icon.width / 2).toBe(track.x + track.width * (index ? 0.75 : 0.25));
    expect(icon.y + icon.height / 2).toBe(track.y + track.height / 2);
    // The transparent area above and below the pill still takes a press.
    expect(await label.evaluate(el => {
      const { left, top, bottom, width } = el.getBoundingClientRect();
      return [top + 1, bottom - 1].every(y => document.elementFromPoint(left + width / 2, y) === el.control);
    })).toBe(true);
  }
}

it.each([1280, 390, 360, 320])("shares the list header and keeps its controls usable at %spx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile);
    const head = page.locator("#inbox-header");
    const search = head.locator("[data-inbox-search]");
    const add = head.locator("#inbox-add button");
    const filter = head.locator("[data-inbox-filter-open]");
    const list = page.locator("#inbox-list");
    const rail = page.locator("#inbox-rail");
    const status = head.getByRole("radio", { name: "Group by status" });
    const project = head.getByRole("radio", { name: "Group by project" });
    if (!mobile) {
      // The two-column layout docks its narrowest Inbox here.
      await page.evaluate(() => window.__layoutModules.layout.setLayoutPreference("two"));
      await expect.poll(async () => (await rail.boundingBox()).width).toBe(272);
    }
    const build = list.locator('[data-inbox-group="project:device/Build"]');
    expect(await rail.getByRole("button", { name: "Settings" }).count()).toBe(0);
    const heading = head.getByRole("heading", { level: 2 });
    expect(await heading.isVisible()).toBe(true);
    expect(await heading.innerText()).toBe("Inbox");
    expect(await search.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K");
    expect(await status.isChecked()).toBe(true);
    expect(await project.isChecked()).toBe(false);
    expect(await heading.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const views = head.locator(".inbox-views");
    const thumb = () => views.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return { property: style.transitionProperty, offset: new DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform).m41 };
    });
    expect(await thumb()).toEqual({ property: mobile ? "none" : "transform", offset: 0 });
    const before = await headerBoxes(head);
    expect(before).toHaveLength(7); // two choices, title, filter, search, add, layout or close
    const [byStatus, byProject, title, filterBox] = before;
    expect(byStatus.height).toBe(filterBox.height);
    expect(byProject.height).toBe(filterBox.height);
    await expectGroupingPill(views, mobile);
    await expectNeutralSelection(views);
    const bounds = await head.boundingBox();
    const controlGap = bounds.width <= 350 ? 2 : 4;
    expect(byStatus.left).toBe(bounds.x + 10);
    if (bounds.width >= 360) expect(title.left - byProject.right).toBe(8);
    for (const [index, box] of before.entries()) {
      expect(box.right).toBeLessThanOrEqual(before[index + 1]?.left ?? bounds.x + bounds.width);
      expect(box.y + box.height / 2).toBeCloseTo(filterBox.y + filterBox.height / 2, 0);
    }
    await expectHeaderSpacing(head, controlGap);
    const captures = process.env.SHARED_HEADER_SCREENSHOTS;
    if (captures) await rail.screenshot({ path: `${captures}/${width}-status.png` });

    await status.press("ArrowRight");
    await expect.poll(() => list.getAttribute("data-view")).toBe("projects");
    await build.locator(".conversation-heading").waitFor({ timeout: 5000 });
    expect(await project.isChecked()).toBe(true);
    expect(await project.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await views.evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe("none");
    await expect.poll(async () => (await thumb()).offset).toBe(byStatus.width);
    await expectNeutralSelection(views);
    expect(await heading.innerText()).toBe("Projects");
    expect(await filter.getAttribute("aria-label")).toBe("Filter inbox");
    expect(await headerBoxes(head)).toEqual(before);
    await page.keyboard.press("Tab");
    expect(await filter.evaluate(el => el === document.activeElement)).toBe(true);
    await filter.press("Space");
    const dialog = page.getByRole("dialog", { name: "Filter inbox" });
    expect(await dialog.isVisible()).toBe(true);
    const { footer, dialogBox } = await dialog.evaluate((node) => ({
      footer: [...node.querySelectorAll(".inbox-filter-foot > *")].map((item) => item.getBoundingClientRect().toJSON()),
      dialogBox: node.getBoundingClientRect().toJSON(),
    }));
    expect(footer).toHaveLength(2);
    for (const [index, item] of footer.entries()) {
      expect(item.left).toBeGreaterThan(dialogBox.x);
      expect(item.right).toBeLessThan(footer[index + 1]?.left ?? dialogBox.x + dialogBox.width);
      expect(item.bottom).toBeLessThan(dialogBox.y + dialogBox.height);
    }
    expect(await inboxFilterPress(page, "project").evaluate(el => el === document.activeElement)).toBe(true);
    if (captures) await rail.screenshot({ path: `${captures}/${width}-filters.png` });

    await dialog.getByRole("button", { name: "Reset" }).click();
    expect(await dialog.locator("[data-inbox-filter-count]").textContent()).toBe("7 conversations");
    expect(await project.isChecked()).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await filter.evaluate(el => el === document.activeElement)).toBe(true);
    await expectHeaderSpacing(head, controlGap);
    if (captures) await rail.screenshot({ path: `${captures}/${width}-project.png` });
    // Tab goes from a project's heading through its two buttons.
    const focusedName = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    await build.locator(".conversation-heading").focus();
    for (const name of ["New agent in Build", "Open project Build"]) {
      await page.keyboard.press("Tab");
      expect(await focusedName()).toBe(name);
      expect(await build.getAttribute("data-actions-shown")).toBe("focus");
      expect(await actionsAreReachable(build)).toBe(true);
    }

    await filter.press("Space");
    expect(await head.getByRole("combobox", { name: "Type" }).isVisible()).toBe(true);
    await toggleInboxFilter(page, "project", "device/Build");
    expect(await page.locator("[data-inbox-filter-count]").textContent()).toBe("4 conversations");
    expect(await filter.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");
    expect(await filter.evaluate(el => el === document.activeElement)).toBe(true);
    await openAndCloseSearch(page, search);

    await add.press("ArrowDown");
    expect(await add.getAttribute("aria-expanded")).toBe("true");
    await page.evaluate(() => window.__layoutModules.rail.inboxRouteChanged());
    expect(await add.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Enter");
    const create = page.locator("#inbox-create-scrim");
    await create.waitFor();
    await page.keyboard.press("Escape");
    // Wait for the close animation to restore focus to Add.
    await create.waitFor({ state: "detached" });
    expect(await add.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await filter.locator(".inbox-filter-count").isVisible()).toBe(true);
    expect(await heading.innerText()).toBe("Projects");
    expect(await heading.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await headerBoxes(head)).toEqual(before);
    await project.press("ArrowLeft");
    await expect.poll(() => list.getAttribute("data-view")).toBe("inbox");
    expect(await status.isChecked()).toBe(true);
    expect(await heading.innerText()).toBe("Inbox");
    expect(await headerBoxes(head)).toEqual(before);
    await openAndCloseSearch(page, search);
    expect(await page.locator("#group-unread .conversation-context").allTextContents()).toEqual(["Build · #12 · Ready", "Build · Project"]);
  }, { width, height: 800, hasTouch: mobile });
}, 30_000);

for (const width of [1280, 390]) {
  it(`keeps Inbox usable at ${width}px`, async () => {
    const mobile = width < 900;
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, mobile);
      const list = page.locator("#inbox-list");
      const names = list.locator(".conversation-name");
      expect(await names.allTextContents()).toEqual([expect.stringContaining("Fix inbox ordering"), "Build Bot", "Designer"]);
      expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const background = el => getComputedStyle(el).backgroundColor;
      expect(await list.locator(".inbox-anchored").evaluate(background))
        .toBe(await page.locator("#inbox-rail").evaluate(background));
      const unreadIcons = list.locator("#group-unread .conversation-icon");
      expect(await unreadIcons.nth(0).locator("svg.lucide-square-check").isVisible()).toBe(true);
      expect(await unreadIcons.nth(1).locator('[data-harness-icon="project"] .identity-badge').isVisible()).toBe(true);
      expect(await unreadIcons.nth(2).locator('[data-harness-icon="project"] .identity-badge').isVisible()).toBe(true);
      expect(await list.locator("#group-unread .conversation-count").allTextContents()).toEqual(["3", "1", "2"]);
      expect(await list.locator("#group-unread .conversation-context").allTextContents())
        .toEqual(["Build · #12 · Ready", "Build · Project", "Notes · Project"]);
      // Rows keep their recency order but say no time (#201).
      expect(await list.locator("#group-unread time").count()).toBe(0);
      expect(await groupsIn(list, "inbox-anchored")).toEqual(["working", "idle", "done"]);
      const foot = await list.locator(".inbox-anchored").boundingBox();
      const frame = await list.boundingBox();
      expect(Math.abs(foot.y + foot.height - (frame.y + frame.height))).toBeLessThan(1);
      const markRead = await list.locator("[data-inbox-mark-read]").boundingBox();
      const unreadHeading = await list.locator("[data-inbox-group=unread] .conversation-heading").boundingBox();
      const unreadLabel = await list.locator("[data-inbox-group=unread] .conversation-heading-label").boundingBox();
      expect(markRead.x).toBeGreaterThan(unreadLabel.x + unreadLabel.width - 1);
      expect(Math.abs(markRead.y + markRead.height / 2 - (unreadHeading.y + unreadHeading.height / 2))).toBeLessThan(1);
      if (!mobile) await expectOneHoverPaint(page, list);
      const working = list.locator("[data-inbox-group=working] button").first();
      await working.press("Enter");
      expect(await names.count()).toBe(5);
      expect(await groupsIn(list, "inbox-open")).toEqual(["unread", "working"]);
      expect(await groupsIn(list, "inbox-anchored")).toEqual(["idle", "done"]);
      expect(await working.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await list.locator("#group-working .conversation-working").count()).toBe(2);
      await expectIconSizes(list.locator(".conversation-icon svg:visible"), 5);
      const duration = await list.locator(".conversation-row button").first().evaluate(el => getComputedStyle(el).transitionDuration);
      // The global reduced-motion rule caps all transitions at .01ms.
      expect(parseFloat(duration) < 0.001).toBe(mobile);
      const filter = page.locator("[data-inbox-filter-open]");
      await filter.click();
      const popover = page.locator(".inbox-filter-panel");
      expect(await inboxFilterPress(page, "project").evaluate(el => document.activeElement === el)).toBe(true);
      const box = await popover.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await toggleInboxFilter(page, "project", "device/Build");
      await page.locator('[data-inbox-filter=kind]').selectOption("task");
      expect(await filter.locator(".inbox-filter-count").textContent()).toBe("2");
      expect(await popover.locator("[data-inbox-filter-count]").textContent()).toBe("1 conversation");
      expect(await page.locator("#inbox-rail").isVisible()).toBe(true);
      if (process.env.INBOX_SCREENSHOTS) {
        await page.locator("#inbox-rail").screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + width + "-filter.png", animations: "disabled" });
      }
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden" });
      expect(await filter.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await list.locator(".conversation-banner").textContent()).toContain("3 unread messages are not shown");
      await list.getByText("Clear Filters").click();
      expect(await names.count()).toBe(5);
      expect(await filter.locator(".inbox-filter-count").isVisible()).toBe(false);
      const add = page.locator("#inbox-add button");
      await add.press("Enter");
      await page.locator("#inbox-add [role=menuitem]").first().waitFor();
      await page.keyboard.press("Escape");
      expect(await add.getAttribute("aria-expanded")).toBe("false");
      if (process.env.INBOX_SCREENSHOTS) {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.activeElement.blur());
        await page.locator("#inbox-rail").screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + width + ".png", animations: "disabled" });
      }
      await list.locator('button[aria-controls="group-idle"]').press("Enter");
      const fallbacks = list.locator('#group-idle .conversation-icon [data-harness-icon="unknown"] svg.lucide-bot:visible');
      await expectIconSizes(fallbacks, 2);
    }, { width, height: 800, hasTouch: mobile });
  });
}

it("opens both real editors from + with the filtered project on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true);
    await chooseProject(page, "device/Build");
    const add = page.locator("#inbox-add button");
    for (const kind of ["agent", "task"]) {
      await add.click();
      await page.locator(`[data-inbox-create="${kind}"]`).click();
      const modal = page.locator("#inbox-create-scrim");
      await modal.locator(kind === "agent" ? "[name=agent-label]" : ".task-compose textarea").first().waitFor({ timeout: 4000 });
      expect(await modal.locator("[data-create-project]").inputValue()).toBe("device/Build");
      expect(await modal.locator(".inbox-create").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      if (kind === "agent") {
        expect(await modal.locator("[name=workspace-label]").isVisible()).toBe(false);
        expect(await modal.locator("[name=workspace]").isVisible()).toBe(false);
      }
      if (kind === "task") {
        const picker = await modal.locator("[data-create-project]").boundingBox();
        const title = await modal.locator(".task-compose-title").boundingBox();
        expect(title.y).toBeGreaterThanOrEqual(picker.y + picker.height);
        expect(await modal.locator(".composer-attach button").first().isVisible()).toBe(true);
      }
      if (process.env.INBOX_SCREENSHOTS) {
        await page.screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + kind + ".png", animations: "disabled" });
      }
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached", timeout: 4000 });
    }
  }, { width: 390, height: 800, hasTouch: true });
});

it("opens New Project from the keyboard and offers New environment with an empty cache", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true);
    await chooseProject(page, "device/Build");
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const address = kind => ({ kind, deviceId: "device", entityId: "" });
      await cache.writeCached(address("environment-support"), { list: true, create: true, createProject: true });
      await cache.writeCached(address("environments"), [{ environment_id: "build", name: "Build sources", project_ids: ["Build"] }]);
    });

    const add = page.getByRole("button", { name: "Create an agent, task, or project" });
    const menu = page.getByRole("menu", { name: "Create an agent, task, or project" });
    await add.waitFor({ timeout: 3000 });
    await add.press("ArrowDown");
    expect((await menu.getByRole("menuitem").allTextContents()).map(text => text.trim()))
      .toEqual(["New Agent", "New Task", "New Project"]);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    expect(await add.evaluate(button => button === document.activeElement)).toBe(true);

    await add.press("ArrowUp");
    const projectAction = menu.getByRole("menuitem", { name: "New Project" });
    await expect.poll(() => projectAction.evaluate(row => row === document.activeElement)).toBe(true);
    if (process.env.INBOX_SCREENSHOTS) {
      await page.screenshot({ path: process.env.INBOX_SCREENSHOTS + "/new-project-menu.png", animations: "disabled" });
    }
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "New project" });
    await dialog.waitFor({ timeout: 4000 });
    expect(await dialog.locator("[data-create-target]").count()).toBe(1);
    const existing = dialog.getByRole("button", { name: /Build sources/ });
    expect(await existing.getAttribute("aria-pressed")).toBe("false");
    await existing.press("Enter");
    expect(await existing.getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator("#inbox-create-scrim").count()).toBe(0);
    if (process.env.INBOX_SCREENSHOTS) {
      await page.screenshot({ path: process.env.INBOX_SCREENSHOTS + "/new-project-environments.png", animations: "disabled" });
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await expect.poll(() => add.evaluate(button => button === document.activeElement)).toBe(true);

    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { kind: "environments", deviceId: "device", entityId: "" }, []));
    await add.press("ArrowUp");
    await page.keyboard.press("Enter");
    await dialog.getByText("No environments yet").waitFor({ timeout: 4000 });
    await dialog.getByRole("button", { name: "New environment…" }).click();
    const createEnvironment = page.getByRole("dialog", { name: "New environment" });
    await createEnvironment.waitFor({ timeout: 4000 });
    if (process.env.INBOX_SCREENSHOTS) {
      await page.screenshot({ path: process.env.INBOX_SCREENSHOTS + "/new-project-new-environment.png", animations: "disabled" });
    }
    await createEnvironment.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => add.evaluate(button => button === document.activeElement)).toBe(true);
  }, { width: 390, height: 800, hasTouch: true });
}, 30000);

it("uses the existing project sheet from Inbox on an older device", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true);
    const add = page.getByRole("button", { name: "Create an agent, task, or project" });
    await add.click();
    await page.getByRole("menuitem", { name: "New Project" }).click();
    const sheet = page.locator("#scrim.show");
    await sheet.getByRole("button", { name: "Create project" }).waitFor({ timeout: 4000 });
    expect(await page.locator("#create-scrim, #inbox-create-scrim").count()).toBe(0);
    await sheet.getByRole("button", { name: "Cancel" }).click({ timeout: 4000 });
    await expect.poll(() => add.evaluate(button => button === document.activeElement)).toBe(true);
  }, { width: 390, height: 800, hasTouch: true });
});

it("shows Closed only when it has recent discarded tasks", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    const closed = page.locator('[data-inbox-group="closed"]');
    expect(await closed.isVisible()).toBe(false);
    await page.evaluate(async () => {
      const { tracker } = window.__layoutModules;
      const current = await tracker.readTasksRecord("device", "Build");
      const common = { project_id: "Build", watched: true, state: "open", status: "done" };
      const at = new Date().toISOString();
      await tracker.writeTasksRecord("device", "Build", tracker.tasksRecord([
        ...current.tasks,
        { ...common, id: "merged", number: 13, title: "Completed work", done_at: at },
        { ...common, id: "rejected", number: 14, title: "Discarded review", done_at: at, unread_count: 4,
          review_summary: { task_id: "rejected", mode: "pull_request", status: "rejected", version: 2 } },
      ], current.columns));
    });
    await closed.locator(".conversation-heading").waitFor({ state: "visible", timeout: 5000 });
    await closed.locator(".conversation-heading").click();
    const done = page.locator('[data-inbox-group="done"]');
    await done.locator(".conversation-heading").click();
    expect(await closed.locator(".conversation-name").allTextContents()).toEqual(["Discarded review"]);
    expect(await done.locator(".conversation-name").allTextContents()).toEqual(["Completed work"]);
    expect(await closed.locator(".conversation-icon").getAttribute("aria-label")).toBe("Task, Closed");
    expect(await closed.locator(".conversation-context").textContent()).toBe("Build · #14 · Closed");
    expect(await page.locator("#group-unread .conversation-name").count()).toBe(3);
  }, { width: 1280, height: 800 });
});

// The open chat is the one chosen in the conversation host, whatever page
// stands beside it (#1667): rows are pressed where the route used to be set.
it("holds a read chat while open and for five seconds after another is chosen", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    // Side by side, the list stays on screen beside the open chat.
    await page.locator("#inbox-rail [data-layout-menu]:visible").first().click();
    await page.getByRole("menuitemradio", { name: /^Two columns/ }).click();
    await page.locator('body[data-layout="two"]').waitFor({ state: "attached", timeout: 4000 });
    await page.clock.install();
    const unread = page.locator("#group-unread .conversation-row").filter({ hasText: "Build Bot" });
    await unread.locator(".conversation-name").click();
    await page.locator('#conversation-host[data-conversation="agent"]').waitFor({ state: "attached", timeout: 4000 });
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const key = { kind: "feed", deviceId: "device", entityId: "" };
      const record = await cache.readCached(key);
      record.value.items[0].agents[0].topic = "Check deployment";
      record.value.items[0].agents[0].unread_count = 0;
      await cache.writeCached(key, record.value);
    });
    await unread.locator(".conversation-count").waitFor({ state: "detached", timeout: 4000 });
    await page.clock.fastForward(30000);
    expect(await unread.count()).toBe(1);
    await page.locator("#group-unread .conversation-row").filter({ hasText: "Designer" }).locator(".conversation-name").click();
    expect(await page.evaluate(() => location.hash)).toBe("");
    await page.clock.fastForward(4500);
    expect(await unread.count()).toBe(1);
    await page.clock.fastForward(600);
    expect(await unread.count()).toBe(0);
    await page.locator("[data-inbox-group=idle] .conversation-heading").click();
    expect(await page.locator("#group-idle .conversation-row").filter({ hasText: "Build Bot" }).count()).toBe(1);
  }, { width: 1280, height: 800 });
});

// Seek both halves of the move together. Give the resize observer a paint
// to correct the scroll position before measuring the Working heading.
async function followDraftsMove(pill) {
  const scroll = pill.closest(".inbox-scroll");
  const heading = scroll.querySelector("[data-inbox-group=working] .conversation-heading");
  const incoming = pill.closest(".conversation-row");
  const outgoing = scroll.querySelector("#group-idle [data-exiting]");
  const moves = scroll.getAnimations({ subtree: true }).filter(({ effect }) => !pill.contains(effect.target));
  const heights = row => moves.find(({ effect }) => effect.target === row)?.effect.getKeyframes().map(frame => parseFloat(frame.height));
  const measure = async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return heading.getBoundingClientRect().top;
  };
  const motion = { count: moves.length, name: outgoing?.querySelector(".conversation-name")?.textContent,
    entering: heights(incoming), leaving: heights(outgoing) };
  document.documentElement.style.removeProperty("--motion-panel");
  for (const move of moves) {
    move.pause();
    move.currentTime = 0;
  }
  const start = await measure();
  for (const move of moves) move.currentTime = move.effect.getTiming().duration / 2;
  const middle = await measure();
  const partial = incoming.getBoundingClientRect().height;
  for (const move of moves) move.finish();
  const end = await measure();
  return { motion, start, middle, end, partial, full: incoming.getBoundingClientRect().height, settled: !outgoing?.isConnected };
}

it("keeps collapsed groups in reach, the reader's place and focus when the expanded groups overflow", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    const list = page.locator("#inbox-list");
    const scroll = list.locator(".inbox-scroll");
    const heading = id => list.locator(`[data-inbox-group=${id}] .conversation-heading`);
    await heading("working").click();
    await heading("idle").click();
    expect(await scroll.evaluate(el => el.scrollHeight > el.clientHeight + 40)).toBe(true);
    expect(await groupsIn(list, "inbox-open")).toEqual(["unread", "working", "idle"]);
    const inReach = async () => {
      const [done, frame] = [await heading("done").boundingBox(), await scroll.boundingBox()];
      return Math.abs(done.y + done.height - (frame.y + frame.height));
    };
    expect(await inReach()).toBeLessThan(1);
    // Keep the pointer off the rows. Scrolling under it triggers hover
    // transitions unrelated to the cache update this assertion measures.
    await page.mouse.move(0, 0);
    await scroll.evaluate(el => {
      el.scrollTop = el.querySelector("[data-inbox-group=working]").offsetTop;
      for (const animation of el.getAnimations({ subtree: true })) animation.finish();
    });
    expect(await inReach()).toBeLessThan(1);
    const before = await heading("working").boundingBox();
    await page.evaluate(async () => {
      // Keep the move available to seek even if the cache poll takes longer than 190 ms.
      document.documentElement.style.setProperty("--motion-panel", "10s");
      const { cache } = window.__layoutModules;
      const key = { kind: "feed", deviceId: "device", entityId: "" };
      const record = await cache.readCached(key);
      record.value.items[0].agents[2].unread_count = 5;
      await cache.writeCached(key, record.value);
    });
    const pill = list.locator("#group-unread .conversation-row").filter({ hasText: "Drafts" }).locator("attention-pill");
    await expect.poll(() => pill.textContent(), { timeout: 4000 }).toBe("5");
    const { motion, start, middle, end, partial, full, settled } = await pill.evaluate(followDraftsMove);
    expect(motion).toEqual({ count: 2, name: "Drafts", entering: [0, full], leaving: [full, 0] });
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(full);
    expect(Math.abs(start - before.y)).toBeLessThan(1);
    expect(Math.abs(middle - before.y)).toBeLessThan(1);
    expect(Math.abs(end - before.y)).toBeLessThan(1);
    expect(settled).toBe(true);
    await heading("idle").focus();
    await page.keyboard.press("ArrowUp");
    expect(await list.locator("#group-working .conversation-row button[data-conversation-key]").last().evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await groupsIn(list, "inbox-anchored")).toEqual(["idle", "done"]);
    expect(await heading("idle").evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press("End");
    expect(await heading("done").evaluate(el => document.activeElement === el)).toBe(true);
    // Short enough that a row joining Unread can be scrolled past in full: a
    // taller list reaches the end of its scroll first.
  }, { width: 1280, height: 372 });
});

it("keeps many folded projects and the last project's actions reachable on a phone", async () => {
  const extra = Array.from({ length: 12 }, (_, index) => `Project ${index + 1}`);
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true, extra);
    await groupInboxBy(page, "projects");
    const headings = page.locator("#inbox-list .conversation-heading");
    await expect.poll(() => headings.count()).toBe(14);
    for (const heading of (await headings.all()).slice(1)) await heading.click();
    const list = page.locator("#inbox-list");
    expect(await groupsIn(list, "inbox-open")).toEqual(
      ["Build", "Notes", ...extra].map(id => `project:device/${id}`),
    );
    expect(await groupsIn(list, "inbox-anchored")).toEqual([]);
    const last = projectGroup(page, "device/Project 12");
    await revealActions(page, last.locator(".conversation-heading"), { hasTouch: true });
    expect(await actionsAreReachable(last)).toBe(true);
    await headings.first().scrollIntoViewIfNeeded();
    expect(await headings.first().getAttribute("aria-expanded")).toBe("true");
  }, { width: 320, height: 620, hasTouch: true });
});

const LONG_PROJECT = "Customer relationship management platform migration";

const headingGeometry = group => group.evaluate(node => {
  const box = selector => node.querySelector(selector).getBoundingClientRect().toJSON();
  return { heading: box(".conversation-heading"), name: box(".conversation-heading b"), chevron: box(".conversation-heading-label > svg") };
});

// A project's heading starts with its name (#639), where a status heading's
// starts, and a long one gives way to the chevron.
it.each([1280, 390, 320])("starts each project's heading with its name at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, [LONG_PROJECT]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const status = await headingGeometry(page.locator("[data-inbox-group=idle]"));
    await groupInboxBy(page, "projects");
    for (const name of ["Build", "Notes", LONG_PROJECT]) {
      const group = projectGroup(page, `device/${name}`);
      const heading = group.locator(".conversation-heading");
      expect(await heading.locator(".identity-badge").count()).toBe(0);
      for (const expanded of ["true", "false"]) {
        expect(await heading.getAttribute("aria-expanded")).toBe(expanded);
        const at = await headingGeometry(group);
        expect(at.name.left).toBeCloseTo(status.name.left, 0);
        expect(at.chevron.left - at.name.right).toBeCloseTo(6, 0);
        expect(at.chevron.right).toBeLessThanOrEqual(at.heading.right);
        expect(at.heading.height).toBeCloseTo(status.heading.height, 0);
        await heading.locator("b").click();
      }
      expect(await heading.getAttribute("aria-expanded")).toBe("true");
    }
  }, { width, height: 800, hasTouch: mobile });
}, 30_000);

async function writeBuildChatUnread(page, unread) {
  await page.evaluate(async (unread) => {
    const { cache } = window.__layoutModules;
    const address = { kind: "feed", deviceId: "device", entityId: "" };
    const { value: board } = await cache.readCached(address);
    const build = board.items.find(item => item.project_id === "Build");
    build.agents[0].unread_count = unread;
    await cache.writeCached(address, board);
  }, unread);
}

async function writeBuildTaskUnread(page, unread, status = "ready") {
  await page.evaluate(async ({ unread, status }) => {
    const { tracker } = window.__layoutModules;
    const current = await tracker.readTasksRecord("device", "Build");
    const task = { ...current.tasks[0], status, unread_count: unread, updated_at: new Date().toISOString() };
    if (status === "done") task.done_at = task.updated_at;
    await tracker.writeTasksRecord("device", "Build", tracker.tasksRecord([task], current.columns));
  }, { unread, status });
}

it.each([1280, 320])("counts what a folded project has unread at its end, and nothing while it is open, at %spx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await groupInboxBy(page, "projects");
    const project = projectGroup(page, "device/Build");
    const heading = project.locator(".conversation-heading");
    const bubble = heading.locator(".conversation-heading-bubble");
    const label = () => project.evaluate(node => [".conversation-heading b", ".conversation-heading-label > svg"].map(selector => {
      const { x, y, width, height } = node.querySelector(selector).getBoundingClientRect();
      return [x, y, width, height];
    }));
    const expectUnread = async (unread) => {
      await expect.poll(() => bubble.textContent()).toBe(unread ? String(unread) : "");
      expect(await bubble.isVisible()).toBe(Boolean(unread));
      const [, waiting] = (await heading.getAttribute("aria-label")).match(/^Build, \d+ conversations?(?:, (\d+) unread.*)?$/);
      expect(waiting).toBe(unread ? String(unread) : undefined);
    };
    await heading.click();
    await expectUnread(4);
    const withBubble = await label();
    const inView = await bubble.evaluate(node => {
      const box = node.getBoundingClientRect();
      const scroller = node.closest(".inbox-scroll").getBoundingClientRect();
      return box.left >= scroller.left && box.right <= scroller.right && box.top >= scroller.top && box.bottom <= scroller.bottom;
    });
    expect(inView).toBe(true);

    await heading.click();
    await expectUnread(0);
    await heading.click();
    await expectUnread(4);
    await writeBuildChatUnread(page, 0);
    await writeBuildTaskUnread(page, 0);
    await expectUnread(0);
    expect(await label()).toEqual(withBubble);
    await writeBuildChatUnread(page, 5);
    await expectUnread(5);
    await writeBuildChatUnread(page, 0);
    await expectUnread(0);
    await writeBuildTaskUnread(page, 6);
    await expectUnread(6);
    // A Done task leaves its project group (#201), taking its unread activity with it.
    await writeBuildTaskUnread(page, 6, "done");
    await expectUnread(0);
  }, { width, height: 620, hasTouch: mobile });
}, 30_000);

const finishedKey = key => key.endsWith(',"done"]') || key.endsWith(',"closed"]');

it("shows the same agents and active tasks in both groupings without workspace or capture rows", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    await page.evaluate(async () => {
      const { cache, tracker } = window.__layoutModules;
      const address = kind => ({ kind, deviceId: "device", entityId: "" });
      const feed = (await cache.readCached(address("feed"))).value;
      const workspace = (id, name) => ({
        id, name, status: "ready", project_id: "Build", projectKey: "device/Build", deviceId: "device",
      });
      const workspaces = [workspace("shared", "Shared checkout"), workspace("empty", "Empty checkout")];
      feed.items.push(
        { kind: "workspace", entity_id: "shared", project_id: "Build", projectKey: "device/Build", deviceId: "device",
          agents: [
            { id: "api", name: "API agent", watched: true, unread_count: 2 },
            { id: "web", name: "Web agent", watched: true },
          ] },
        { kind: "capture", capture_id: "queued", title: "Queued capture", project_id: "Build",
          projectKey: "device/Build", deviceId: "device", state: "routing", unread_count: 30 },
      );
      const pending = [{ entity_id: "new-checkout", title: "Creating checkout", branch: "build/pending",
        project_id: "Build", projectKey: "device/Build", deviceId: "device", state: "creating", pending_seconds: 1 }];
      await cache.writeCached(address("feed"), { ...feed, workspaces, pending });
      await cache.writeCached(address("workspaces"), workspaces);
      const current = await tracker.readTasksRecord("device", "Build");
      const task = (id, title, hours, status) => ({
        id, title, status, number: current.tasks.length + hours, project_id: "Build", watched: true,
        state: status === "closed" ? "closed" : "open",
        [status === "closed" ? "closed_at" : "done_at"]: new Date(Date.now() - hours * 3600_000).toISOString(),
      });
      await tracker.writeTasksRecord("device", "Build", tracker.tasksRecord([
        ...current.tasks, task("done", "Recently done", 1, "done"), task("closed", "Recently closed", 2, "closed"),
        task("expired", "Expired task", 73, "done"),
      ], current.columns));
    });

    await page.clock.install();
    const list = page.locator("#inbox-list");
    await list.getByText("API agent", { exact: true }).waitFor();
    await list.locator("[data-inbox-group=closed]").waitFor();
    for (const id of ["working", "idle", "done", "closed"]) {
      await list.locator(`[data-inbox-group=${id}] .conversation-heading`).click();
    }
    const rows = list.locator(".conversation-row");
    const keys = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.key).sort());
    const save = async (name) => {
      if (!process.env.INBOX_SCREENSHOTS) return;
      await page.mouse.move(0, 0);
      await list.locator(".inbox-scroll").evaluate(node => { node.scrollTop = 0; });
      await page.locator("#inbox-rail").screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + name + ".png" });
    };
    const choose = {
      kind: (value) => page.locator("[data-inbox-filter=kind]").selectOption(value),
      project: (value) => value ? toggleInboxFilter(page, "project", value) : clearInboxFilter(page, "project"),
      device: (value) => value ? toggleInboxFilter(page, "device", value) : clearInboxFilter(page, "device"),
    };
    const compare = async (filters = {}, capture = false) => {
      await openInboxFilters(page);
      for (const [name, value] of Object.entries(filters)) await choose[name](value);
      const count = page.locator("[data-inbox-filter-count]");
      const statusCount = await count.textContent();
      await closeInboxFilters(page);
      const status = await keys();
      expect(parseInt(statusCount, 10)).toBe(status.length);
      expect(await page.locator("#inbox-open .inbox-open-count").textContent()).toBe("8");
      expect(await list.locator(".inbox-entry").count()).toBe(0);
      if (capture) await save("inbox-status");

      // Grouped by project, only active tasks stay (#201): agents and open tasks match.
      const active = status.filter(key => !finishedKey(key));
      await groupInboxBy(page, "projects");
      await openInboxFilters(page);
      await expect.poll(async () => parseInt(await count.textContent(), 10)).toBe(active.length);
      await closeInboxFilters(page);
      expect(await keys()).toEqual(active);
      expect(await page.locator("#inbox-open .inbox-open-count").textContent()).toBe("8");
      expect(await list.locator(".inbox-entry").count()).toBe(0);
      if (capture) await save("inbox-project");

      await groupInboxBy(page, "inbox");
      return status;
    };

    const names = await rows.locator(".conversation-name").allTextContents();
    expect(names).toEqual(expect.arrayContaining([
      "API agent", "Web agent", expect.stringContaining("Fix inbox ordering"), "Recently done", "Recently closed",
    ]));
    expect(names).not.toContain("Expired task");
    const initial = await compare({}, true);
    await compare({ device: "device" });
    await compare({ project: "device/Build" });
    await compare({ kind: "chat" });
    await compare({ kind: "task" });
    await compare({ kind: "", project: "", device: "" });

    await page.clock.fastForward(72 * 3600_000);
    const afterCutoff = await compare();
    expect(afterCutoff).toEqual(initial.filter(key => !finishedKey(key)));
  }, { width: 1280, height: 1080 });
}, 30000);
