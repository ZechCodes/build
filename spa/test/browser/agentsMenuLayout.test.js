import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules, seedNavigationAgents } from "./navigationPickerSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(true), navigationPickerModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const ROWS = ".tb-workspaces-heading, .tb-workspace-group, .tb-agent-row";
const FOREGROUND = ["Late arrival", "Workspaces", "navigation-plan", "Builder", "busy", "Tester", "Sibling workspace"];
const agentsMenu = (page) => {
  const trigger = page.locator('[data-select="agents"]');
  const popup = page.locator(".tb-picker");
  return {
    trigger, popup,
    filter: popup.locator(".tb-filter"),
    newAgent: popup.locator("[data-start-agent]"),
    checkbox: popup.locator("[data-background-agents]"),
    names: () => popup.locator(ROWS).evaluateAll((rows) => rows.map((row) => row.querySelector(".mt").textContent)),
    agent: (name) => popup.locator(".tb-agent-row", { has: page.getByText(name, { exact: true }) }),
    openLink: (key) => popup.locator(`[data-workspace="nav-device/${key}"]`),
  };
};

/** The tree as drawn: for each workspace, the line under it as [top, bottom]
 *  pieces, and where its icon and each agent's branch and icon are. */
const treeOf = (popup) => popup.locator(".tbmenu-list").evaluate(async (list) => {
  // With reduced motion a changed line still moves in a transition of .01ms.
  list.getBoundingClientRect();
  await Promise.allSettled(list.getAnimations({ subtree: true }).map((animation) => animation.finished));
  const groups = [];
  const piece = (node, pseudo) => {
    const style = getComputedStyle(node, pseudo);
    if (style.content === "none") return null;
    const row = node.getBoundingClientRect();
    const [top, left, width, height] = ["top", "left", "width", "height"].map((side) => Number.parseFloat(style[side]));
    return { x: row.left + left, right: row.left + left + width, top: row.top + top, bottom: row.top + top + height };
  };
  const centre = (node) => { const box = node.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2, left: box.left }; };
  for (const row of list.children) {
    if (row.matches(".tb-workspace-group")) groups.push({ icon: centre(row.querySelector(".tb-workspace-icon")), line: [piece(row, "::after")].filter(Boolean), agents: [] });
    if (row.matches(".tb-branch")) {
      groups.at(-1).line.push(piece(row, "::before"));
      groups.at(-1).agents.push({ icon: centre(row.querySelector(".tb-agent-icon")), branch: piece(row, "::after") });
    } else if (row.matches(".tb-agent-line") && ["::before", "::after"].some((side) => piece(row, side))) throw new Error("a project agent has a branch");
  }
  return groups;
});

/** Each line runs unbroken from under its workspace's icon to its last agent's branch. */
function expectTree(groups, agentCounts) {
  expect(groups.map(({ agents }) => agents.length)).toEqual(agentCounts);
  for (const { icon, line, agents } of groups) {
    if (!agents.length) { expect(line).toEqual([]); continue; }
    expect(line[0].top).toBeGreaterThan(icon.y + 8);
    line.forEach((piece, index) => {
      expect(Math.abs(piece.x - icon.x)).toBeLessThanOrEqual(1);
      if (index) expect(Math.abs(piece.top - line[index - 1].bottom)).toBeLessThanOrEqual(0.5);
    });
    expect(Math.abs(line.at(-1).bottom - agents.at(-1).branch.top)).toBeLessThanOrEqual(0.5);
    for (const agent of agents) {
      expect(Math.abs(agent.branch.top - agent.icon.y)).toBeLessThanOrEqual(1);
      expect(agent.icon.left - agent.branch.right).toBeGreaterThanOrEqual(2);
      expect(agent.icon.left - icon.x).toBeGreaterThan(12);
    }
  }
}

/** How far the drawn colour of each match stands out from what is painted
 *  behind it, as WCAG's ratio. Canvas resolves any CSS colour, and layers the
 *  translucent ones. */
const contrasts = (locator, property = "color") => locator.evaluateAll((nodes, property) => {
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const luminance = (colours) => {
    context.clearRect(0, 0, 1, 1);
    for (const colour of colours) { context.fillStyle = colour; context.fillRect(0, 0, 1, 1); }
    const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  return nodes.map((node) => {
    const behind = [];
    for (let at = node; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
    const [back, front] = [luminance(behind), luminance([...behind, getComputedStyle(node)[property]])];
    return (Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05);
  });
}, property);
const isFocused = (locator) => locator.evaluate((node) => node === document.activeElement);
const navigations = (page) => page.evaluate(() => window.__navigationHarness.navigations);

const devices = [
  { name: "desktop", width: 1280, height: 800, hasTouch: false },
  { name: "phone", width: 390, height: 844, hasTouch: true },
  { name: "narrow phone", width: 320, height: 740, hasTouch: true },
];
for (const { name, ...viewport } of devices) {
  const activate = (control) => viewport.hasTouch ? control.tap() : control.click();
  const withMenu = (run, { theme = "dark", idle = 0 } = {}) => session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountNavigationPicker(page, basePath, { theme });
    await seedNavigationAgents(page, { idle });
    const menu = agentsMenu(page);
    await activate(menu.trigger);
    await menu.agent("Builder").waitFor();
    await run(page, menu);
  }, viewport);

  it(`lists project agents, the current workspace, then the rest, inside the window on a ${name}`, async () => {
    for (const theme of ["dark", "light"]) await withMenu(async (page, menu) => {
      expect(await isFocused(menu.filter)).toBe(true);
      expect(await menu.names()).toEqual(FOREGROUND);
      const box = await menu.popup.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      const targets = await menu.popup.locator("[data-start-agent], [data-workspace], [data-new-agent], .tb-agent-row, [data-create], [data-manage-workspaces], label:has([data-background-agents])")
        .evaluateAll((nodes) => nodes.map((node) => ({ text: node.textContent.trim(), ...node.getBoundingClientRect().toJSON() })));
      for (const target of targets) {
        expect(target.height, JSON.stringify(target)).toBeGreaterThanOrEqual(viewport.hasTouch ? 44 : 28);
        expect(target.right, JSON.stringify(target)).toBeLessThanOrEqual(box.x + box.width);
      }
      expectTree(await treeOf(menu.popup), [1, 1, 0]);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-${theme}.png`);
    }, { theme });
  }, 60_000);

  it(`lines up the buttons of every row on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      const columnOf = (selector) => menu.popup.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return Math.round(box.left + box.width / 2);
      }));
      const adders = await columnOf("[data-new-agent]");
      expect(adders).toHaveLength(3);
      expect(new Set(adders).size).toBe(1);
      const last = await columnOf("[data-start-agent], [data-workspace], [data-create], [data-manage-workspaces]");
      expect(last).toHaveLength(6);
      expect(Math.max(...last) - Math.min(...last)).toBeLessThanOrEqual(1);
      expect(last[0]).toBeGreaterThan(adders[0]);
      const footer = await Promise.all(["label:has([data-background-agents])", "[data-manage-workspaces]"].map((selector) => menu.popup.locator(selector).boundingBox()));
      expect(Math.abs(footer[0].y + footer[0].height / 2 - footer[1].y - footer[1].height / 2)).toBeLessThanOrEqual(1);
    });
  }, 40_000);

  it(`holds the tree with long names, unread, search and finished workspaces on a ${name}`, async () => {
    const long = "A name so long that no menu could ever hope to show the whole of it on one line";
    await withMenu(async (page, menu) => {
      await seedNavigationAgents(page, {
        rosters: {
          project: [{ id: "late", name: long, ageMinutes: 1, unread_count: 120, working: true }],
          current: [{ id: "builder", name: "Builder", ageMinutes: 90 }, { id: "second", name: long, ageMinutes: 95, unread_count: 120, working: true },
            { id: "third", name: "Third", ageMinutes: 96, watched: false }],
          old: [{ id: "archivist", name: "Archivist", ageMinutes: 900 }, { id: "binder", name: "Binder", ageMinutes: 901 }],
        },
        fields: { current: { name: long }, old: { name: "Old work", status: "finished" } },
      });
      const fold = menu.popup.locator("[data-finished-fold]");
      await fold.waitFor();
      const heldIn = async (counts, shot) => {
        expectTree(await treeOf(menu.popup), counts);
        const overflow = await menu.popup.locator(".tbmenu-list").evaluate((list) => {
          const right = list.getBoundingClientRect().right;
          return [...list.querySelectorAll("*")].filter((node) => !node.closest("svg") && node.getBoundingClientRect().right > right + 0.5).map((node) => node.className);
        });
        expect(overflow).toEqual([]);
        if (shot) await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-${shot}.png`);
      };
      const row = menu.popup.locator(".tb-workspace-group.current");
      const boxes = await Promise.all([".mt", ".tb-current", "[data-new-agent]", "[data-workspace]"].map((selector) => row.locator(selector).boundingBox()));
      expect(boxes[0].width).toBeGreaterThan(80);
      expect(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[1].x);
      expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[2].x);
      await heldIn([2, 1, 0], "long");
      await activate(menu.popup.getByText("Show background agents"));
      await heldIn([3, 2, 1]);
      await activate(fold);
      await menu.agent("Binder").waitFor();
      await menu.agent("Binder").scrollIntoViewIfNeeded();
      await heldIn([3, 2, 1, 2], "finished");
      await menu.filter.fill("binder");
      await heldIn([1], "search");
    });
  }, 60_000);

  it(`keeps a workspace's agent counts whole beside a long name on a ${name}`, async () => {
    const roster = (id, watched, count) => Array.from({ length: count }, (_, index) => ({ id: `${id}-${watched}-${index}`, name: `Agent ${index}`, ageMinutes: 90 + index, watched }));
    for (const theme of ["dark", "light"]) await withMenu(async (page, menu) => {
      await seedNavigationAgents(page, {
        rosters: { current: [...roster("current", true, 12), ...roster("current", false, 34)], busy: roster("busy", false, 12), sibling: [] },
        fields: { current: { name: "A workspace name that is far too long for this menu", status: "setup_failed" } },
      });
      const counts = menu.popup.locator(".tb-agent-counts");
      await expect.poll(() => counts.allInnerTexts().then((texts) => texts.map((text) => text.split(/\s+/)))).toEqual([["12", "34"], ["0", "12"]]);
      expect(await counts.first().getAttribute("aria-label")).toBe("12 agents, 34 background agents");
      const row = menu.popup.locator(".tb-workspace-group.current");
      expect(await row.locator(".md").innerText()).not.toBe("");
      const [mark, bubble, current] = await Promise.all([".mt", ".tb-agent-counts", ".tb-current"].map((part) => row.locator(part).boundingBox()));
      expect(mark.width).toBeGreaterThan(40);
      expect(bubble.x).toBeGreaterThanOrEqual(mark.x + mark.width);
      expect(bubble.x + bubble.width).toBeLessThanOrEqual(current.x);
      expect(bubble.height).toBe(18);
      expect(await counts.evaluateAll((nodes) => nodes.map((node) => node.scrollWidth <= node.clientWidth))).toEqual([true, true]);
      for (const ratio of await contrasts(counts.locator("span"))) expect(ratio).toBeGreaterThanOrEqual(4.5);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-counts-${theme}.png`);
    }, { theme });
  }, 60_000);

  it(`keeps New agent beside a search that can still be read on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      const beside = async () => {
        const [search, button, popup] = await Promise.all([menu.filter, menu.newAgent, menu.popup].map((part) => part.boundingBox()));
        expect(search.width).toBeGreaterThan(200);
        expect(button.width).toBeGreaterThanOrEqual(44);
        expect(button.x).toBeGreaterThanOrEqual(search.x + search.width);
        expect(button.x + button.width).toBeLessThanOrEqual(popup.x + popup.width);
        expect(Math.abs(button.y + button.height / 2 - search.y - search.height / 2)).toBeLessThanOrEqual(1);
      };
      await beside();
      await menu.filter.fill("nothing is called this");
      expect(await menu.popup.locator("[data-new-agent], .tb-agent-row").count()).toBe(0);
      await beside();
      await menu.filter.fill("");
      await seedNavigationAgents(page, { rosters: { project: [] } });
      await expect.poll(menu.names).toEqual(FOREGROUND.slice(1));
      await beside();
      await menu.filter.focus();
      await page.keyboard.press("Tab");
      expect(await isFocused(menu.newAgent)).toBe(true);
      expect(await menu.newAgent.evaluate((node) => getComputedStyle(node).outlineStyle)).not.toBe("none");
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-no-project-agents.png`);
      await page.keyboard.press("Tab");
      expect(await isFocused(menu.popup.locator("[data-create]"))).toBe(true);
    });
  }, 40_000);

  it(`shows background agents without moving a group on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      expect(await menu.checkbox.isChecked()).toBe(false);
      await activate(menu.popup.getByText("Show background agents"));
      expect(await menu.names()).toEqual(["Late arrival", "Quiet helper", "Workspaces", "navigation-plan", "Builder",
        "busy", "Shade", "Tester", "Sibling workspace", "Ghost"]);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-background.png`);
      await activate(menu.popup.getByText("Show background agents"));
      expect(await menu.names()).toEqual(FOREGROUND);
    });
  }, 40_000);

  for (const [label, target] of [
    ["Tester", { name: "workspace", workspaceId: "busy", agent: "tester" }],
    ["Late arrival", { name: "project", projectId: "build", agent: "late" }],
  ]) it(`opens ${label} with the owning page on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await activate(menu.agent(label));
      await menu.popup.waitFor({ state: "detached" });
      await page.waitForFunction(() => window.__layoutModules.layout.layoutState().face === "detail");
      await page.waitForFunction(() => document.activeElement?.closest("#conversation-host"));
      expect(await navigations(page)).toMatchObject([target]);
    });
  }, 40_000);

  it(`opens a workspace whose agents are all hidden on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await activate(menu.openLink("sibling"));
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      expect((await navigations(page))[0]).toMatchObject({ name: "workspace", workspaceId: "sibling" });
      await page.waitForFunction(() => Boolean(document.activeElement?.closest("#root")));
    });
  }, 40_000);

  it(`takes live updates in place and leads with them next time on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await menu.agent("Tester").focus();
      const top = (await menu.openLink("busy").boundingBox()).y;
      await seedNavigationAgents(page, { rosters: {
        sibling: [{ id: "ghost", name: "Ghost", ageMinutes: 0, unread_count: 4 }],
      } });
      await menu.agent("Ghost").waitFor();
      expect(await menu.names()).toEqual([...FOREGROUND, "Ghost"]);
      expect(await isFocused(menu.agent("Tester"))).toBe(true);
      expect((await menu.openLink("busy").boundingBox()).y).toBe(top);
      await page.keyboard.press("Escape");
      await menu.popup.waitFor({ state: "detached" });
      expect(await isFocused(menu.trigger)).toBe(true);
      await activate(menu.trigger);
      expect(await menu.names()).toEqual(["Late arrival", "Workspaces", "navigation-plan", "Builder", "Sibling workspace", "Ghost", "busy", "Tester"]);
    });
  }, 40_000);

  it(`keeps search, checkbox and workspace controls in reach while a long list scrolls on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      const list = menu.popup.locator(".tbmenu-list");
      expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      const last = menu.agent("Idle agent 19");
      await last.scrollIntoViewIfNeeded();
      expect(await last.isVisible()).toBe(true);
      for (const control of [menu.filter, menu.checkbox]) {
        const reachable = await control.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return node === hit || Boolean(node.closest("label")?.contains(hit));
        });
        expect(reachable).toBe(true);
      }
      await menu.popup.locator('[data-create="workspace"]').scrollIntoViewIfNeeded();
      expect(await menu.popup.locator("[data-manage-workspaces]").isVisible()).toBe(true);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-overflow.png`);
    }, { idle: 20 });
  }, 40_000);
}

it("walks, searches and opens with the keyboard alone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await seedNavigationAgents(page);
    const menu = agentsMenu(page);
    await menu.trigger.focus();
    await page.keyboard.press("Enter");
    await menu.agent("Builder").waitFor();
    await page.keyboard.press("ArrowDown");
    expect(await isFocused(menu.agent("Late arrival"))).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await isFocused(menu.openLink("current"))).toBe(true);
    await menu.filter.focus();
    await page.keyboard.type("ghost");
    expect(await menu.names()).toEqual(["Workspaces", "Sibling workspace"]);
    expect(await menu.popup.locator(".tb-none").textContent()).toContain("Show background agents");
    await menu.checkbox.focus();
    await page.keyboard.press("Space");
    expect(await menu.names()).toEqual(["Workspaces", "Sibling workspace", "Ghost"]);
    await menu.filter.focus();
    await page.keyboard.press("Enter");
    await menu.popup.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.__layoutModules.layout.layoutState().face === "detail");
    expect(await navigations(page)).toMatchObject([{ name: "workspace", workspaceId: "sibling", agent: "ghost" }]);
  }, { width: 1280, height: 800 });
}, 40_000);
