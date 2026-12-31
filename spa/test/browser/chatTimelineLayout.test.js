import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  ...hostedLayoutModule,
};
const session = await useLayoutSession([], [Object.values(modules)]);

async function seedChat({ header, secrets }) {
  document.documentElement.dataset.theme = "dark";
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "layout-device", entityId = "layout-project", agentId = "layout-agent";
  const address = { deviceId, entityId, kind: "thread", sub: agentId };
  const at = (sequence) => new Date(Date.now() - (100 - sequence) * 10_000).toISOString();
  const post = (sequence, role, body, details) => ({
    type: "message", data: { id: `m${sequence}`, sequence, role, body, created_at: at(sequence), ...details },
  });
  const long = "The jump bars should stay accessible while long paragraphs wrap to fit the chat panel.";
  const items = [
    post(1, "user", "Move the message jump bars to the right edge.", { secrets }),
    post(2, "user", "Please include attachments and follow-up messages in the layout check.", {
      attachments: [{ path: "layout-notes.txt", name: "layout-notes.txt", size: 384, mime: "text/plain" }],
    }),
    post(3, "agent", Array(5).fill(long).join(" "), {
      options: [{ id: "review", label: "Review the layout", message: "Review the layout" }],
    }),
    post(4, "agent", "I’ll check both panel widths."),
    post(5, "agent", "", { task_action: { action: "moved", task_id: "layout-task", number: 26, to: "in_progress" } }),
    post(6, "user", "The alignment check now covers both widths.", {
      from_agent: { id: "other-agent", name: "Layout reviewer", topic: "Review the panel", provider: "codex_app_server" },
    }),
    ...Array.from({ length: 15 }, (_, i) => [
      post(7 + 2 * i, "user", `Follow-up ${i + 1}`),
      post(8 + 2 * i, "agent", Array(i === 14 ? 16 : 4).fill(long).join("\n\n")),
    ]).flat(),
  ];
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: entityId,
    agents: [{ id: agentId, topic: "Align the chat timeline", provider: "codex_app_server", ordinal: 1, state: "idle" }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: entityId, name: "Build", project_id: entityId }]);
  await writeCached(address, { items, deliveredSequence: items.at(-1).data.sequence });
  await startFeed();
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId: entityId, openAgentId: agentId, hosted: true,
    headerLayout: () => header,
    call: async (method) => method === "models.list" ? { providers: [] } : {},
  });
}

const row = (page, sequence) => page.locator(`.thread-items > [data-sequence="${sequence}"]`);

async function geometry(page) {
  return page.evaluate(() => {
    const box = (node) => node.getBoundingClientRect();
    const select = (selector) => document.querySelector(selector);
    const scroller = select("#rail-body");
    const heading = box(select(".chat-head-title"));
    const bodies = [...scroller.querySelectorAll(".chat-msg .thread-body")];
    const textEdges = bodies.slice(0, 5).map((body) => {
      const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let first = text.nextNode();
      while (!first.textContent.trim()) first = text.nextNode();
      const range = new Range();
      range.selectNodeContents(first);
      return range.getBoundingClientRect().left;
    });
    const speakers = [...scroller.querySelectorAll(".chat-msg:not(.thread-continues)")].slice(0, 3).map((row) => {
      const avatar = box(row.querySelector(".chat-avatar"));
      const head = box(row.querySelector(".chat-msg-head, .thread-from"));
      const time = box(row.querySelector(".chat-time"));
      const body = box(row.querySelector(".thread-body"));
      return { x: avatar.left, size: avatar.width, avatarCenter: avatar.top + avatar.height / 2,
        headCenter: head.top + head.height / 2, headRight: head.right, timeRight: time.right, bodyTop: body.top, headBottom: head.bottom };
    });
    const scrollerLeft = box(scroller).left + scroller.clientLeft;
    const userEdges = [...scroller.querySelectorAll(".thread-timeline > .chat-msg.user")].slice(0, 2)
      .map((row) => [box(row).left, box(row).right]);
    const tick = box(select(".thread-user-tick"));
    const railRight = box(scroller).left + scroller.clientLeft + scroller.clientWidth;
    const contentRight = Math.max(...[...scroller.querySelectorAll(".thread-comment-card, .thread-attachment, .thread-quiet-row, .thread-post-actions, .thread-options")]
      .map((item) => box(item).right));
    const attachment = box(select(".thread-attachment"));
    const activity = box(select(".thread-quiet-row"));
    return {
      heading: heading.left, textEdges, speakers, tick: { left: tick.left, right: tick.right, width: tick.width },
      scrollerLeft, railRight, userEdges, contentRight, attachment: attachment.left, activity: activity.left,
      scrollbar: scroller.offsetWidth - scroller.clientWidth, horizontalOverflow: scroller.scrollWidth - scroller.clientWidth,
    };
  });
}

it.each([
  { width: 1180, height: 840, header: "two-column" },
  { width: 390, height: 844, header: "single" },
])("aligns chat and keeps jump controls usable at $width pixels", async ({ header, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, hostedShellHtml({ toolbar: "Build / Conversations" }), {
      basePath, styles: "#global-controls { visibility: hidden; } #rail-body { scrollbar-gutter: stable; } #rail-body::-webkit-scrollbar { width: 12px; }",
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedChat, { header });
    page.setDefaultTimeout(10_000);
    const scroller = page.locator("#rail-body");
    await row(page, 36).waitFor();
    await scroller.evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
    const tick = (index) => page.getByRole("navigation", { name: "Your messages" }).locator(`[data-user-tick-index="${index}"]`);
    const firstTick = tick(0);
    await firstTick.waitFor();
    await captureLayout(page, `chat-timeline-${viewport.width}.png`);

    const measured = await geometry(page);
    expect(measured.textEdges).toEqual(Array(5).fill(measured.heading));
    expect(measured.attachment).toBe(measured.heading);
    expect(measured.activity).toBe(measured.heading);
    for (const speaker of measured.speakers) {
      expect(speaker.x).toBe(measured.heading);
      expect(speaker.size).toBeLessThan(20);
      expect(speaker.avatarCenter).toBeCloseTo(speaker.headCenter, 0);
      expect(speaker.timeRight).toBeLessThanOrEqual(speaker.headRight);
      expect(speaker.bodyTop).toBeGreaterThanOrEqual(speaker.headBottom);
    }
    for (const sequence of [2, 4]) {
      const continuation = row(page, sequence);
      expect(await continuation.locator(".chat-avatar").isVisible()).toBe(false);
      expect(await continuation.locator(".chat-msg-head").isVisible()).toBe(false);
    }
    expect(await row(page, 3).locator(".thread-body").evaluate((body) => body.offsetHeight))
      .toBeGreaterThan(await row(page, 4).locator(".thread-body").evaluate((body) => body.offsetHeight));
    if (process.env.BUILD_LAYOUT_SCREENSHOTS) console.info(JSON.stringify({ viewport: viewport.width, ...measured }));
    for (const [left, right] of measured.userEdges) {
      expect(left).toBe(measured.scrollerLeft);
      expect(right).toBeCloseTo(measured.railRight, 0);
    }
    expect(measured.horizontalOverflow).toBe(0);
    expect(measured.scrollbar).toBeGreaterThan(0);
    expect(measured.tick.width).toBeGreaterThanOrEqual(28);
    expect(measured.tick.left - measured.contentRight).toBeGreaterThanOrEqual(2);
    expect(measured.railRight - measured.tick.right).toBeGreaterThan(3);
    expect(measured.railRight - measured.tick.right).toBeLessThan(12);

    const fourthTick = tick(3);
    const bar = fourthTick.locator("span");
    const initialWidth = (await bar.boundingBox()).width;
    await fourthTick.hover({ position: { x: 2, y: 12 } });
    await expect.poll(async () => (await bar.boundingBox()).width).toBeGreaterThan(initialWidth);
    await fourthTick.click({ position: { x: 2, y: 12 } });
    await expect.poll(() => fourthTick.getAttribute("aria-current")).toBe("location");
    await expect.poll(() => row(page, 9).evaluate((node) => {
      const body = node.closest(".rail-body");
      const header = node.closest(".rail-panel").querySelector(".rail-head").getBoundingClientRect().bottom;
      // Reading starts below the head and the activity pill's room under it (#261).
      const readingTop = body.getBoundingClientRect().top + parseFloat(getComputedStyle(body).scrollPaddingTop);
      return Math.abs(node.getBoundingClientRect().top - Math.max(header, readingTop));
    })).toBeLessThan(2);
    await page.keyboard.press("Tab");
    const fifthTick = tick(4);
    expect(await fifthTick.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Enter");
    await expect.poll(() => fifthTick.getAttribute("aria-current")).toBe("location");
    const bottomScroll = () => scroller.evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
    await bottomScroll();
    await expect.poll(() => tick(16).getAttribute("aria-current", { timeout: 1000 })).toBe("location");
    expect(await scroller.locator(".thread-user-tick").count()).toBe(12);
  }, viewport);
}, 45_000);

it("updates a cached sent secret at its deadline while the conversation is open", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, hostedShellHtml({ toolbar: "Build / Conversations" }), { basePath });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    const { now, today, tomorrow } = await page.evaluate(() => ({
      now: new Date(2026, 11, 19, 12).toISOString(),
      today: new Date(2026, 11, 19, 13, 11).toISOString(),
      tomorrow: new Date(2026, 11, 20, 9, 30).toISOString(),
    }));
    await page.clock.install({ time: new Date(now) });
    await page.evaluate(seedChat, { header: "single", secrets: [
      { secret_id: "sec_today", name: "TODAY", scope: "agent", ttl_seconds: 3600, expires_at: today },
      { secret_id: "sec_tomorrow", name: "TOMORROW", scope: "project", ttl_seconds: 86400, expires_at: tomorrow },
      { secret_id: "sec_open", name: "OPEN", scope: "environment", ttl_seconds: null, expires_at: null },
    ] });
    const chips = row(page, 1).locator(".thread-secret-chip");
    await chips.first().waitFor();
    const label = async index => (await chips.nth(index).textContent()).trim();
    expect(await label(0)).toBe("TODAY · Agent · Expires 1:11 PM");
    expect(await label(1)).toBe("TOMORROW · Project · Expires Dec 20 at 9:30 AM");
    expect(await label(2)).toBe("OPEN · Environment · No expiry");
    const fullDate = await page.evaluate(date =>
      new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" }).format(new Date(date)), today);
    const clock = chips.first().locator("time");
    const cdp = await page.context().newCDPSession(page);
    const accessibleNames = async () => (await cdp.send("Accessibility.getFullAXTree")).nodes
      .map(node => node.name?.value);
    expect(await clock.getAttribute("title", { timeout: 3000 })).toBe(fullDate);
    expect(await accessibleNames()).toContain(`Expires ${fullDate}`);

    // The view stays mounted and receives no cache or connection event.
    await page.clock.fastForward(72 * 60_000);
    await expect.poll(() => label(0)).toBe("TODAY · Agent · Expired 1:11 PM");
    expect(await clock.getAttribute("title", { timeout: 3000 })).toBe(fullDate);
    expect(await accessibleNames()).toContain(`Expired ${fullDate}`);
  }, { width: 390, height: 844 });
}, 30_000);
