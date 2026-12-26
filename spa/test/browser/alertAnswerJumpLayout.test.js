// The agent chat can have the answer before it has the history it quotes.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountLongChat, readsIn } from "./longChatSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 60_000);
afterAll(() => session?.close());

it("puts a cached answer at its own time and loads the older ask only on a quote press", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const answer = alertOf({
      id: "answered", state: "answered", text: "Which preview should we use?",
      place: { project_id: "mark-project", agent_id: "mark-agent" },
      source: { kind: "agent", entity_id: "mark-run", agent_id: "mark-agent", message_id: "message-40" },
      created_at: "2026-01-01T00:40:00Z",
      resolution: { by: { kind: "user" }, at: "2026-01-01T06:39:30Z", text: "The second preview" },
    });
    await mountLongChat(page, basePath, { total: 401, every: 20, alerts: [answer] });
    const row = page.locator('#rail-body [data-alert-answer="answered"]');
    await row.waitFor({ timeout: 5000 });
    expect(await row.innerText()).toContain(answer.resolution.text);
    expect(await row.evaluate((el) => el.nextElementSibling.dataset.sequence)).toBe("400");
    const ask = page.locator('#rail-body .thread-message[data-sequence="40"]');
    expect(await ask.count()).toBe(0);
    expect(await readsIn(page, "thread.page")).toEqual([]);
    const quote = row.locator("[data-quote-jump]");
    expect(await quote.innerText()).toContain(answer.text);
    await quote.click();
    await page.locator('#rail-body .thread-message-target[data-sequence="40"]').waitFor();
    expect((await readsIn(page, "thread.page")).length).toBeGreaterThan(0);
    expect(await row.count()).toBe(1);
    const back = ask.locator("[data-answer-jump]");
    expect(await back.textContent()).toBe("Answered · The second preview");
    await back.click();
    await page.locator('#rail-body .alert-answer-target[data-alert-answer="answered"]').waitFor();
    expect(await row.evaluate((el) => el === document.activeElement)).toBe(true);
  }, { width: 320, height: 760, hasTouch: true });
}, 60_000);
