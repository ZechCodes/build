import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  clearInboxFilter, closeInboxFilters, groupInboxBy, openInboxFilters, projectGroup, toggleInboxFilter,
} from "./inboxGrouping.mjs";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  rail: "src/core/inboxShell.js", theme: "src/core/theme.js", tracker: "src/core/trackerCache.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); });
afterAll(() => session?.close());

async function mount(page, basePath, mobile, extraProjects = []) {
  await page.emulateMedia({ reducedMotion: mobile ? "reduce" : "no-preference" });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ mobile, extraProjects }) => {
    const { app, cache, feed, rail, theme, tracker } = window.__layoutModules;
    const deviceId = "device";
    const address = kind => ({ kind, deviceId, entityId: "" });
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "Laptop" }],
      deviceFilter: null, selectedDeviceId: deviceId });
    theme.applyTheme(mobile ? "dark" : "light");
    const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
    const projects = ["Build", "Notes", ...extraProjects].map(id => ({ id, name: id, project_id: id,
      projectKey: deviceId + "/" + id, deviceId, entity_id: "run-" + id }));
    const items = projects.map((project, i) => ({ kind: "branch", project_id: project.id,
      deviceId, projectKey: project.projectKey, run_id: project.entity_id,
      agents: [
        { id: "a" + i, watched: true, unread_count: i + 1, provider: i ? "claude_adk" : "codex_app_server",
          name: i ? "Designer" : null, project_role: "coordinator",
          topic: i ? "Design review" : "Ship dev changes", last_message_at: ago(8 + i) },
        { id: "w" + i, watched: true, working: true, provider: i ? "pi" : "opencode",
          name: i ? "Timeline" : "File previews", last_message_at: ago(24) },
        { id: "i" + i, watched: true, name: "Drafts", last_message_at: ago(31) },
      ] }));
    await cache.writeCached(address("feed"), { items, runs: [], projects, workspaces: [] });
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), []);
    const task = { id: "test", number: 12, title: "Fix inbox ordering on devices with long project names",
      project_id: "Build", state: "open", status: "ready", watched: true,
      unread_count: 3, created_at: ago(50), updated_at: ago(2), last_comment_at: ago(2) };
    await tracker.writeTasksRecord(deviceId, "Build", tracker.tasksRecord([task], []));
    await rail.initInboxRail();
    await feed.startFeed();
  }, { mobile, extraProjects });
  // A phone is too narrow to dock the inbox: it floats, closed until its
  // button is pressed (#1667).
  if (mobile) await page.locator("#inbox-open").click();
  await page.locator(".conversation-row").nth(2).waitFor({ state: "visible", timeout: 5000 });
}

const groupsIn = (list, stack) => list.locator(`.${stack} > [data-inbox-group]:not([hidden])`)
  .evaluateAll(nodes => nodes.map(node => node.dataset.inboxGroup));

// The shared pointer feedback paints a light inset shadow over buttons; inbox surfaces paint their own shade instead.
async function expectOneHoverPaint(page, list) {
  for (const selector of ["#group-unread .conversation-row button", "[data-inbox-group=unread] .conversation-heading",
    "[data-inbox-mark-read]"]) {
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
  const count = await group.locator(".conversation-group-count").boundingBox();
  const points = [bar.x + 2, bar.x + bar.width / 2, count.x + count.width / 2, bar.x + bar.width - 2];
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
    const tools = projectGroup(page, "device/Build").locator("[data-project-tools]");
    const heading = projectGroup(page, "device/Build").locator(".conversation-heading");
    const before = await heading.getAttribute("aria-expanded");
    await tools.click();
    expect(await tools.getAttribute("aria-expanded")).toBe("true");
    expect(await heading.getAttribute("aria-expanded")).toBe(before);
  }, { width, height: 800, hasTouch: mobile });
}, 30_000);

/** Where every row and heading of the list sits, to see that nothing moves. */
const listLayout = list => list.evaluate(node => [...node.querySelectorAll(".conversation-heading, .conversation-row")]
  .map(el => el.getBoundingClientRect().toJSON()));

// The ⋯ on a project heading opens its actions as a menu over the list (#204):
// the rows stay where they are, the section stays folded or open, and the
// menu stays on screen beside its button.
it.each([1280, 390, 320])("opens a project's actions as a menu over the list at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, ["Docs", "Infra", "Mobile", "Website"]);
    await groupInboxBy(page, "projects");
    const list = page.locator("#inbox-list");
    const build = projectGroup(page, "device/Build");
    const tools = build.locator("[data-project-tools]");
    const heading = build.locator(".conversation-heading");
    const menu = page.locator(".inbox-project-menu");
    const press = target => mobile ? target.tap() : target.click();
    await heading.waitFor();
    const folded = await heading.getAttribute("aria-expanded");
    const before = await listLayout(list);

    await press(tools);
    await menu.waitFor();
    expect(await tools.getAttribute("aria-expanded")).toBe("true");
    expect(await heading.getAttribute("aria-expanded")).toBe(folded);
    expect(await listLayout(list)).toEqual(before);
    expect(await menu.getByRole("menuitem").allTextContents()).toEqual(["Open Workspaces", "Chat", "New workspace", "Hide"]);
    const button = await tools.boundingBox();
    const box = await menu.boundingBox();
    const items = await menu.getByRole("menuitem").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    expect(items.every((item, index) => !index || item.top >= items[index - 1].bottom)).toBe(true);
    expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(width - 8);
    expect(Math.abs(box.x + box.width - (button.x + button.width))).toBeLessThanOrEqual(Math.max(0, box.x + box.width - (width - 8)) + 1);
    const captures = process.env.INBOX_PROJECT_MENU_SCREENSHOTS;
    if (captures) await page.screenshot({ path: `${captures}/project-menu-${width}.png` });

    await press(page.locator("#inbox-header .inbox-title"));
    expect(await menu.count()).toBe(0);
    expect(await tools.getAttribute("aria-expanded")).toBe("false");

    await press(tools);
    await menu.waitFor();
    const scroller = list.locator(".inbox-scroll");
    expect(await scroller.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
    await scroller.evaluate(node => { node.scrollTop += 40; });
    await expect.poll(() => menu.count()).toBe(0);
    expect(await tools.getAttribute("aria-expanded")).toBe("false");

    const last = projectGroup(page, "device/Website");
    const lastTools = last.locator("[data-project-tools]");
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await last.locator(".conversation-heading").evaluate(node => node.scrollIntoView({ block: "end" }));
    const bottom = await lastTools.boundingBox();
    const viewportHeight = await page.evaluate(() => innerHeight);
    const room = viewportHeight - (bottom.y + bottom.height);
    await press(lastTools);
    await menu.waitFor();
    const above = await menu.boundingBox();
    expect(above.y).toBeGreaterThanOrEqual(8);
    expect(above.y + above.height).toBeLessThanOrEqual(viewportHeight - 8);
    if (room < above.height + 4) expect(above.y + above.height).toBeLessThanOrEqual(bottom.y);
    if (captures) await page.screenshot({ path: `${captures}/project-menu-${width}-bottom.png` });

    await press(menu.getByRole("menuitem", { name: "Hide" }));
    expect(await menu.count()).toBe(0);
    await last.waitFor({ state: "detached" });
    expect(await build.count()).toBe(1);
  }, { width, height: mobile ? 640 : 720, hasTouch: mobile });
}, 30_000);

// Focusing an off-screen ⋯ scrolls it into view, and that scroll's event lands
// after a prompt Enter has opened the menu (#206).
it.each([1280, 390])("keeps a menu opened as its button scrolls into view at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, Array.from({ length: 16 }, (_, index) => `Extra ${index}`));
    await groupInboxBy(page, "projects");
    const scroller = page.locator("#inbox-list .inbox-scroll");
    const tools = projectGroup(page, "device/Extra 15").locator("[data-project-tools]");
    const menu = page.locator(".inbox-project-menu");
    await tools.waitFor({ state: "attached" });
    await scroller.evaluate(node => { node.scrollTop = 0; });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

    const late = await tools.evaluate(async (button) => {
      const list = button.closest(".inbox-scroll");
      const from = list.scrollTop;
      let openAtScroll = null;
      const seen = new Promise(done => list.addEventListener("scroll", () => {
        openAtScroll = Boolean(document.querySelector(".inbox-project-menu"));
        done();
      }, { once: true }));
      button.focus();
      button.click();
      const opened = Boolean(document.querySelector(".inbox-project-menu"));
      await seen;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return { scrolled: list.scrollTop !== from, opened, openAtScroll };
    });
    expect(late).toEqual({ scrolled: true, opened: true, openAtScroll: true });
    expect(await menu.count()).toBe(1);
    expect(await tools.getAttribute("aria-expanded")).toBe("true");

    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement.dataset.action)).toBe("chat");
    await page.keyboard.press("Escape");
    expect(await menu.count()).toBe(0);
    expect(await tools.evaluate(button => button === document.activeElement)).toBe(true);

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

async function expectIconSizes(icons, count) {
  const sizes = await icons.evaluateAll(nodes => nodes.map(node => {
    const { width, height } = node.getBoundingClientRect();
    return [width, height];
  }));
  expect(sizes).toEqual(Array.from({ length: count }, () => [15, 15]));
}

it.each([1280, 390, 320])("shares the list header and keeps its controls usable at %spx", async (width) => {
  const mobile = width < 900;
  const controlGap = width <= 350 ? 2 : 4;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile);
    const head = page.locator("#inbox-header");
    const search = head.locator("[data-inbox-search]");
    const add = head.locator("#inbox-add button");
    const filter = head.locator("[data-inbox-filter-open]");
    const list = page.locator("#inbox-list");
    const rail = page.locator("#inbox-rail");
    const grouping = head.getByRole("combobox", { name: "Group by" });
    const build = list.locator('[data-inbox-group="project:device/Build"]');
    expect(await page.locator(".inbox-foot #nav-account").isVisible()).toBe(true);
    expect(await head.evaluate((node) => ({
      standaloneViews: node.querySelectorAll("[data-inbox-view]").length,
      title: node.querySelector(".inbox-title").textContent,
      searchShortcut: node.querySelector("[data-inbox-search]").getAttribute("aria-keyshortcuts"),
    }))).toEqual({ standaloneViews: 0, title: "Inbox", searchShortcut: "Control+K Meta+K" });
    await expect.poll(() => head.evaluate(node => {
      const controls = [...node.querySelectorAll(".inbox-title, button")].filter(el => el.getBoundingClientRect().width);
      const boxes = controls.map(el => el.getBoundingClientRect());
      return boxes.every((box, index) => box.right <= (boxes[index + 1]?.left ?? node.getBoundingClientRect().right));
    })).toBe(true);
    await expectHeaderSpacing(head, controlGap);
    const captures = process.env.SHARED_HEADER_SCREENSHOTS;
    if (captures) await rail.screenshot({ path: `${captures}/${width}-status.png` });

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
    expect(await grouping.evaluate((select) => ({
      focused: select === document.activeElement,
      value: select.value,
      choices: [...select.options].map((option) => option.textContent),
    }))).toEqual({ focused: true, value: "inbox", choices: ["Project Grouped", "Status Grouped"] });
    if (captures) await rail.screenshot({ path: `${captures}/${width}-grouping.png` });

    await grouping.focus();
    await grouping.selectOption("projects");
    await expect.poll(() => list.getAttribute("data-view")).toBe("projects");
    await build.locator(".conversation-heading").waitFor({ timeout: 5000 });
    expect(await grouping.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await head.evaluate((node) => ({
      title: node.querySelector(".inbox-title").textContent,
      filterLabel: node.querySelector("[data-inbox-filter-open]").getAttribute("aria-label"),
    }))).toEqual({ title: "Inbox", filterLabel: "Filter inbox" });
    await dialog.getByRole("button", { name: "Reset" }).click();
    expect(await dialog.locator("[data-inbox-filter-count]").textContent()).toBe("7 conversations");
    expect(await grouping.inputValue()).toBe("projects");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await filter.evaluate(el => el === document.activeElement)).toBe(true);
    await expectHeaderSpacing(head, controlGap);
    if (captures) await rail.screenshot({ path: `${captures}/${width}-project.png` });
    const tools = build.locator("[data-project-tools]");
    const actions = page.locator(".inbox-project-menu").getByRole("menuitem");
    await tools.press("Enter");
    expect(await tools.getAttribute("aria-expanded")).toBe("true");
    expect(await actions.allTextContents()).toEqual(["Open Workspaces", "Chat", "New workspace", "Hide"]);
    for (const action of await actions.all()) {
      expect(await action.evaluate((item) => {
        const box = item.getBoundingClientRect();
        return {
          focused: item === document.activeElement,
          visible: box.width > 0 && box.height > 0 && getComputedStyle(item).visibility === "visible",
          insideViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
        };
      })).toEqual({ focused: true, visible: true, insideViewport: true });
      await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Escape");
    expect(await actions.count()).toBe(0);
    expect(await tools.getAttribute("aria-expanded")).toBe("false");
    expect(await tools.evaluate(el => el === document.activeElement)).toBe(true);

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
    // The close animation restores focus to Add. Finish it before sending
    // Space to Filter so that the key release lands on the same button.
    await create.waitFor({ state: "detached" });
    expect(await add.evaluate(el => el === document.activeElement)).toBe(true);
    await filter.press("Space");
    await grouping.selectOption("inbox");
    await expect.poll(() => list.getAttribute("data-view")).toBe("inbox");
    await page.keyboard.press("Escape");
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
      expect(await names.allTextContents()).toEqual([expect.stringContaining("Fix inbox ordering"), "Project Agent", "Designer"]);
      expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const background = el => getComputedStyle(el).backgroundColor;
      expect(await list.locator(".inbox-anchored").evaluate(background))
        .toBe(await page.locator("#inbox-rail").evaluate(background));
      const unreadIcons = list.locator("#group-unread .conversation-icon");
      expect(await unreadIcons.nth(0).locator("svg.lucide-square-check").isVisible()).toBe(true);
      expect(await unreadIcons.nth(1).locator('[data-harness-icon="codex_app_server"] svg').isVisible()).toBe(true);
      expect(await unreadIcons.nth(2).locator('[data-harness-icon="claude_adk"] svg').isVisible()).toBe(true);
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
      expect(await page.locator('[data-inbox-group-by]').evaluate(el => document.activeElement === el)).toBe(true);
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
      const fallbacks = list.locator('#group-idle .conversation-icon [data-harness-icon="unknown"] svg.lucide-circle-dot:visible');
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
    const unread = page.locator("#group-unread .conversation-row").filter({ hasText: "Project Agent" });
    await unread.locator("button").first().click();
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
    await page.locator("#group-unread .conversation-row").filter({ hasText: "Designer" }).locator("button").first().click();
    expect(await page.evaluate(() => location.hash)).toBe("");
    await page.clock.fastForward(4500);
    expect(await unread.count()).toBe(1);
    await page.clock.fastForward(600);
    expect(await unread.count()).toBe(0);
    await page.locator("[data-inbox-group=idle] .conversation-heading").click();
    expect(await page.locator("#group-idle .conversation-row").filter({ hasText: "Project Agent" }).count()).toBe(1);
  }, { width: 1280, height: 800 });
});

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
      const { cache } = window.__layoutModules;
      const key = { kind: "feed", deviceId: "device", entityId: "" };
      const record = await cache.readCached(key);
      record.value.items[0].agents[2].unread_count = 5;
      await cache.writeCached(key, record.value);
    });
    await list.locator("#group-unread .conversation-row").nth(3).waitFor({ state: "attached", timeout: 4000 });
    const after = await heading("working").boundingBox();
    expect(Math.abs(after.y - before.y)).toBeLessThan(1);
    expect(await scroll.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
    await heading("idle").focus();
    await page.keyboard.press("ArrowUp");
    expect(await list.locator("#group-working .conversation-row button[data-conversation-key]").last().evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await groupsIn(list, "inbox-anchored")).toEqual(["idle", "done"]);
    expect(await heading("idle").evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press("End");
    expect(await heading("done").evaluate(el => document.activeElement === el)).toBe(true);
  }, { width: 1280, height: 420 });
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
    const tools = list.getByRole("button", { name: "Actions for Project 12", exact: true });
    await tools.press("Space");
    const menu = page.getByRole("menu", { name: "Project actions" });
    const action = menu.getByRole("menuitem", { name: "Open Workspaces", exact: true });
    expect(await action.evaluate(node => node === document.activeElement)).toBe(true);
    const box = await menu.boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(620);
    await page.keyboard.press("Escape");
    expect(await tools.evaluate(node => node === document.activeElement)).toBe(true);
    await headings.first().scrollIntoViewIfNeeded();
    expect(await headings.first().getAttribute("aria-expanded")).toBe("true");
  }, { width: 320, height: 620, hasTouch: true });
});

const LONG_PROJECT = "Customer relationship management platform migration";

const headingGeometry = group => group.evaluate(node => {
  const box = selector => node.querySelector(selector).getBoundingClientRect().toJSON();
  return { heading: box(".conversation-heading"), tile: box(".conversation-heading .identity-badge"), name: box(".conversation-heading b"),
    chevron: box(".conversation-heading-label > svg"), tools: box("[data-project-tools]") };
});

// The project header's tile sits before each project's name (#247), upright
// and whole whether the group is open or shut, and a press on it folds.
it.each([1280, 390, 320])("shows each project's tile before its name at %ipx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile, [LONG_PROJECT]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const statusHeight = (await page.locator("[data-inbox-group=idle] .conversation-heading").boundingBox()).height;
    expect(await page.locator(".conversation-heading .identity-badge").count()).toBe(0);
    await groupInboxBy(page, "projects");
    const hues = new Set();
    for (const name of ["Build", "Notes", LONG_PROJECT]) {
      const group = projectGroup(page, `device/${name}`);
      const heading = group.locator(".conversation-heading");
      const tile = heading.locator(".identity-badge");
      hues.add(await tile.locator("rect").evaluate(node => getComputedStyle(node).fill));
      expect(await tile.locator("[data-glyph]").getAttribute("data-glyph")).toBe(name.slice(0, 2).toUpperCase());
      for (const expanded of ["true", "false"]) {
        expect(await heading.getAttribute("aria-expanded")).toBe(expanded);
        expect(await tile.evaluate(node => getComputedStyle(node).transform)).toBe("none");
        const at = await headingGeometry(group);
        expect([at.tile.width, at.tile.height]).toEqual([16, 16]);
        expect(at.name.left - at.tile.right).toBeCloseTo(6, 0);
        expect(Math.abs(at.tile.top + at.tile.bottom - at.name.top - at.name.bottom) / 2).toBeLessThanOrEqual(1);
        expect(at.chevron.left).toBeGreaterThanOrEqual(at.name.right);
        expect(at.chevron.right).toBeLessThanOrEqual(at.tools.left);
        expect(at.heading.height).toBeCloseTo(statusHeight, 0);
        await tile.click();
      }
      expect(await heading.getAttribute("aria-expanded")).toBe("true");
    }
    expect(hues.size).toBeGreaterThan(1);
    const long = projectGroup(page, `device/${LONG_PROJECT}`);
    await long.locator(".conversation-heading").click();
    if (process.env.INBOX_SCREENSHOTS) {
      await page.mouse.move(0, 0);
      await page.locator("#inbox-rail").screenshot({ path: `${process.env.INBOX_SCREENSHOTS}/project-tiles-${width}.png` });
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

it.each([1280, 320])("shows unnumbered unread activity in the collapsed project margin at %spx", async (width) => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, mobile);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await groupInboxBy(page, "projects");
    const project = projectGroup(page, "device/Build");
    const heading = project.locator(".conversation-heading");
    const dot = heading.locator(".conversation-project-unread");
    const count = project.locator(".conversation-group-count");
    const controls = () => project.evaluate(node => [
      ".conversation-heading b", ".conversation-heading-label > svg", "[data-project-tools]", ".conversation-group-count",
    ].map(selector => {
      const { x, y, width, height } = node.querySelector(selector).getBoundingClientRect();
      return [x, y, width, height];
    }));
    const expectDot = async (visible, conversations = 4) => {
      await expect.poll(() => dot.isVisible()).toBe(visible);
      const label = await heading.getAttribute("aria-label");
      expect(label).toBe(`Build, ${conversations} conversations${visible ? ", unread activity" : ""}`);
      expect(await count.textContent()).toBe(String(conversations));
    };
    await heading.click();
    await expectDot(true);
    expect(await dot.textContent()).toBe("");
    const withDot = await controls();
    const geometry = await dot.evaluate(node => {
      const box = node.getBoundingClientRect();
      const label = node.parentElement.querySelector(".conversation-project-tile").getBoundingClientRect();
      const scroller = node.closest(".inbox-scroll").getBoundingClientRect();
      return { width: box.width, height: box.height, gap: label.left - box.right,
        centerOffset: Math.abs((box.top + box.bottom - label.top - label.bottom) / 2),
        visible: box.left >= scroller.left && box.right <= scroller.right
          && box.top >= scroller.top && box.bottom <= scroller.bottom,
        usesUnreadColor: getComputedStyle(node).backgroundColor === getComputedStyle(node).color };
    });
    expect(geometry).toEqual({ width: 6, height: 6, gap: 4, centerOffset: 0, visible: true, usesUnreadColor: true });
    if (process.env.INBOX_SCREENSHOTS) {
      await page.mouse.move(0, 0);
      await page.locator("#inbox-rail").screenshot({ path: `${process.env.INBOX_SCREENSHOTS}/collapsed-project-unread-${width}.png` });
    }

    await heading.click();
    await expectDot(false);
    await heading.click();
    await expectDot(true);
    await writeBuildChatUnread(page, 0);
    await writeBuildTaskUnread(page, 0);
    await expectDot(false);
    expect(await controls()).toEqual(withDot);
    await writeBuildChatUnread(page, 5);
    await expectDot(true);
    await writeBuildChatUnread(page, 0);
    await expectDot(false);
    await writeBuildTaskUnread(page, 6);
    await expectDot(true);
    // A Done task leaves its project group (#201), taking its unread activity with it.
    await writeBuildTaskUnread(page, 6, "done");
    await expectDot(false, 3);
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
      expect(await page.locator("#inbox-open").getAttribute("data-attention-count")).toBe("8");
      expect(await list.locator(".inbox-entry").count()).toBe(0);
      if (capture) await save("inbox-status");

      // Grouped by project, only active tasks stay (#201): agents and open tasks match.
      const active = status.filter(key => !finishedKey(key));
      await openInboxFilters(page);
      await page.getByRole("combobox", { name: "Group by" }).selectOption("projects");
      await expect.poll(async () => parseInt(await count.textContent(), 10)).toBe(active.length);
      await closeInboxFilters(page);
      expect(await keys()).toEqual(active);
      expect(await page.locator("#inbox-open").getAttribute("data-attention-count")).toBe("8");
      expect(await list.locator(".inbox-entry").count()).toBe(0);
      if (capture) await save("inbox-project");

      await openInboxFilters(page);
      await page.getByRole("combobox", { name: "Group by" }).selectOption("inbox");
      await closeInboxFilters(page);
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
