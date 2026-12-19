import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountReclaimStatusDot, mountStatusDotInbox, mountWaitingStatusDotInbox, statusDotModuleGroups } from "./inboxStatusDotSeed.mjs";

const { withPage: withLayoutPage } = await useLayoutSession([], statusDotModuleGroups);

async function rowLayout(row) {
  return row.evaluate((element) => {
    const dot = element.querySelector(".inbox-status-dot");
    const rect = (node) => {
      const box = node.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    };
    const css = dot && getComputedStyle(dot);
    const actions = element.querySelector(".inbox-actions");
    const row = rect(element);
    const name = rect(element.querySelector(".stitle"));
    return {
      key: element.dataset.key, row, name, leftIcons: element.querySelectorAll(":scope > .sdot").length,
      counters: element.querySelectorAll(".inbox-unread").length,
      dot: dot && { ...rect(dot), background: css.backgroundColor, animation: css.animationName,
        opacity: css.opacity, green: getComputedStyle(element).getPropertyValue("--green").trim(),
        running: dot.classList.contains("inbox-status-running"), unread: dot.classList.contains("inbox-status-unread") },
      actionsOpacity: actions && getComputedStyle(actions).opacity,
      controls: [...(actions?.querySelectorAll(":scope > button") || [])].map((button) => ({
        ...rect(button), opacity: getComputedStyle(button).opacity, visibility: getComputedStyle(button).visibility,
      })),
    };
  });
}

async function expectWorkspaceActionsFit(row) {
  const layout = await row.evaluate(element => {
    const bounds = node => node.getBoundingClientRect().toJSON();
    const [done, reclaim] = [...element.querySelectorAll(".project-workspace-actions > button")].map(bounds);
    const { left, right, top, bottom } = bounds(element);
    return {
      done, reclaim, row: { left, right, top, bottom },
      scrolls: element.scrollWidth > element.clientWidth,
    };
  });
  expect(layout.scrolls).toBe(false);
  expect(layout.done.right).toBeLessThanOrEqual(layout.reclaim.left);
  for (const button of [layout.done, layout.reclaim]) {
    expect(button.left).toBeGreaterThanOrEqual(layout.row.left);
    expect(button.right).toBeLessThanOrEqual(layout.row.right);
    expect(button.top).toBeGreaterThanOrEqual(layout.row.top);
    expect(button.bottom).toBeLessThanOrEqual(layout.row.bottom);
  }
}

async function expectWorkspaceTitleFits(row) {
  const title = await row.locator(".stitle").evaluate(element => {
    const style = getComputedStyle(element);
    const text = document.createElement("canvas").getContext("2d");
    text.font = style.font;
    return { availableWidth: element.clientWidth, neededWidth: text.measureText("Workspace…").width,
      ellipsis: style.textOverflow, overflow: element.scrollWidth > element.clientWidth };
  });
  expect(title.overflow).toBe(true);
  expect(title.ellipsis).toBe("ellipsis");
  expect(title.availableWidth).toBeGreaterThanOrEqual(title.neededWidth);
}

for (const { label, width, height } of [
  { label: "desktop", width: 1280, height: 800 },
  { label: "mobile", width: 390, height: 760 },
]) {
  for (const theme of ["light", "dark"]) {
    it(`aligns row status dots in the left gutter on ${label} in ${theme}`, async () => {
      await withLayoutPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await mountStatusDotInbox(page, basePath, { grouped: true });
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        const block = page.locator(".inbox-project");
        const head = block.locator(".inbox-project-head");
        expect(await head.locator(":scope > .inbox-status-dot").count()).toBe(0);
        const dot = block.locator('.inbox-project-agent .inbox-status-dot');
        const rows = block.locator(".inbox-entry:visible").filter({ has: page.locator(".inbox-status-dot") });
        expect(await block.locator('[data-key^="workspace:"] .inbox-status-dot').count()).toBeGreaterThan(0);
        expect(await block.locator('[data-key^="task:"] .inbox-status-dot').count()).toBe(1);
        const before = await dot.boundingBox();
        const nameBefore = await head.locator(".inbox-project-name").boundingBox();
        for (const active of [false, true]) {
          await block.evaluate((element, active) => { element.classList.toggle("active", active); }, active);
          await rows.first().evaluate((element, active) => { element.classList.toggle("active", active); }, active);
          for (const hovered of [false, true]) {
            if (hovered) {
              await head.hover();
              await page.waitForFunction(() => getComputedStyle(document.querySelector(".inbox-project-actions")).opacity === "1");
            } else await page.mouse.move(width - 1, height - 1);
            const state = `${active ? "active" : "inactive"}, ${hovered ? "head hovered" : "resting"}`;
            await captureLayout(page, `inbox-status-dot-alignment-${label}-${theme}-${active ? "active" : "inactive"}-${hovered ? "hovered" : "resting"}.png`);
            expect(await head.locator(":scope > .inbox-status-dot").count(), state).toBe(0);
            expect(await dot.boundingBox(), state).toEqual(before);
            expect(await head.locator(".inbox-project-name").boundingBox(), state).toEqual(nameBefore);
            const left = await dot.evaluate((element) => element.getBoundingClientRect().left);
            for (const row of await rows.all()) {
              const layout = await rowLayout(row);
              expect.soft(layout.dot.left, `${state}: ${layout.key}`).toBe(left);
              expect.soft(layout.dot.right, `${state}: ${layout.key}`).toBeLessThan(layout.name.left);
              expect.soft(layout.dot.top + 4, `${state}: ${layout.key}`).toBeCloseTo(layout.name.top + layout.name.height / 2, 1);
              if (!hovered) {
                await row.hover();
                expect.soft((await rowLayout(row)).dot.left, `${state}: ${layout.key} hovered`).toBe(left);
                await page.mouse.move(width - 1, height - 1);
              }
            }
            for (const button of await head.locator(".inbox-project-create, .inbox-project-hide").all()) {
              const box = await button.boundingBox();
              expect(box.x, state).toBeGreaterThanOrEqual(nameBefore.x + nameBefore.width);
            }
          }
        }
      }, { width, height });
    }, 60_000);
  }
  it(`pulses waiting-agent inbox rows and watched project summaries on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      for (const { ownWaiting, workspaceWatched, unreadCount } of [
        { ownWaiting: true, workspaceWatched: true, unreadCount: 0 },
        { ownWaiting: true, workspaceWatched: true, unreadCount: 2 },
        { ownWaiting: false, workspaceWatched: true, unreadCount: 0 },
        { ownWaiting: false, workspaceWatched: false, unreadCount: 0 },
      ]) {
        for (const { grouped, folded } of [{ grouped: false, folded: false },
          { grouped: true, folded: false }, { grouped: true, folded: true }]) {
          await mountWaitingStatusDotInbox(page, basePath, { grouped, folded, ownWaiting, workspaceWatched, unreadCount });
          const projectDot = page.locator(grouped && folded ? ".inbox-project-head > .inbox-status-dot"
            : '[data-key="project-agent:layout-device/layout-project"] .inbox-status-dot');
          if (grouped && !folded) expect(await page.locator(".inbox-project-head > .inbox-status-dot").count()).toBe(0);
          const projectRuns = ownWaiting || (folded && workspaceWatched);
          expect(await projectDot.count()).toBe(projectRuns || unreadCount > 0 ? 1 : 0);
          if (projectRuns || unreadCount > 0) {
            expect(await projectDot.evaluate((dot) => dot.classList.contains("inbox-status-running"))).toBe(projectRuns);
            expect(await projectDot.evaluate((dot) => dot.classList.contains("inbox-status-unread"))).toBe(unreadCount > 0);
            expect(await projectDot.evaluate((dot) => getComputedStyle(dot).animationName === "none")).toBe(!projectRuns);
          }
          if (folded) continue;
          const workspace = page.locator('[data-key="workspace:layout-device/waiting"]');
          expect(await workspace.locator(".inbox-status-running").count()).toBe(1);
          expect(await workspace.locator(".inbox-status-unread").count()).toBe(unreadCount > 0 && workspaceWatched ? 1 : 0);
          expect(await workspace.locator(".inbox-facts").textContent()).toContain("1 running");
        }
      }
    }, { width, height });
  }, 60_000);

  it(`keeps one left status dot clear of names and hover controls on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      for (const grouped of [false, true]) {
        await mountStatusDotInbox(page, basePath, { grouped });
        const entries = page.locator("#inbox-list .inbox-entry:visible");
        for (const row of await entries.all()) {
          const key = await row.getAttribute("data-key");
          const idle = key.endsWith("/read");
          const before = await rowLayout(row);
          expect(before.leftIcons, key).toBe(0);
          expect(before.counters, key).toBe(0);
          expect(await row.locator(".inbox-status-dot").count(), key).toBe(idle ? 0 : 1);
          if (idle) continue;
          expect(before.dot.width, key).toBe(8);
          expect(before.dot.height, key).toBe(8);
          expect(before.dot.left, key).toBeGreaterThanOrEqual(before.row.left + 6);
          expect(before.dot.right, key).toBeLessThan(before.name.left);
          expect(before.dot.top + 4, key).toBeCloseTo(before.name.top + before.name.height / 2, 1);
          expect(before.dot.animation === "none", key).toBe(!before.dot.running);
          await row.hover();
          await page.waitForFunction((key) => [...document.querySelector(`[data-key="${key}"] .inbox-actions`).children]
            .filter((child) => child.matches("button")).every((button) => getComputedStyle(button).opacity === "1"), key);
          const hovered = await rowLayout(row);
          expect(hovered.dot.left, key).toBe(before.dot.left);
          for (const control of hovered.controls) {
            expect(control.opacity, key).toBe("1");
            expect(control.visibility, key).toBe("visible");
            expect(control.left, key).toBeGreaterThanOrEqual(hovered.name.right);
          }
        }
        await captureLayout(page, `inbox-status-dot-${label}-${grouped ? "grouped" : "ungrouped"}.png`);
      }
    }, { width, height });
  }, 60_000);

  it(`shows project own status on its row expanded and aggregate status on its heading folded on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      for (const folded of [false, true]) {
        await mountStatusDotInbox(page, basePath, { grouped: true, folded });
        const head = page.locator(".inbox-project-head");
        expect(await head.locator(".inbox-unread, .inbox-more, .inbox-project-settings, .inbox-menu").count()).toBe(0);
        const dot = head.locator(":scope > .inbox-status-dot");
        expect(await dot.count()).toBe(folded ? 1 : 0);
        if (folded) expect(await dot.evaluate((element) => element === element.parentElement.lastElementChild)).toBe(true);
        const status = folded ? dot : page.locator('.inbox-project-agent .inbox-status-dot');
        expect(await status.evaluate((element) => element.classList.contains("inbox-status-running"))).toBe(folded);
        expect(await status.evaluate((element) => element.classList.contains("inbox-status-unread"))).toBe(true);
        const before = await status.boundingBox();
        await head.hover();
        await page.waitForFunction(() => getComputedStyle(document.querySelector(".inbox-project-actions")).opacity === "1");
        const after = await status.boundingBox();
        expect(after).toEqual(before);
        const name = await head.locator(".inbox-project-name").boundingBox();
        expect(after.x + after.width).toBeLessThan(name.x);
        if (folded) expect(after.y + after.height / 2).toBeCloseTo(name.y + name.height / 2, 1);
        const fold = await head.locator(".inbox-fold").boundingBox();
        if (folded) expect(after.x + after.width).toBeLessThanOrEqual(fold.x - 2);
        const actions = head.locator(".inbox-project-actions");
        expect(await actions.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
        for (const button of await head.locator(".inbox-project-create, .inbox-project-hide").all()) {
          const box = await button.boundingBox();
          expect(box.x).toBeGreaterThanOrEqual(name.x + name.width);
        }
        expect(await head.locator(".inbox-project-hide").count()).toBe(1);
      }
      await mountStatusDotInbox(page, basePath, { grouped: true, ownUnread: 0 });
      expect(await page.locator(".inbox-project-head > .inbox-status-dot").count()).toBe(0);
      expect(await page.locator(".inbox-project-agent .inbox-status-dot").count()).toBe(0);
      await mountStatusDotInbox(page, basePath, { grouped: true, folded: true, ownUnread: 0 });
      expect(await page.locator(".inbox-project-head > .inbox-status-dot.inbox-status-unread.inbox-status-running").count()).toBe(1);
    }, { width, height });
  }, 60_000);

  it(`keeps name space stable when row and project dots change state on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountStatusDotInbox(page, basePath);
      const row = page.locator('[data-key="workspace:layout-device/running"]');
      const boxes = [];
      for (const { working, unreadCount } of [
        { working: false, unreadCount: 0 }, { working: true, unreadCount: 0 },
        { working: false, unreadCount: 1 }, { working: true, unreadCount: 1 },
      ]) {
        await page.evaluate(({ working, unreadCount }) => {
          const entry = window.__statusDotEntries.find((entry) => entry.key.endsWith("/running"));
          Object.assign(entry, { working, unreadCount, state: working ? "working" : unreadCount ? "unread" : "inactive" });
          document.querySelector('[data-key="workspace:layout-device/running"]').outerHTML = window.__layoutModules.rows.inboxRowHtml(entry);
        }, { working, unreadCount });
        boxes.push(await row.locator(".stitle").boundingBox());
      }
      for (const box of boxes) expect.soft(box).toEqual(boxes[0]);
      const heads = [];
      for (const { ownUnread, ownWorking } of [
        { ownUnread: 0, ownWorking: false }, { ownUnread: 0, ownWorking: true },
        { ownUnread: 2, ownWorking: false }, { ownUnread: 2, ownWorking: true },
      ]) {
        await mountStatusDotInbox(page, basePath, { grouped: true, ownUnread, ownWorking });
        expect(await page.locator(".inbox-project-head > .inbox-status-dot").count()).toBe(0);
        heads.push(await page.locator(".inbox-project-name").boundingBox());
      }
      for (const box of heads) expect.soft(box).toEqual(heads[0]);
    }, { width, height });
  }, 60_000);

  it(`keeps a project workspace name clear of Reclaim and Reclaiming… on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountReclaimStatusDot(page, basePath);
      const row = page.locator(".project-row");
      const reclaim = row.locator("[data-workspace-reclaim]");
      if (label === "desktop") await row.hover();
      await expect.poll(() => reclaim.evaluate(button => getComputedStyle(button).opacity)).toBe("1");
      const phone = label === "mobile";
      const expectReclaimClearOf = async (name) => {
        const button = await reclaim.evaluate(element => element.getBoundingClientRect().toJSON());
        if (phone) expect(button.top).toBeGreaterThanOrEqual(name.bottom);
        else expect(button.left).toBeGreaterThanOrEqual(name.right);
      };
      const before = await rowLayout(row);
      if (phone) await expectWorkspaceTitleFits(row);
      const size = await row.locator(".project-size").evaluate(element => element.getBoundingClientRect().left);
      expect(size).toBeGreaterThanOrEqual(before.name.right);
      await expectReclaimClearOf(before.name);
      await expectWorkspaceActionsFit(row);
      expect(before.dot.right).toBeLessThan(before.name.left);
      expect(before.dot.top + 4).toBeCloseTo(before.name.top + before.name.height / 2, 1);
      await captureLayout(page, `inbox-status-dot-${label}-reclaim.png`);
      await reclaim.click();
      await page.waitForFunction(() => document.querySelector("[data-workspace-reclaim]").textContent === "Reclaiming…");
      const pending = await rowLayout(row);
      expect(await reclaim.evaluate(button => {
        const range = document.createRange();
        range.selectNodeContents(button.querySelector("span"));
        const label = range.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return label.left >= box.left && label.right <= box.right
          && label.top >= box.top && label.bottom <= box.bottom;
      })).toBe(true);
      expect(pending.name).toEqual(before.name);
      expect(pending.dot.left).toBe(before.dot.left);
      await expectReclaimClearOf(pending.name);
      expect(pending.dot.right).toBeLessThan(pending.name.left);
      await expectWorkspaceActionsFit(row);
      if (phone) await expectWorkspaceTitleFits(row);
      await captureLayout(page, `inbox-status-dot-${label}-reclaiming.png`);
      await page.evaluate(() => { window.__layoutModules.app.App.viewDispose(); window.__layoutModules.feed.stopFeed(); });
    }, { width, height, hasTouch: label === "mobile" });
  }, 60_000);
}

for (const { label, width, floating } of [
  { label: "pinned desktop", width: 1280, floating: false },
  { label: "floating desktop", width: 1280, floating: true },
  { label: "touch mobile", width: 390, floating: true },
]) {
  it(`preserves the Inbox and Projects name insets with and without status dots on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      for (const grouped of [false, true]) {
        await mountStatusDotInbox(page, basePath, { grouped, floating });
        const panel = await page.locator("#side-panel").boundingBox();
        expect(panel.x).toBe(0);
        const dotted = page.locator('[data-key="workspace:layout-device/attention"]');
        const dotless = await rowLayout(page.locator('[data-key="workspace:layout-device/read"]'));
        expect(dotless.dot).toBeNull();
        // A floating panel's border offsets the rail by a pixel. Both layouts
        // keep the same inset from the rail.
        const rail = await page.locator("#inbox-rail").boundingBox();
        expect(dotless.name.left - rail.x).toBe(grouped ? 37 : 23);
        for (const active of [false, true]) {
          await dotted.evaluate((row, active) => row.classList.toggle("active", active), active);
          const layout = await rowLayout(dotted);
          expect(layout.name.left).toBe(dotless.name.left);
          expect(layout.dot.right).toBeLessThan(layout.name.left);
          expect(layout.dot.left).toBeGreaterThanOrEqual(layout.row.left + 6);
          expect(layout.dot.top + layout.dot.height / 2).toBeCloseTo(layout.name.top + layout.name.height / 2, 1);
        }
        await mountStatusDotInbox(page, basePath, { grouped: true, folded: true, floating });
        const head = page.locator(".inbox-project-head");
        const name = await head.locator(".inbox-project-name").boundingBox();
        const foldedRail = await page.locator("#inbox-rail").boundingBox();
        expect(name.x - foldedRail.x).toBe(37);
        const fold = await head.locator(".inbox-fold").boundingBox();
        const dot = await head.locator(".inbox-status-dot").boundingBox();
        expect(dot.x + dot.width).toBeLessThan(fold.x);
        expect(dot.y + dot.height / 2).toBeCloseTo(name.y + name.height / 2, 1);
      }
    }, { width, height: 800, hasTouch: width === 390 });
  }, 60_000);
}

it("pulses only running dots and respects reduced motion", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountStatusDotInbox(page, basePath);
    const animations = () => page.locator(".inbox-status-dot").evaluateAll((dots) => dots.map((dot) => ({
      running: dot.classList.contains("inbox-status-running"), animation: getComputedStyle(dot).animationName,
      unread: dot.classList.contains("inbox-status-unread"), color: getComputedStyle(dot).backgroundColor,
    })));
    const normal = await animations();
    expect(normal.length).toBeGreaterThan(0);
    for (const dot of normal) expect(dot.animation === "none").toBe(!dot.running);
    const green = normal.filter((dot) => dot.unread);
    const grey = normal.filter((dot) => !dot.unread);
    expect(new Set(green.map((dot) => dot.color)).size).toBe(1);
    expect(new Set(grey.map((dot) => dot.color)).size).toBe(1);
    expect(green[0].color).not.toBe(grey[0].color);
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const dot of await animations()) expect(dot.animation).toBe("none");
  });
});

it.each([
  { label: "desktop", width: 1280, hasTouch: false },
  { label: "touch mobile", width: 390, hasTouch: true },
])("keeps a restored capture picker visible without row interaction on $label", async ({ width, hasTouch }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusDotInbox(page, basePath);
    await page.evaluate(() => {
      const entry = { ...window.__statusDotEntries.find((entry) => entry.key === "capture:failed"), captureState: "routed" };
      const { inboxRowHtml } = window.__layoutModules.rows;
      document.querySelector("#inbox-list").innerHTML = inboxRowHtml(entry, {
        rerouteKey: entry.key, projects: [{ id: "layout-project", name: "Build" }],
      }) + window.__statusDotEntries.filter((other) => other.key !== entry.key).map((other) => inboxRowHtml(other)).join("");
    });
    const row = page.locator('[data-key="capture:failed"]');
    const picker = row.locator(".reroute-menu");
    const paint = () => picker.evaluate((menu) => {
      let opacity = 1;
      for (let node = menu; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
      return { opacity, pointerEvents: getComputedStyle(menu).pointerEvents,
        active: menu.closest(".inbox-entry").matches(".active, :hover, :focus-within") };
    });
    await page.mouse.move(width - 1, 700);
    expect(await page.evaluate(() => matchMedia("(hover:none)").matches)).toBe(hasTouch);
    expect(await paint()).toEqual({ opacity: 1, pointerEvents: "auto", active: false });
    await row.hover();
    await page.mouse.move(width - 1, 700);
    expect(await paint()).toEqual({ opacity: 1, pointerEvents: "auto", active: false });
    const destination = picker.locator("[data-reroute-branch-open]");
    expect(await destination.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
    })).toBe(true);
    await destination.click();
    await page.evaluate(() => document.activeElement.blur());
    await page.mouse.move(width - 1, 700);
    await picker.evaluate((menu) => menu.remove());
    await expect.poll(() => row.locator(".inbox-actions").evaluate((actions) => getComputedStyle(actions).opacity)).toBe("0");
    expect(await row.locator(".inbox-status-dot").evaluate((dot) => getComputedStyle(dot).opacity)).toBe("1");
  }, { width, height: 760, hasTouch });
}, 60_000);

it("keeps live dots at full strength when muted and offline text is dimmed", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusDotInbox(page, basePath);
    for (const className of ["inbox-muted", "inbox-offline"]) {
      const rows = page.locator(".inbox-entry");
      const paint = await rows.evaluateAll((rows, className) => rows.map((row) => {
        row.classList.remove("inbox-muted", "inbox-offline");
        row.classList.add(className);
        for (const animation of row.getAnimations({ subtree: true })) {
          if (animation instanceof CSSTransition) animation.finish();
        }
        const opacity = (node) => {
          let result = 1;
          for (let current = node; current && current !== row; current = current.parentElement) {
            result *= Number(getComputedStyle(current).opacity);
          }
          return result;
        };
        const dot = row.querySelector(".inbox-status-dot");
        return { key: row.dataset.key, name: opacity(row.querySelector(".stitle")), dot: dot && opacity(dot) };
      }), className);
      for (const row of paint) {
        expect(row.name, `${className}: ${row.key}`).toBeCloseTo(.62);
        if (row.dot !== null) expect(row.dot, `${className}: ${row.key}`).toBe(1);
      }
    }
  });
});
