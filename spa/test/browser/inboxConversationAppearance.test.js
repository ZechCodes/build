import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import {
  ASK_TASK, WATCH_DEVICE, WATCH_PROJECT, disposeWatchedTaskInbox, mountWatchedTaskInbox,
} from "./watchedTaskInboxSeed.mjs";

async function seedConversationExamples(page, theme) {
  await page.evaluate(async ({ theme, deviceId, projectId, taskId }) => {
    const { cache, tracker, inbox } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    const feedAddress = { deviceId, entityId: "", kind: "feed" };
    const feed = (await cache.readCached(feedAddress)).value;
    const [projectAgentRow] = feed.items;
    // None of them is the project's own agent, which would wear the project's icon.
    const codex = { ...projectAgentRow.agents[0], project_role: "worker" };
    const claude = { ...codex, id: "claude-reviewer", ordinal: 2, provider: undefined, name: "Claude Code review" };
    const openCode = { ...codex, id: "opencode-agent", ordinal: 3, provider: "opencode", name: "OpenCode review" };
    const row = { ...projectAgentRow, pinned_agent_id: null, agents: [{ ...codex, name: "Codex implementation" }, claude, openCode] };
    await cache.writeCached({ deviceId, entityId: row.entity_id, kind: "row" }, row);
    await cache.writeCached(feedAddress, { ...feed, items: [row], runs: [row] });

    const task = window.__watchedTaskFixture.find((item) => item.id === taskId);
    const minute = Date.parse(task.created_at);
    const note = (index, author, body) => ({
      type: "comment", id: `tc-comparison-${index}`, task_id: taskId, author, body,
      created_at: new Date(minute + index * 60_000).toISOString(),
    });
    const timeline = [
      note(0, { kind: "user" }, "Please check the provider icons in the Inbox."),
      note(1, { kind: "user" }, "Keep each task comment readable on a narrow screen."),
      note(2, { kind: "agent", agent_id: codex.id }, "The task discussion now has one card per comment."),
    ];
    window.__comparisonTask = { title: task.title, timeline };
    await tracker.writeTaskRecord(deviceId, projectId, taskId, tracker.taskRecord(task, timeline));
    window.__resolveClaudeProvider = async () => {
      const current = (await cache.readCached(feedAddress)).value;
      const [previous] = current.items;
      const updated = { ...previous, agents: previous.agents.map((agent) => (
        agent.id === claude.id ? { ...agent, provider: "claude_adk" } : agent
      )) };
      await cache.writeCached({ deviceId, entityId: row.entity_id, kind: "row" }, updated);
    };
    inbox.setInboxView("inbox");
  }, { theme, deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, taskId: ASK_TASK });
}

const cardMetrics = (card) => {
  const { borderRadius, padding } = getComputedStyle(card);
  const { fontSize } = getComputedStyle(card.querySelector(".task-entry-head"));
  return { borderRadius, padding, fontSize };
};

async function paintWorkspaceDiscussion(page, basePath) {
  await mountLayout(page, '<main class="task-page" id="workspace-discussion"></main>', {
    basePath, preserveDocument: true, styles: "#workspace-discussion { max-width: 720px; margin: 0 auto; padding: 20px; }",
  });
  await loadBrowserModules(page, {
    render: "src/core/trackerTaskRender.js", timeline: "src/core/trackerTimeline.js", styles: "src/styles/tasks.css",
  }, basePath);
  await page.evaluate(() => {
    const { render, timeline } = window.__layoutModules;
    const { title, timeline: entries } = window.__comparisonTask;
    const page = document.querySelector("#workspace-discussion");
    const heading = document.createElement("h2");
    heading.textContent = title;
    page.append(heading);
    page.insertAdjacentHTML("beforeend", render.timelineHtml(timeline.timelineRows(entries), {}));
  });
}

it.each([
  { theme: "light", width: 1280, height: 760 },
  { theme: "dark", width: 1280, height: 760 },
  { theme: "light", width: 390, height: 760 },
  { theme: "dark", width: 390, height: 760 },
])("compares Inbox artwork, task cards and agent messages in $theme at $width px", async ({ theme, width, height }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await mountWatchedTaskInbox(page, basePath, { agentChat: true });
    let chatCard;
    try {
      await seedConversationExamples(page, theme);
      const desktop = width > 900;
      if (desktop) {
        await page.getByRole("button", { name: /inbox layout/i }).first().click();
        await page.getByText("Two columns", { exact: true }).click();
      }

      const list = page.locator("#inbox-list[data-view=inbox]");
      await list.waitFor();
      const idle = list.getByRole("button", { name: /^Idle/i });
      if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
      const codex = list.locator(".conversation-row").filter({ hasText: "Codex implementation" });
      const claude = list.locator(".conversation-row").filter({ hasText: "Claude Code review" });
      const task = list.locator(inboxTaskSelector(ASK_TASK));
      const claudeButton = claude.locator("button[data-conversation-key]");
      await claude.locator('[data-harness-icon="unknown"]').waitFor();
      await claudeButton.focus();
      await claudeButton.evaluate((button) => { window.__focusedProviderRow = button; });
      await page.evaluate(() => window.__resolveClaudeProvider());
      await claude.locator('[data-harness-icon="claude_adk"]').waitFor();
      expect(await claudeButton.evaluate((button) => button === window.__focusedProviderRow && button === document.activeElement)).toBe(true);
      for (const [row, provider] of [[codex, "codex"], [claude, "claude_adk"]]) {
        const icon = row.locator(`.conversation-icon [data-harness-icon="${provider}"] svg`);
        await icon.waitFor();
        const box = await icon.boundingBox();
        expect([box.width, box.height]).toEqual([15, 15]);
      }
      const openCode = list.locator('.conversation-icon [data-harness-icon="opencode"]');
      expect(await openCode.locator(`.rail-harness-icon-${theme}`).isVisible()).toBe(true);
      expect(await openCode.locator(`.rail-harness-icon-${theme === "dark" ? "light" : "dark"}`).isVisible()).toBe(false);
      expect(await task.locator(".conversation-icon svg.lucide-square-check").isVisible()).toBe(true);
      await captureLayout(page, `conversation-appearance-${theme}-${width}-inbox.png`);

      await task.locator("button[data-conversation-key]").click();
      const chat = page.locator("#task-chat");
      const cards = chat.locator(".task-chat-message > .task-comment-card");
      await expect.poll(() => cards.count()).toBe(3);
      expect(await cards.locator(".task-entry-head time").count()).toBe(3);
      expect(await cards.nth(1).getByText("Keep each task comment readable on a narrow screen.").isVisible()).toBe(true);
      expect(await chat.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(await chat.evaluate((el) => el.clientWidth));
      chatCard = await cards.last().evaluate(cardMetrics);
      await captureLayout(page, `conversation-appearance-${theme}-${width}-task.png`);

      if (!desktop) await page.locator("[data-task-chat-back]").click();
      await codex.locator("button[data-conversation-key]").click();
      const agent = page.locator("#agent-rail");
      await agent.getByText("Agent response", { exact: true }).waitFor();
      expect(await agent.locator(".chat-msg.agent .thread-body").count()).toBe(1);
      expect(await agent.locator(".task-comment-card").count()).toBe(0);
      await captureLayout(page, `conversation-appearance-${theme}-${width}-agent.png`);
    } finally {
      await disposeWatchedTaskInbox(page);
    }

    await paintWorkspaceDiscussion(page, basePath);
    const workspaceCard = page.locator("#workspace-discussion .task-comment-card").last();
    expect(await workspaceCard.evaluate(cardMetrics)).toEqual(chatCard);
    await captureLayout(page, `conversation-appearance-${theme}-${width}-workspace.png`);
  }, { width, height, hasTouch: width < 400 });
}, 60_000);
