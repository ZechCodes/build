import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, longChatModules, mountLongChat } from "./longChatSeed.mjs";

const { withPage } = await useLayoutSession([], [Object.values(longChatModules)]);
const task = { task_id: "task-801", number: 801, title: "Set up the release preview" };
const ask = alertOf({
  id: "al-tc-guide", title: task.title, text: "Who should run the setup?",
  created_at: "2026-01-01T00:03:00Z",
  source: { kind: "task", task_id: task.task_id, number: task.number, comment_id: "tc-guide" },
  raised_by: { kind: "agent", agent_id: "mark-agent" },
  place: { project_id: "mark-project", agent_id: "mark-agent" },
  options: [{ id: "guide", label: "I’ll follow the guide myself", message: "2. I’ll follow the guide myself" }],
});
const answer = { option_ids: ["guide"], text: "Please keep the preview open." };
const at = "2026-01-01T00:04:00Z";
const notice = {
  role: "user", from_build: true, from_task: task, created_at: at,
  body: `Your ask on #801 ${task.title} was answered by the user.\n\nAsk: ${ask.text}\n\nAnswer: ${ask.options[0].message}\n\n${answer.text}\n\nThe task is finished, and this answer does not reopen it.`,
  task_ask_answer: {
    id: ask.id, task_id: task.task_id, number: task.number, comment_id: ask.source.comment_id,
    question: ask.text, labels: [ask.options[0].label], text: answer.text, at,
  },
};
const messages = {
  1: { role: "user", body: "Can you get the release preview ready?" },
  2: { role: "agent", body: "The build is ready. I left setup instructions on #801." },
  3: { role: "agent", task_action: { ...task, action: "commented_on", comment_id: ask.source.comment_id } },
};
const row = '#rail-body [data-alert-answer="al-tc-guide"]';

for (const { layout, size } of LAYOUTS) {
  it(`opens the original task question from a saved answer on ${layout} without alert history`, async () => {
    await withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountLongChat(page, basePath, { total: 4, every: 20, projectWorkers: true, alerts: [], messages: { ...messages, 4: notice } });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await page.locator(row).waitFor({ timeout: 5000 });
      await captureLayout(page.locator("#rail-body"), `task-ask-answer-${layout}.png`);
      const reply = page.locator(row);
      expect(await reply.count()).toBe(1);
      expect(await reply.locator(".chat-author").innerText()).toBe("You answered");
      expect(await reply.innerText()).toContain(ask.options[0].label);
      expect(await reply.innerText()).toContain(answer.text);
      expect(await page.locator('#rail-body .thread-notice[data-sequence="4"]').count()).toBe(0);
      expect(await reply.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const quote = reply.getByRole("link");
      expect(await quote.innerText()).toContain("#801");
      expect(await quote.innerText()).toContain(ask.text);
      if (layout === "phone") {
        // As with chat asks, the 44px touch target extends above the quote.
        expect(await quote.evaluate(el => {
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.left + 10, box.bottom - 43));
        })).toBe(true);
        await quote.tap();
      } else await quote.click();
      await page.waitForURL(url => url.hash === "#/device/mark-device/project/mark-project/tasks/task-801/c/tc-guide", { timeout: 5000 });
    }, { ...size, hasTouch: layout === "phone" });
  }, 30_000);
}

it("shows the pending task answer immediately and keeps just one reply when the notice arrives", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLongChat(page, basePath, { total: 3, every: 20, alerts: [ask], messages });
    await page.evaluate(({ ask, answer }) => window.__layoutModules.alerts.startResolving("mark-device", ask.id,
      { verb: "answer", operationId: "op-guide", answer }), { ask, answer });
    const reply = page.locator(row);
    await reply.getByText("Sending…").waitFor({ timeout: 5000 });
    expect(await reply.innerText()).toContain(answer.text);
    await page.evaluate(async ({ ask, answer, at, notice }) => {
      const { alerts } = window.__layoutModules;
      const resolution = { ...answer, at, by: { kind: "user" } };
      await alerts.writeAlerts("mark-device", [{ ...ask, revision: ask.revision + 1, state: "answered", resolution }]);
      await alerts.stopResolving("mark-device", ask.id, "op-guide");
      await window.__append({ type: "message", data: { ...notice, id: "m-4", sequence: 4 } });
      await window.__append({ type: "message", data: {
        id: "m-5", sequence: 5, role: "agent", body: "The preview will stay open.", created_at: "2026-01-01T00:05:00Z",
      } });
    }, { ask, answer, at, notice });
    await page.locator('#rail-body [data-sequence="5"]').waitFor({ timeout: 5000 });
    await reply.getByText("Sending…").waitFor({ state: "detached" });
    expect(await reply.count()).toBe(1);
    expect(await page.locator("#rail-body").textContent()).not.toMatch(/You answered on|2\. I’ll follow|task is finished/);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
