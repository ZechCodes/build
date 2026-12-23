import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  ...hostedLayoutModule,
};
const session = await useLayoutSession([], [Object.values(modules)]);

async function seedChat(header) {
  document.documentElement.dataset.theme = "dark";
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "layout-device", entityId = "layout-project", agentId = "layout-agent";
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const said = (sequence, role, body, details) => ({
    type: "message", data: { sequence, role, body, created_at: at(40 - sequence), ...details },
  });
  const lost = (operationId, status, body, attachments = []) => ({
    type: "message", data: {
      role: "user", provisional: true, operation_id: operationId, sequence: null, body, attachments,
      created_at: at(30), delivery_status: status,
      local_post: { address: { entityId, agentId, conversationId: agentId }, message: { body, attachments }, attempted: true, retryable: true },
    },
  });
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: entityId,
    agents: [{ id: agentId, topic: "Recover lost messages", provider: "codex_app_server", ordinal: 1, state: "idle" }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: entityId, name: "Build", project_id: entityId }]);
  await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
    deliveredSequence: 2,
    items: [
      said(1, "user", "Move the jump bars to the right edge.", { delivery_status: "seen" }),
      said(2, "agent", "Done. Both panel widths line up now."),
      lost("retry-me", "failed", "Please check the narrow layout as well."),
      lost("dismiss-me", "uncertain", "Never mind the last one."),
      lost("edit-me", "uncertain", "Here are my notes on the header spacing.", [{ path: "notes.txt", name: "notes.txt", size: 384, mime: "text/plain" }]),
    ],
  });
  await startFeed();
  window.__posts = [];
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId: entityId, openAgentId: agentId, hosted: true,
    headerLayout: () => header,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method !== "thread.post") return {};
      window.__posts.push(params);
      return new Promise(() => {});
    },
  });
}

it.each([
  { width: 1180, height: 840, header: "two-column" },
  { width: 390, height: 844, header: "single" },
])("shows a lost message's issue and recovers it at $width pixels", async ({ header, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, hostedShellHtml({ toolbar: "Build / Conversations" }), {
      basePath, styles: "#global-controls { visibility: hidden; }",
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedChat, header);
    page.setDefaultTimeout(10_000);
    const row = (text) => page.locator(".thread-message", { hasText: text });
    const press = (text, name) => row(text).getByRole("button", { name, exact: true }).click();
    const settled = () => page.evaluate(() => Promise.allSettled(document.getAnimations()
      .filter((animation) => animation.effect.getTiming().iterations !== Infinity).map((animation) => animation.finished)));
    // The second press of a double click, on whichever row moved under it.
    const pressAgain = async (text, name) => {
      const { x, y, width, height } = await row(text).getByRole("button", { name, exact: true }).boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
    };
    const capture = async (name) => {
      await settled();
      await captureLayout(page, `failed-message-${name}-${viewport.width}.png`);
    };

    const lost = row("Here are my notes");
    await lost.getByText("Delivery uncertain").waitFor();
    await capture("rows");
    expect(await lost.locator(".chat-avatar, .chat-author, time").count()).toBe(0);
    expect(await lost.getByText("Delivery uncertain").count()).toBe(1);
    expect(await lost.getByText("notes.txt").isVisible()).toBe(true);
    const box = (locator) => locator.boundingBox();
    const [icon, issue, normalIcon, normalName] = await Promise.all([
      box(lost.locator(".chat-issue-icon")), box(lost.locator(".chat-issue")),
      box(row("Move the jump bars").locator(".chat-avatar")), box(row("Move the jump bars").locator(".chat-author")),
    ]);
    expect(icon.x).toBe(normalIcon.x);
    expect(issue.x).toBe(normalName.x);
    expect(icon.y + icon.height / 2).toBeCloseTo(issue.y + issue.height / 2, 0);
    expect(await page.locator("#rail-body").evaluate((body) => body.scrollWidth - body.clientWidth)).toBe(0);

    await press("check the narrow layout", "Retry");
    const retried = page.locator(".thread-message").last();
    await expect.poll(() => retried.textContent()).toContain("check the narrow layout");
    expect(await retried.locator(".chat-author").textContent()).toBe("You");
    expect(await retried.locator("time").count()).toBe(1);
    expect(await retried.locator(".delivery-status").textContent()).toBe("Sending");
    expect(await row("check the narrow layout").count()).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__posts.map((post) => post.operation_id))).toEqual(["retry-me"]);
    await settled();
    await pressAgain("Never mind", "Retry");
    expect(await row("Never mind").getByText("Delivery uncertain").count()).toBe(1);
    expect(await page.evaluate(() => window.__posts.length)).toBe(1);
    await capture("retried");

    await press("Never mind", "Dismiss");
    await expect.poll(() => row("Never mind").count()).toBe(0);
    await pressAgain("Here are my notes", "Dismiss");
    await settled();
    expect(await row("Here are my notes").count()).toBe(1);

    await press("Here are my notes", "Edit");
    await expect.poll(() => row("Here are my notes").count()).toBe(0);
    const input = page.locator("#railinput");
    await expect.poll(() => input.evaluate((node) => document.activeElement === node)).toBe(true);
    expect(await input.inputValue()).toBe("Here are my notes on the header spacing.");
    expect(await page.locator(".rail-panel .composer-tray").getByRole("button", { name: /^notes\.txt, / }).isVisible()).toBe(true);
    expect(await page.evaluate(() => window.__posts.length)).toBe(1);
    await capture("edited");
  }, viewport);
}, 45_000);

async function storeAnUnconfirmedRecording() {
  const { cache: { readCached, writeCached } } = window.__layoutModules;
  const address = { deviceId: "layout-device", entityId: "layout-project", kind: "thread", sub: "layout-agent" };
  const { value: thread } = await readCached(address);
  const unconfirmed = {
    type: "message", data: {
      sequence: 3, role: "user", body: "What I said out loud", operation_id: "maybe-heard", delivery_status: "uncertain",
      created_at: new Date().toISOString(),
      attachments: [{ path: "voice.webm", name: "voice-message-2026-12-22-10-00-00.webm", size: 5, mime: "audio/webm" }],
    },
  };
  await writeCached(address, { ...thread, deliveredSequence: 3, items: [...thread.items, unconfirmed] });
}

it.each([
  { width: 1180, height: 840, header: "two-column" },
  { width: 390, height: 844, header: "single" },
])("copies a recording the agent may have heard to the draft at $width pixels", async ({ header, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, hostedShellHtml({ toolbar: "Build / Conversations" }), {
      basePath, styles: "#global-controls { visibility: hidden; }",
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedChat, header);
    await page.evaluate(storeAnUnconfirmedRecording);
    page.setDefaultTimeout(10_000);

    const row = page.locator(".thread-message", { hasText: "What I said out loud" });
    await row.getByText("The agent may already have received this recording.").waitFor();
    expect(await row.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
    expect(await page.locator("#rail-body").evaluate((body) => body.scrollWidth - body.clientWidth)).toBe(0);
    await captureLayout(page, `unconfirmed-recording-${viewport.width}.png`);

    await row.getByRole("button", { name: "Copy to draft", exact: true }).click();
    await expect.poll(() => page.locator("#railinput").inputValue()).toBe("What I said out loud");
    expect(await row.count()).toBe(1);
    expect(await page.evaluate(() => window.__posts)).toEqual([]);
  }, viewport);
}, 45_000);
