import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

async function paintChat(page, basePath, theme) {
  await mountLayout(page, '<main id="chat"></main>', {
    basePath,
    styles: "body { background: var(--chat); } #chat { max-width: 740px; margin: auto; }",
  });
  await loadBrowserModules(page, {
    thread: "src/core/thread.js",
    task: "src/core/taskChatRender.js",
    cardStyles: "src/styles/tasks.css",
    taskStyles: "src/styles/taskChat.css",
  }, basePath);
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
    const { thread, task } = window.__layoutModules;
    const createdAt = "2026-12-18T15:00:00Z";
    const now = new Date("2026-12-18T15:00:30Z");
    const user = { kind: "user" };
    const agent = { kind: "agent", agent_id: "agent-1", identity: { provider: "claude" } };
    const attachment = { path: "attachments/layout-notes.txt", name: "layout-notes.txt", mime: "text/plain", size: 312 };
    const messages = [
      { role: "user", body: "Can you check the chat column on a phone? The message and attachments should fit without horizontal scrolling." },
      { role: "user", body: "Please check that this long identifier wraps.\n\n" + "PreviewBuildArtifact".repeat(7), attachments: [attachment] },
      { role: "agent", body: "The identifier wraps and the message column stays aligned." },
      { role: "user", from_agent: { id: "agent-2", topic: "Layout review" }, body: "The attachment tile is easy to reach." },
      { role: "user", body: "Thanks." },
    ];
    const items = messages.map((data, i) => ({
      type: "message", data: { ...data, sequence: i + 1, created_at: createdAt, delivery_status: "seen" },
    }));
    const taskMessage = (actor, body, key) => task.taskChatItemHtml({
      type: "message", key, actor, head: true, row: { key, at: createdAt, body },
    }, { now, domId: "discussion", agentLabels: { "agent-1": "Claude" } });
    document.querySelector("#chat").innerHTML = thread.threadHtml({ id: "preview", items }, {
      now, unreadFrom: 3, speakers: { agent: { name: "Claude", provider: "claude" } },
    }) + `<section class="task-chat"><div class="task-chat-scroll"><ol class="task-chat-transcript">${taskMessage(user, "The mobile layout is ready to review.", "user")}${taskMessage(agent, "I’ll verify the attachment and theme styling.", "agent")}</ol></div></section>`;
  }, theme);
}

function textContrast(row) {
  const canvas = document.createElement("canvas");
  const colors = canvas.getContext("2d", { willReadFrequently: true });
  const luminance = (cssColor) => {
    colors.fillStyle = cssColor;
    colors.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...colors.getImageData(0, 0, 1, 1).data].slice(0, 3).map((byte) => {
      const channel = byte / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const background = luminance(getComputedStyle(row).backgroundColor);
  const text = luminance(getComputedStyle(row.querySelector(".thread-body")).color);
  return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
}

it.each([["dark", 1180], ["dark", 320], ["light", 1180], ["light", 320]])("keeps user chat readable and aligned in %s at %ipx", async (theme, width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await paintChat(page, basePath, theme);
    await captureLayout(page, `user-chat-${theme}-${width}.png`);
    const user = page.locator(".chat-msg.user").first();
    const continuation = page.locator(".chat-msg.user.thread-continues");
    const card = continuation.locator(".thread-comment-card");
    expect(await user.locator(".chat-avatar.is-user svg.lucide-user").isVisible()).toBe(true);
    expect(await continuation.locator(".chat-avatar").isVisible()).toBe(false);
    expect(await card.locator(".thread-attachments button").isVisible()).toBe(true);

    const color = (locator) => locator.evaluate((node) => getComputedStyle(node).backgroundColor);
    const tint = await color(user);
    const transcript = await page.locator(".thread-timeline").boundingBox();
    for (const row of await page.locator(".thread-timeline > .chat-msg.user").all()) {
      const box = await row.boundingBox();
      expect([box.x, box.width]).toEqual([transcript.x, transcript.width]);
      expect(await color(row)).toBe(tint);
      expect(await color(row.locator(".thread-comment-card"))).toBe("rgba(0, 0, 0, 0)");
      expect(await row.getByRole("status", { name: "Seen by the agent" }).isVisible()).toBe(true);
    }
    expect(await page.locator(".thread-unread-line").isVisible()).toBe(true);
    expect(tint).not.toBe("rgba(0, 0, 0, 0)");
    expect(await continuation.evaluate(textContrast)).toBeGreaterThanOrEqual(4.5);
    expect(await color(page.locator(".task-chat-user-body"))).toBe(tint);
    expect(await color(page.locator(".chat-msg.agent .thread-comment-card"))).not.toBe(tint);
    expect(await color(page.locator(".chat-msg.from-agent .thread-comment-card"))).not.toBe(tint);
    expect(await color(user.locator(".chat-avatar"))).toBe("rgb(90, 255, 194)");
    const avatar = await user.locator(".chat-avatar").boundingBox();
    const glyph = await user.locator(".chat-avatar svg").boundingBox();
    expect(glyph.x + glyph.width / 2).toBe(avatar.x + avatar.width / 2);
    expect(glyph.y + glyph.height / 2).toBe(avatar.y + avatar.height / 2);
    const firstBody = await user.locator(".thread-body").boundingBox();
    const body = await card.locator(".thread-body").boundingBox();
    const agentBody = await page.locator(".chat-msg.agent .thread-body").boundingBox();
    const cardBox = await card.boundingBox();
    expect(body.x).toBe(firstBody.x);
    expect(body.x).toBe(agentBody.x);
    expect(body.x - cardBox.x).toBe(6);
    // The tint holds the head and the delivery line off its edges (#1718).
    for (const row of [user, continuation]) {
      const rowBox = await row.boundingBox();
      const firstContent = await row.locator(".chat-msg-head:visible, .thread-comment-card").first().boundingBox();
      const footer = await row.locator(".thread-message-footer").boundingBox();
      expect(firstContent.y - rowBox.y).toBe(10);
      expect(rowBox.y + rowBox.height - (footer.y + footer.height)).toBe(12);
    }
    expect(await page.locator("#chat").evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(width);
    await page.keyboard.press("Tab");
    const attachment = card.locator(".thread-attachments button");
    await attachment.focus();
    expect(await attachment.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    const selected = await card.locator(".thread-body p").first().evaluate((node) => {
      const selection = window.getSelection();
      selection.selectAllChildren(node);
      return selection.toString();
    });
    expect(selected).toBe("Please check that this long identifier wraps.");
  }, { width, height: width < 400 ? 940 : 770, deviceScaleFactor: 2 });
});
