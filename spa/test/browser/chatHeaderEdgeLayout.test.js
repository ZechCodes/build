import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, mountSidePanel, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT,
  sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { tracker: "src/core/trackerCache.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(modules));
const host = "#conversation-host";

async function seedConversations({ deviceId, projectId, agentId }) {
  const { cache, tracker } = window.__layoutModules;
  const now = new Date().toISOString();
  const notes = Array.from({ length: 32 }, (_, index) => `Message ${index + 1} about the chat header`);
  await cache.writeCached({ deviceId, entityId: "panel-project-run", kind: "thread", sub: agentId }, {
    items: notes.map((body, index) => ({ type: "message", data: { sequence: index + 1, role: "user", body, created_at: now, delivery_status: "seen" } })),
    deliveredSequence: notes.length,
  });
  const task = { id: "header-task", project_id: projectId, number: 80, title: "Chat header edge", watched: true,
    state: "open", status: "in_progress", created_at: now, updated_at: now };
  await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task,
    notes.map((body, index) => ({ type: "comment", id: `tc-${index}`, task_id: task.id,
      author: { kind: "user" }, body, created_at: now }))));
  await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([task], []));
}

async function corners(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopLeftRadius, style.borderTopRightRadius];
  });
}

it.each([
  { preferred: "one", width: 1180, expected: ["0px", "10px"] },
  { preferred: "workspace", width: 390, expected: ["0px", "0px"] },
  { preferred: "two", width: 1720, expected: ["10px", "10px"] },
])("matches the hosted chat corner in $preferred layout at $width px", async ({ preferred, width, expected }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await mountSidePanel(page, basePath, { preferred, motion: "reduce", modules });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      window.__layoutModules.layout.revealFace("list", { still: true });
    });
    await page.evaluate(seedConversations, {
      deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT, agentId: SIDE_PANEL_AGENTS[0],
    });
    await clickInboxChatTitle(page);
    const agentHead = page.locator(`${host}[data-conversation="agent"] .rail-head[data-hosted-chat-head]`);
    const message = page.locator(`${host} .thread-timeline > .chat-msg.user`).nth(10);
    await message.waitFor();
    // Put a tinted message under the solid head, near its upper edge.
    const overlap = await message.evaluate((row) => {
      const scroller = row.closest(".rail-body");
      const header = scroller.parentElement.querySelector(".rail-head").getBoundingClientRect();
      scroller.scrollTop += row.getBoundingClientRect().top - header.top + 3;
      const message = row.getBoundingClientRect();
      return { scroll: scroller.scrollTop, atLeft: message.left === header.left,
        overCorner: message.top < header.top && message.bottom > header.top + 10,
        tint: getComputedStyle(row).backgroundColor };
    });
    expect(overlap.scroll).toBeGreaterThan(0);
    expect(overlap).toMatchObject({ atLeft: true, overCorner: true });
    expect(overlap.tint).not.toBe("rgba(0, 0, 0, 0)");
    await captureLayout(page, `header-edge-${preferred}-${width}-dark-agent.png`);
    const agentCorners = await corners(agentHead);
    expect(await corners(page.locator(host))).toEqual(expected);
    expect(agentCorners).toEqual(expected);

    if (preferred !== "two") await page.getByRole("button", { name: "Back to Inbox" }).click();
    const taskRow = page.locator(`#inbox-list ${inboxTaskSelector("header-task")} button[data-conversation-key]`);
    const folded = page.locator('#inbox-list [data-inbox-group] > button[aria-expanded="false"]');
    while (!(await taskRow.count()) && await folded.count()) await folded.first().click();
    await taskRow.locator(".conversation-name").click();
    const taskHeader = page.locator(`${host}[data-conversation="task"] .task-chat-header`);
    await taskHeader.getByText("Chat header edge").waitFor();
    const taskScroll = page.locator(`${host} .task-chat-scroll`);
    expect(await taskScroll.evaluate((scroller) => {
      scroller.scrollTop = 100;
      return scroller.scrollTop;
    })).toBeGreaterThan(0);
    await captureLayout(page, `header-edge-${preferred}-${width}-dark-task.png`);
    expect(await corners(page.locator(host))).toEqual(expected);
    expect(await corners(taskHeader)).toEqual(["0px", "0px"]);
  }, { width, height: 760 });
}, 60_000);
