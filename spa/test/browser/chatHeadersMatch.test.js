// An agent's chat and a task open in the same panel, so their heads are one
// design (#548): a switch between the two moves nothing the eye rests on. The
// real app stands both, from cached records only.
import { expect, it } from "vitest";
import { groupInboxBy, inboxTaskSelector } from "./inboxGrouping.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, mountSidePanel, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT,
  sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { tracker: "src/core/trackerCache.js", alerts: "src/core/alertCache.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(modules));
const HOST = "#conversation-host";
const TASK = "header-task";
const SHORT = { title: "Chat headers", project: "Build", device: "" };
const LONG = { title: "A title long enough to need more than the one line a phone has for it, and a good deal more",
  project: "Build platform with an unusually long project name", device: "the-beast" };
// iPad widths float the panel in Workspace and dock it in one column.
const PLACES = [
  { preferred: "workspace", width: 390, height: 844 },
  { preferred: "workspace", width: 820, height: 1180 },
  { preferred: "one", width: 1180, height: 820 },
  { preferred: "workspace", width: 1280, height: 800 },
  { preferred: "two", width: 1720, height: 900 },
];

async function seedConversations({ deviceId, projectId, agentId, taskId, names, levels, pins }) {
  const { app, cache, tracker, alerts } = window.__layoutModules;
  const now = new Date().toISOString();
  if (names.device) {
    const devices = [{ id: deviceId, name: names.device }, { id: "other-device", name: "Laptop" }];
    app.App.devices = devices;
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  }
  const renamed = (value) => JSON.parse(JSON.stringify(value)
    .replaceAll('"name":"Build"', `"name":${JSON.stringify(names.project)}`)
    .replaceAll(`"topic":"Chat with the ${agentId}"`, `"topic":${JSON.stringify(names.title)}`));
  for (const address of [{ deviceId, entityId: "", kind: "projects" }, { deviceId, entityId: "", kind: "feed" },
    { deviceId, entityId: "panel-project-run", kind: "row" }]) {
    await cache.writeCached(address, renamed((await cache.readCached(address)).value));
  }
  const notes = Array.from({ length: 32 }, (_, index) => `Message ${index + 1} about the chat header`);
  await cache.writeCached({ deviceId, entityId: "panel-project-run", kind: "thread", sub: agentId }, {
    items: notes.map((body, index) => ({ type: "message", data: { sequence: index + 1, role: index % 2 ? "agent" : "user",
      body, created_at: now, delivery_status: "seen" } })),
    deliveredSequence: notes.length,
  });
  if (pins) await cache.writeCached({ deviceId, entityId: "", kind: "device-method-support" }, { methods: ["inbox.pin"] });
  if (levels) await alerts.rememberAlertSupport(deviceId, { alerts: { v1: true } });
  const task = { id: taskId, project_id: projectId, number: 80, title: names.title, watched: true, level: "messages",
    state: "open", status: "in_progress", created_at: now, updated_at: now };
  await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task,
    notes.map((body, index) => ({ type: "comment", id: `tc-${index}`, task_id: task.id,
      author: { kind: "user" }, body, created_at: now }))));
  await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([task], []));
}

const settle = (page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  await Promise.allSettled(document.getAnimations().filter((each) => each instanceof CSSTransition).map((each) => each.finished));
});

async function openAgent(page) {
  await clickInboxChatTitle(page);
  const head = page.locator(`${HOST}[data-conversation="agent"] .rail-head[data-hosted-chat-head]`);
  await head.locator(".chat-head-project").waitFor();
  await page.locator(`${HOST} .thread-timeline > .chat-msg`).nth(10).waitFor();
  await settle(page);
  return head;
}

async function openTask(page, preferred) {
  if (preferred !== "two") await page.getByRole("button", { name: /^Back to Inbox/ }).click();
  const row = page.locator(`#inbox-list ${inboxTaskSelector(TASK)} button[data-conversation-key]`);
  const folded = page.locator('#inbox-list [data-inbox-group] > button[aria-expanded="false"]');
  while (!(await row.count()) && await folded.count()) await folded.first().click();
  await row.locator(".conversation-name").click();
  const head = page.locator(`${HOST}[data-conversation="task"] .task-chat-header`);
  await head.locator("[data-task-more]").waitFor();
  await settle(page);
  return head;
}

async function openBoth(page, basePath, { preferred, names = SHORT, theme = "light", levels = true, pins = false, onList, onAgent, onTask }) {
  page.setDefaultTimeout(8000);
  await mountSidePanel(page, basePath, { preferred, motion: "reduce", modules });
  await page.evaluate((chosen) => {
    document.documentElement.dataset.theme = chosen;
    window.__layoutModules.layout.revealFace("list", { still: true });
  }, theme);
  await page.evaluate(seedConversations, { deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT,
    agentId: SIDE_PANEL_AGENTS[0], taskId: TASK, names, levels, pins });
  const list = await onList?.(page.locator("#inbox-header"));
  const agent = await onAgent(await openAgent(page));
  const task = await onTask(await openTask(page, preferred));
  return { list, agent, task };
}

// The list and its conversation take turns in the very same corner. Compare
// screen coordinates, including the first visible item after the divider.
async function corner(head, parts) {
  return head.evaluate((node, parts) => {
    const rect = selector => node.querySelector(selector).getBoundingClientRect();
    const icon = rect(parts.icon);
    const rule = rect(parts.rule);
    const next = rect(parts.next);
    const x = icon.x + icon.width / 2;
    const y = icon.y + icon.height / 2;
    return { x, y, size: [icon.width, icon.height], before: rule.left - x, after: next.left - rule.right,
      line: [rule.width, rule.height, rule.y + rule.height / 2 - y],
      color: getComputedStyle(node.querySelector(parts.rule)).backgroundColor,
      nextY: Math.round(next.y + next.height / 2) - y };
  }, parts);
}

it.each([
  { width: 390, theme: "dark", hasTouch: true, left: 20, top: 47 },
  { width: 820, theme: "light", hasTouch: true, left: 20 },
  { width: 1280, theme: "dark", preferred: "one" },
  { width: 1280, theme: "light" },
  { width: 1152, theme: "light", preferred: "one", overlay: true },
])("aligns Inbox and Back at $width px in $theme", async ({ width, theme, hasTouch, preferred = "workspace", left = 0, top = 0, overlay }) => {
  await session.withPage(async ({ page, basePath }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left, top } });
    const chatCorner = head => corner(head, {
      icon: ".back-badge", rule: ".chat-head-rule, .task-chat-rule", next: ".chat-head-project",
    });
    const { list, agent, task } = await openBoth(page, basePath, { preferred, theme,
      onList: async head => {
        if (overlay) await page.evaluate(() => {
          document.documentElement.dataset.windowControlsOverlay = "";
          document.documentElement.style.setProperty("--window-controls-x", "84px");
        });
        // Production bundles the shared split-button rules after the list's.
        await page.addStyleTag({ url: basePath + "src/styles.css" });
        await settle(page);
        expect(await head.locator(".inbox-view-button").evaluate(el => getComputedStyle(el).borderLeftWidth)).toBe("0px");
        const measure = () => corner(head, { icon: ".inbox-view-toggle svg", rule: ".inbox-view-rule", next: ".inbox-title" });
        const inbox = await measure();
        await groupInboxBy(page, "projects");
        await settle(page);
        expect(await measure()).toEqual(inbox);
        await groupInboxBy(page, "inbox");
        return inbox;
      },
      onAgent: chatCorner, onTask: chatCorner });
    expect(list).toMatchObject({ size: [16, 16], before: 20, after: 6, line: [1, 16, 0], nextY: 0 });
    if (overlay) expect(list).toMatchObject({ x: 99, y: 22 });
    expect(agent).toEqual(list);
    expect(task).toEqual(list);
  }, { width, height: 844, hasTouch });
}, 60_000);

const PARTS = {
  agent: { bar: ".chat-head-bar", back: "[data-chat-back]", rule: ".chat-head-rule", project: ".chat-head-project",
    device: ".chat-head-device", title: ".chat-head-title", facts: ".chat-head-meta", more: ".rail-surface-menu .caret",
    bell: "[data-level-bell]", watch: ".rail-watch",
    layout: "[data-layout-menu]", close: "[data-panel-close]" },
  task: { bar: ".task-chat-bar", back: "[data-task-chat-back]", rule: ".task-chat-rule", project: ".chat-head-project",
    device: ".chat-head-device", title: ".task-chat-title", facts: ".task-chat-facts", more: "[data-task-more]",
    bell: "[data-level-bell]", watch: ".rail-watch",
    layout: "[data-layout-menu]", close: "[data-panel-close]" },
};

/** Everything about a head the reader sees, wherever it stands on the page. */
const look = (head, parts) => head.evaluate((node, parts) => {
  const round = (value) => Math.round(value * 2) / 2;
  const box = (part) => {
    const { left, right, top, bottom } = part.getBoundingClientRect();
    return { left: round(left), right: round(right), top: round(top), bottom: round(bottom) };
  };
  const shown = (name) => {
    const part = node.querySelector(parts[name]);
    return part?.getClientRects().length ? part : null;
  };
  const type = (part) => {
    const { fontSize, fontWeight, lineHeight, letterSpacing, color } = getComputedStyle(part);
    return { fontSize, fontWeight, lineHeight, letterSpacing, color };
  };
  const inked = (name) => {
    const part = shown(name);
    return part && { box: box(part), ...type(part), background: getComputedStyle(part).backgroundColor };
  };
  const icon = (name) => shown(name) && { box: box(shown(name)), svg: shown(name).querySelector("svg")?.innerHTML,
    size: box(shown(name).querySelector("svg") || shown(name)), color: getComputedStyle(shown(name)).color };
  const at = (name) => { const { left, top } = box(shown(name)); return { left, top }; };
  const style = getComputedStyle(node);
  const bar = getComputedStyle(shown("bar"), "::after");
  return {
    head: box(node), background: style.backgroundColor, blur: style.backdropFilter,
    line: [style.borderBottomWidth, style.borderBottomStyle, style.borderBottomColor],
    barLine: bar.content === "none" ? null : bar.backgroundColor, bar: box(shown("bar")).top,
    back: icon("back"), rule: shown("rule") && box(shown("rule")),
    project: { ...type(shown("project")), left: box(shown("project")).left, top: box(shown("project")).top },
    device: shown("device") && type(shown("device")),
    title: { ...type(shown("title")), ...at("title") }, facts: { fontSize: type(shown("facts")).fontSize, ...at("facts") },
    bell: icon("bell"), watch: icon("watch"), more: icon("more"), layout: icon("layout"), close: icon("close"),
  };
}, parts);

/** The task keeps "Open in project" between More and the layout control; the
 *  agent's bell and More stand one place further along, for it has no such
 *  button. Everything else about the pair is the same. */
function expectSameMenus(agent, task) {
  const alone = ({ box, size, ...icon }) => ({ ...icon, top: box.top,
    drawn: [box.right - box.left, box.bottom - box.top, size.right - size.left, size.bottom - size.top, size.left - box.left] });
  for (const name of ["bell", "more"]) {
    expect(alone(agent[name]), name).toEqual(alone(task[name]));
    expect(alone(agent[name]).drawn.slice(0, 2), name).toEqual([28, 28]);
  }
  const gaps = [agent, task].map((head) => head.more.box.left - head.bell.box.right);
  expect(gaps).toEqual([4, 4]);
}

// A device that keeps no levels has the watch eye in the bell's place. A task
// has its own on its page, not in its chat.
it.each([PLACES[0], PLACES[3]])("stands the eye where the bell would be on an older device, $preferred at $width px", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    const { agent, task } = await openBoth(page, basePath, { preferred, levels: false,
      onAgent: (head) => look(head, PARTS.agent), onTask: (head) => look(head, PARTS.task) });
    expect([agent.bell, task.bell, task.watch]).toEqual([null, null, null]);
    const { left, right, top, bottom } = agent.watch.box;
    expect([right - left, bottom - top, agent.more.box.left - right, top]).toEqual([28, 28, 4, agent.more.box.top]);
    expect(agent.watch.size.right - agent.watch.size.left).toBe(16);
  }, { width, height });
}, 60_000);

// Opening lands at different unread markers. Compare both at the start, then
// scroll a message under each header and back to check the divider handoff.
async function compareDivider(page, head, parts, scroll, author) {
  const scroller = page.locator(`${HOST} ${scroll}`);
  await scroller.dispatchEvent("wheel");
  const rewind = async () => {
    await scroller.evaluate(el => { el.scrollTop = 0; });
    await settle(page);
  };
  await rewind();
  const rest = await look(head, parts);
  expect(rest.line[2]).toMatch(/^rgb\(/);
  const row = scroller.locator(author).nth(5);
  const edge = await head.evaluate(el => el.getBoundingClientRect().bottom);
  await row.evaluate((el, edge) => {
    const scroll = el.closest(".rail-body, .task-chat-scroll");
    scroll.scrollTop += el.getBoundingClientRect().top - edge + 8;
  }, edge);
  await settle(page);
  const pinned = await look(head, parts);
  expect(pinned.head).toEqual(rest.head);
  expect(pinned.line).toEqual(["1px", "solid", "rgba(0, 0, 0, 0)"]);
  expect((await row.boundingBox()).y).toBeCloseTo(edge, 0);
  const fade = await row.evaluate(el => {
    const paint = getComputedStyle(el, "::before");
    return { background: paint.backgroundColor, mask: paint.maskImage, bottom: parseFloat(paint.bottom) };
  });
  expect(fade.background).toBe(rest.background);
  expect(fade.mask).toContain("linear-gradient");
  expect(fade.bottom).toBeLessThanOrEqual(-12);
  await captureLayout(page, `pinned-${page.viewportSize().width}-${scroll.slice(1)}.png`);
  await rewind();
  expect((await look(head, parts)).line).toEqual(rest.line);
  return { ...rest, fade };
}

it.each(PLACES)("stands an agent's head where a task's stood, $preferred at $width px", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    const { agent, task } = await openBoth(page, basePath, { preferred,
      onAgent: head => compareDivider(page, head, PARTS.agent, ".rail-body", ".chat-msg.agent .thread-speaker"),
      onTask: head => compareDivider(page, head, PARTS.task, ".task-chat-scroll", ".task-chat-message .task-entry-head") });
    expectSameMenus(agent, task);
    expect([agent.watch, task.watch]).toEqual([null, null]);
    expect({ ...agent, bell: null, more: null }).toEqual({ ...task, bell: null, more: null });
    // The task header keeps the sizes it had before the two shared a sheet.
    expect([task.title.fontSize, task.title.left - task.head.left]).toEqual(width <= 720 ? ["19px", 14] : preferred === "two" ? ["17px", 20] : ["22px", 20]);
    expect(agent.background).toMatch(/^rgb\(/);
    expect(agent.blur).toBe("none");
    expect(agent.line[0]).toBe("1px");
    expect(agent.barLine).toBeNull();
  }, { width, height });
}, 60_000);

/** The bar's controls in order, each with whether a press reaches it, and what
 *  spills out of the head. */
const controls = (head, parts) => head.evaluate((node, parts) => {
  const box = node.getBoundingClientRect();
  const bar = node.querySelector(parts.bar);
  const pressed = [...bar.querySelectorAll("button, a[href]")].filter((part) => part.getClientRects().length && !part.closest(".splitmenu"))
    .map((part) => {
      const { left, right, top, bottom, width, height } = part.getBoundingClientRect();
      return { name: part.getAttribute("aria-label") || part.textContent.trim(), left, right, width, height,
        reached: part.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) };
    });
  const number = node.querySelector(".task-chat-crumb-number")?.getBoundingClientRect();
  return { pressed, number: number && number.right - number.left, numberWhole: number && number.right <= pressed.at(-1).left,
    project: node.querySelector(parts.project).getBoundingClientRect().width,
    inside: [...node.querySelectorAll("*")].filter((part) => part.getClientRects().length && !part.closest(".splitmenu, svg"))
      .every((part) => part.getBoundingClientRect().right <= box.right + 0.5),
    sideways: document.documentElement.scrollWidth > innerWidth };
}, parts);

it.each([{ preferred: "workspace", width: 320, height: 700 }, ...PLACES])(
  "keeps every control and the task's number beside long names, $preferred at $width px", async ({ preferred, width, height }) => {
    await session.withPage(async ({ page, basePath }) => {
      const { agent, task } = await openBoth(page, basePath, { preferred, names: LONG, pins: true,
        onAgent: async (head) => {
          await head.locator(".chat-head-device").waitFor();
          await captureLayout(page, `chat-headers-long-${preferred}-${width}-agent.png`);
          return controls(head, PARTS.agent);
        },
        onTask: async (head) => {
          await captureLayout(page, `chat-headers-long-${preferred}-${width}-task.png`);
          return controls(head, PARTS.task);
        } });
      const end = width <= 520 ? ["Close chat"] : preferred === "two" ? [] : ["Inbox layout"];
      const back = preferred === "two" ? [] : [expect.stringMatching(/^Back to Inbox/)];
      expect(task.pressed.map(({ name }) => name)).toEqual([...back, `Go to project ${LONG.project}`,
        "Pin to Inbox", expect.stringMatching(/^Notify me about/), "More task actions", "Open in project", ...end]);
      expect(agent.pressed.map(({ name }) => name).slice(-3 - end.length)).toEqual([
        "Pin to Inbox", expect.stringMatching(/^Notify me about/), "Conversation menu", ...end]);
      for (const head of [agent, task]) {
        expect(head).toMatchObject({ inside: true, sideways: false });
        expect(head.project).toBeGreaterThan(12);
        for (const [index, control] of head.pressed.entries()) {
          expect(control.reached, control.name).toBe(true);
          if (index) expect(control.left).toBeGreaterThanOrEqual(head.pressed[index - 1].right);
        }
      }
      expect(task.number).toBeGreaterThan(15);
      expect(task.numberWhole).toBe(true);
    }, { width, height });
  }, 60_000);

it.each(["light", "dark"].flatMap((theme) => PLACES.slice(0, 4).map((place) => ({ theme, ...place }))))(
  "starts the shade and the messages right below both heads, $preferred at $width px, $theme", async ({ theme, preferred, width, height }) => {
    await session.withPage(async ({ page, basePath }) => {
      // The scroller's first words, scrolled to the top, clear the head.
      const firstClears = (row) => async (head) => {
        await captureLayout(page, `chat-headers-${theme}-${preferred}-${width}-${row.includes("task") ? "task" : "agent"}.png`);
        await page.locator(row).first().evaluate((first) => {
          let scroller = first.parentElement;
          while (!/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
          scroller.scrollTop = 0;
        });
        await settle(page);
        const bottom = await head.evaluate((node) => node.getBoundingClientRect().bottom);
        const top = await page.locator(row).first().evaluate((node) => node.getBoundingClientRect().top);
        return { bottom, gap: top - bottom };
      };
      const { agent, task } = await openBoth(page, basePath, { preferred, theme,
        onAgent: firstClears(`${HOST} .thread-timeline > .chat-msg`), onTask: firstClears(`${HOST} .task-chat-message`) });
      expect(agent.bottom).toBeCloseTo(task.bottom, 0);
      for (const { gap } of [agent, task]) {
        expect(gap).toBeGreaterThan(0);
        // Only the day separates the two when there is no activity.
        expect(gap).toBeLessThan(75);
      }
    }, { width, height });
  }, 60_000);

// The heads are solid, so nothing holds a menu to the head's own width.
it.each(PLACES)("opens the same bell menu over both panels, $preferred at $width px", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    const opened = (kind) => async (head) => {
      const button = head.locator("[data-level-bell]");
      await button.click();
      await head.locator("[data-level-menu] .splitmenu").waitFor();
      await settle(page);
      await captureLayout(page, `chat-headers-bell-${preferred}-${width}-${kind}.png`);
      const seen = await head.evaluate((node) => {
        const menu = node.querySelector("[data-level-menu] .splitmenu");
        const { left, right, top, width, height } = menu.getBoundingClientRect();
        const panel = node.getBoundingClientRect();
        const bell = node.querySelector("[data-level-bell]").getBoundingClientRect();
        return { words: menu.innerText, icons: [...menu.querySelectorAll("svg")].map((icon) => icon.innerHTML),
          width: Math.round(width), height: Math.round(height), drop: Math.round(top - bell.bottom),
          inside: left >= panel.left - 1 && right <= panel.right + 1,
          reached: [...menu.querySelectorAll(".mi")].every((row) => {
            const box = row.getBoundingClientRect();
            return row.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2));
          }) };
      });
      await page.keyboard.press("Escape");
      return { ...seen, tooltip: await button.getAttribute("title") };
    };
    const { agent, task } = await openBoth(page, basePath, { preferred, onAgent: opened("agent"), onTask: opened("task") });
    expect(agent).toEqual(task);
    expect(agent).toMatchObject({ inside: true, reached: true, tooltip: "Notify me about: Messages & Alerts" });
  }, { width, height });
}, 60_000);

it.each(PLACES)("opens both menus over the panel they belong to, $preferred at $width px", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    const opened = (more, menu) => async (head) => {
      await head.locator(more).click();
      await head.locator(menu).waitFor();
      await settle(page);
      await captureLayout(page, `chat-headers-menu-${preferred}-${width}-${menu.includes("task") ? "task" : "agent"}.png`);
      const seen = await head.evaluate((node, menu) => {
        const { left, right, width } = node.querySelector(menu).getBoundingClientRect();
        const panel = node.getBoundingClientRect();
        const rows = [...node.querySelectorAll(`${menu} .mi`)].filter((row) => row.getClientRects().length);
        return { width, inside: left >= panel.left - 1 && right <= panel.right + 1, rows: rows.length,
          first: rows[0].contains(document.elementFromPoint((left + right) / 2, rows[0].getBoundingClientRect().top + 8)) };
      }, menu);
      await page.keyboard.press("Escape");
      return seen;
    };
    const { agent, task } = await openBoth(page, basePath, { preferred,
      onAgent: opened(PARTS.agent.more, ".rail-surface-menu .splitmenu"),
      onTask: opened(PARTS.task.more, ".task-meta-actions .splitbtn:has([data-task-more]) .splitmenu") });
    for (const menu of [agent, task]) {
      expect(menu).toMatchObject({ inside: true, first: true });
      expect(menu.rows).toBeGreaterThan(0);
      expect(menu.width).toBeLessThanOrEqual(400);
    }
  }, { width, height });
}, 60_000);
