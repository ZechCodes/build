// A reply sits beside ordinary agent messages. On a phone the question
// uses the free space above it without taking taps from the answer.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountLongChat } from "./longChatSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 60_000);
afterAll(() => session?.close());

const question = alertOf({
  id: "preview", text: "Which layout should I use for the release preview?", state: "answered",
  place: { project_id: "mark-project", agent_id: "mark-agent" },
  source: { kind: "agent", entity_id: "mark-run", agent_id: "mark-agent", message_id: "message-2" },
  created_at: "2026-01-01T00:02:00Z", options: [{ id: "columns", label: "Two columns" }],
  resolution: { by: { kind: "user" }, at: "2026-01-01T00:16:00Z", option_ids: ["columns"], text: "Keep the filters on the left." },
});

for (const width of [320, 720]) it(`keeps the answer close to its quote at ${width}px`, async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLongChat(page, basePath, { total: 3, every: 20, alerts: [question],
      messages: {
        1: { role: "user", body: "Let’s finish the preview today." },
        3: { role: "agent", created_at: "2026-01-01T00:15:00Z", body: "I’ve checked both layouts on a phone. Either one will fit." },
      },
    });
    const row = page.locator('#rail-body [data-alert-answer="preview"]');
    await row.waitFor({ timeout: 8000 });
    await page.mouse.move(0, 0);
    expect(await page.locator("#rail-body [data-answer-jump]").innerText()).toBe("Answered · Two columns. Keep the filters on the left.");
    const layout = await row.evaluate((el) => {
      const quote = el.querySelector("[data-quote-jump]");
      const line = quote.getBoundingClientRect();
      const option = el.querySelector(".alert-answer-option").getBoundingClientRect();
      const hits = y => document.elementFromPoint(line.left + 10, y)?.closest("[data-quote-jump]") === quote;
      return { height: line.height, gap: option.top - line.bottom, wide: el.scrollWidth > el.clientWidth,
        above: hits(line.bottom - 43), answer: hits(option.top + 1), lastPixel: hits(line.bottom - 1) };
    });
    expect(layout).toEqual({ height: 20, gap: 2, wide: false, above: width === 320, answer: false, lastPixel: true });
    await captureLayout(page, `alert-answer-${width}.png`);
  }, { width, height: 840, hasTouch: width === 320 });
}, 60_000);
