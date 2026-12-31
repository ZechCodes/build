import { expect, it } from "vitest";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const uiModules = { ui: "src/core/localUiState.js", store: "src/core/localUiStore.js" };
const session = await useLayoutSession([], [...chatMenuModuleGroups, uiModules].map(Object.values));
const layouts = [{ width: 390, height: 844, hasTouch: true }, { width: 1180, height: 840 }]
  .flatMap((size) => ["light", "dark"].map((theme) => ({ ...size, theme })));

const reviewer = { id: "review-agent", name: "Review agent", owner: { kind: "project", id: "menu-project", name: "Build" } };
const report = "The retry now stops on a permanent failure, keeps the most recent error with the queued job, and reports why processing stopped.";
const message = (sequence, data) => ({ type: "message", data: { id: `m${sequence}`, sequence, ...data } });
const activity = (sequence, summary) => ({ type: "tool_use", data: { sequence, event: "tool_use", summary } });
const extraItems = [
  activity(3, "Read src/queue/retry.js"),
  message(4, { role: "user", from_agent: reviewer, body: `${report}\n\nSee [the retry notes](https://example.com/retry).`,
    attachments: [{ path: "/evidence/retry.log", name: "retry.log", mime: "text/plain", size: 40 }] }),
  message(5, { role: "agent", sent_to: reviewer, body: "Thanks for checking the retry behavior.\n\nI’ll add a test for permanent failures." }),
  activity(6, "Run the retry tests"),
];

const trigger = (page) => page.getByRole("button", { name: "Conversation menu" });
const detail = (page) => page.getByRole("group", { name: "Detail", exact: true });
const activitySwitch = (page) => detail(page).getByRole("switch", { name: "Activity", exact: true });
const messagesSwitch = (page) => detail(page).getByRole("switch", { name: /^Messages\b/ });
const compactMessage = (page, sequence) => page.locator(`.thread-items details.thread-compact-message[data-sequence="${sequence}"]`);
const summary = (page, sequence) => compactMessage(page, sequence).locator("summary.thread-activity-line");

const readRows = (page) => page.locator("#rail-body .thread-items").evaluate((items) => ({
  dialogue: items.querySelectorAll(':scope > .thread-message:is(.agent,.user)').length,
  activity: items.querySelectorAll('.thread-event[data-sequence="6"]').length,
  arrived: items.querySelectorAll(":scope > .thread-message.from-agent").length,
  sent: items.querySelectorAll(":scope > .thread-message.thread-sent").length,
  compact: items.querySelectorAll(".thread-compact-message").length,
}));

async function expectDetail(page, { activity, messages, compact = 0 }) {
  expect(await detail(page).isVisible()).toBe(true);
  await expect.poll(() => activitySwitch(page).getAttribute("aria-checked")).toBe(String(activity));
  await expect.poll(() => messagesSwitch(page).getAttribute("aria-checked")).toBe(String(messages));
  await expect.poll(() => readRows(page)).toEqual({
    dialogue: 2, activity: Number(activity), arrived: Number(messages), sent: Number(messages), compact,
  });
}

async function expectSingleLine(line, text, phone) {
  expect(await line.innerText()).toContain(text);
  expect(await line.locator(".thread-event-icon svg").count()).toBe(1);
  const measured = await line.evaluate((element) => {
    const text = element.querySelector(".thread-activity-text");
    const style = getComputedStyle(text);
    return {
      clipped: text.scrollWidth > text.clientWidth,
      ellipsis: style.textOverflow,
      singleLine: text.getBoundingClientRect().height <= parseFloat(style.lineHeight) + 1,
      sideways: element.closest("#rail-body").scrollWidth > element.closest("#rail-body").clientWidth,
    };
  });
  expect(measured).toMatchObject({ ellipsis: "ellipsis", singleLine: true, sideways: false });
  if (phone) expect(measured.clipped).toBe(true);
}

it.each(layouts)("shows the four detail settings at $width px in $theme", async ({ theme, ...size }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountChatMenu(page, basePath, "detail", { theme, bigCounts: false, extraItems,
      names: { workspace: "retry-policy", agent: "Queue worker" } });
    const press = (control) => size.hasTouch ? control.tap() : control.click();

    await press(trigger(page));
    await settled(page);
    expect(await detail(page).getByRole("switch").count()).toBe(2);
    expect(await detail(page).getByRole("menuitemradio").count()).toBe(0);
    await expectDetail(page, { activity: true, messages: true });

    await press(activitySwitch(page));
    await expectDetail(page, { activity: false, messages: true });
    await press(messagesSwitch(page));
    await expectDetail(page, { activity: false, messages: false });

    await messagesSwitch(page).focus();
    await page.keyboard.press("ArrowUp");
    expect(await activitySwitch(page).evaluate((row) => document.activeElement === row)).toBe(true);
    await page.keyboard.press("Space");
    await expectDetail(page, { activity: true, messages: false, compact: 2 });
    expect(await activitySwitch(page).evaluate((row) => document.activeElement === row)).toBe(true);
    await page.keyboard.press("Escape");
    expect(await detail(page).isVisible()).toBe(false);
    expect(await trigger(page).evaluate((button) => document.activeElement === button)).toBe(true);

    const incoming = compactMessage(page, 4);
    const outgoing = compactMessage(page, 5);
    expect(await incoming.evaluate((row) => [...row.closest(".thread-activity-run-list").children]
      .map((item) => item.dataset.sequence))).toEqual(["3", "4", "5", "6"]);
    const incomingLine = summary(page, 4);
    await expectSingleLine(incomingLine, "From Review agent", size.hasTouch);
    expect(await incomingLine.innerText()).toContain("The retry now stops");
    expect(await summary(page, 5).innerText()).toContain("To Review agent");
    expect(await incoming.getByRole("link", { name: "the retry notes" }).isVisible()).toBe(false);
    await press(incomingLine);
    expect(await incoming.evaluate((row) => row.querySelector(".thread-speaker").getBoundingClientRect().top
      - row.querySelector("summary").getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);
    expect(await incoming.getByRole("link", { name: "the retry notes" }).getAttribute("href")).toBe("https://example.com/retry");
    expect(await incoming.getByTitle("Open retry.log").isVisible()).toBe(true);
    expect(await incoming.getByRole("button", { name: "Copy message" }).getAttribute("data-copy-text")).toContain(report);

    await press(summary(page, 5));
    expect(await outgoing.getByText("I’ll add a test for permanent failures.", { exact: true }).isVisible()).toBe(true);
    await press(incomingLine);
    expect(await incoming.getByRole("link", { name: "the retry notes" }).isVisible()).toBe(false);
    expect(await outgoing.evaluate((row) => row.open)).toBe(true);
  }, size);
}, 30_000);

it("keeps asks and alerts visible and jumps from a reply into the unread activity run", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reply = message(7, { role: "agent", body: "The regression test is ready.",
      reply_to: { message_id: "m5", sequence: 5, author: "Queue worker", excerpt: "Thanks for checking the retry behavior." } });
    const alert = message(8, { role: "user", from_agent: reviewer, body: "The staging queue needs attention.",
      alert: { id: "queue-alert", kind: "update", state: "open", holder: { kind: "user" } } });
    const ask = message(9, { role: "user", from_agent: reviewer, body: "Should we rerun the staging checks?",
      options: [{ id: "yes", label: "Rerun checks" }, { id: "no", label: "Later" }] });
    await mountChatMenu(page, basePath, "unread detail", { theme: "light", bigCounts: false,
      agentOver: { read_through_sequence: 4, unread_count: 2 }, extraItems: [...extraItems, reply, alert, ask] });

    await trigger(page).click();
    await messagesSwitch(page).click();
    const unread = page.locator(".thread-unread-line");
    const unreadStartsAt = () => unread.evaluate(({ nextElementSibling: row }) =>
      row.matches(".thread-activity-run") ? "activity" : row.dataset.sequence);
    await expect.poll(unreadStartsAt).toBe("activity");

    await activitySwitch(page).click();
    await expect.poll(unreadStartsAt).toBe("7");
    await activitySwitch(page).click();
    await expect.poll(unreadStartsAt).toBe("activity");
    await page.keyboard.press("Escape");

    expect(await page.locator('.thread-message[data-sequence="8"] [data-alert-message-mark]').innerText()).toContain("Update");
    expect(await page.getByRole("button", { name: "Rerun checks" }).isEnabled()).toBe(true);
    const outgoing = compactMessage(page, 5);
    expect(await outgoing.isVisible()).toBe(false);
    await page.locator('[data-quote-jump="5"]').click();
    await outgoing.locator(".thread-message-target").waitFor();
    expect(await outgoing.evaluate((row) => row.open)).toBe(true);
    expect(await outgoing.getByText("I’ll add a test for permanent failures.", { exact: true }).isVisible()).toBe(true);
  });
}, 30_000);

it.each([
  { level: "all", activity: true, messages: true },
  { level: "messages", activity: false, messages: true },
  { level: "agent", activity: false, messages: false },
])("restores a saved $level preference to the corresponding switches", async ({ level, activity, messages }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountChatMenu(page, basePath, "saved detail", { theme: "light", bigCounts: false, extraItems });
    await loadBrowserModules(page, uiModules, basePath);
    await page.evaluate(async (level) => {
      const { ui, store } = window.__layoutModules;
      const address = ui.uiAddress({ deviceId: "menu-device", entityId: "menu-run", view: "thread", kind: "filter",
        sub: "conversation-menu-agent" });
      await store.writeUiRecord(address, { level });
      window.__standMenuRail();
    }, level);
    await trigger(page).click();
    await settled(page);
    await expectDetail(page, { activity, messages });
  });
}, 30_000);
