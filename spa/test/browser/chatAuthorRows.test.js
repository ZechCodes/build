// Every authored body in the cached conversation uses the same panel edge.
// In particular an answer has no message sequence, and a continuation
// doesn't show its speaker until the reader is inside the message.
import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { useLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, mountLongChat } from "./longChatSeed.mjs";

const session = await useLayoutSession();
const body = "The next paragraph should stay with the person who wrote it.\n\n".repeat(20);
const other = { id: "reviewer", owner: { kind: "project", id: "mark-project", name: "Build" }, topic: "Preview" };
const at = (n, seconds = 0) => new Date(Date.UTC(2026, 0, 1, 0, n * 12, seconds)).toISOString();

function alert(n, state, by = { kind: "user" }) {
  return alertOf({
    id: `ask-${n}`, state, text: "Which draft should I send?", created_at: at(n),
    place: { project_id: "mark-project", agent_id: "mark-agent" },
    source: { kind: "agent", entity_id: "mark-run", agent_id: "mark-agent", message_id: `message-${n}` },
    ...(state !== "open" && { resolution: { at: at(n, 30), by, text: body, reason: "condition_ended" } }),
  });
}

const messages = {
  2: { alert: alert(2, "answered") },
  3: { alert: alert(3, "open") },
  4: { alert: { ...alert(4, "open"), kind: "update" } },
  5: { alert: alert(5, "cleared") },
  6: { alert: alert(6, "withdrawn") },
  7: { role: "user", from_agent: other },
  8: { role: "user", from_task: { task_id: "task", number: 12, title: "Check the draft", body: "Read the preview." } },
  9: { role: "user", attachments: [{ path: "audio", name: "voice-message-2026-12-22-10-00-00.webm", mime: "audio/webm", size: 5 }] },
  10: { role: "user", created_at: at(9, 30) },
  11: { body: "Call summary\n\n" + body },
  12: { created_at: at(11, 30) },
  13: { sent_to: other },
  14: { reply_to: { sequence: 8, message_id: "m-8", author: "You", excerpt: "Check the draft" } },
  15: { alert: alert(15, "answered", { kind: "agent", agent_id: "reviewer" }) },
  16: { role: "user" },
};
const replies = Object.fromEntries(Object.entries(messages).map(([n, fields]) =>
  [n, { role: "agent", body, created_at: at(n), ...fields }]));

async function inspect(row) {
  const scroller = row.closest(".rail-body");
  const box = el => el.getBoundingClientRect();
  const panel = document.querySelector(".rail-head");
  const edge = Math.max(box(panel).bottom, box(document.querySelector(".floating-panels-layer")).bottom);
  const pill = document.querySelector("[data-floating-panels-bar]");
  const start = row.offsetHeight;
  scroller.scrollTop += box(row).top - edge + 100;
  await new Promise(requestAnimationFrame);
  const head = row.querySelector(".thread-speaker");
  if (row.matches(".thread-comment.agent")) {
    return {
      time: panel.querySelector("time")?.dateTime === head.querySelector("time").dateTime,
      unpinned: !head.hasAttribute("data-pinned") && box(head).bottom <= edge,
      stable: start === row.offsetHeight,
    };
  }
  if (!head || !head.offsetHeight) return "missing author";
  const paint = getComputedStyle(head, "::before");
  const pieces = head.querySelectorAll(".chat-avatar, .chat-author, .thread-from, .thread-sent-label, time");
  const controls = row.querySelectorAll(".message-copy svg:first-child, .message-reply svg");
  const visible = [...pieces, ...controls].every(part => {
    const rect = box(part);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return rect.width > 0 && rect.top >= edge && rect.bottom <= box(head).bottom + 1
      && (part.closest("button") || part).contains(hit);
  });
  return {
    flush: Math.abs(box(head).top - edge) < 1,
    solid: paint.backgroundColor === getComputedStyle(panel).backgroundColor && paint.backdropFilter === "none",
    clear: !pill.offsetHeight || box(pill).bottom <= box(head).top + 0.5,
    visible: visible && pieces.length >= 2,
    stable: start === row.offsetHeight,
    current: scroller.querySelectorAll(".thread-speaker[data-pinned]").length === 1 && head.hasAttribute("data-pinned"),
  };
}

// Follow the quote through pinning and the end of the answer. Only the
// speaker can stop moving or leave with the row. The body never jumps.
async function answerHandoff(row) {
  const scroller = row.closest(".rail-body");
  const box = el => el.getBoundingClientRect();
  const edge = Math.max(box(document.querySelector(".rail-head")).bottom, box(document.querySelector(".floating-panels-layer")).bottom);
  const quote = row.querySelector(".reply-quote");
  const head = row.querySelector(".thread-speaker");
  const end = row.offsetHeight;
  const positions = [];
  for (const distance of [-20, -11, -9, 0, 20, end - 40, end - 20, end + 1]) {
    scroller.scrollTop += box(row).top - edge + distance;
    await new Promise(requestAnimationFrame);
    positions.push({
      quote: box(quote).top + scroller.scrollTop,
      top: box(head).top - edge, bottom: box(head).bottom - edge,
      inside: box(head).bottom <= box(row).bottom + 1,
    });
  }
  return positions;
}

for (const { layout, size } of LAYOUTS) {
  it.each(["dark", "light"])(`keeps every ${layout} %s chat author below the activity bar`, async theme => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountLongChat(page, basePath, { total: 16, every: 20, replies, projectWorkers: true, alerts: [] });
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      const message = n => page.locator(`#rail-body .thread-message[data-sequence="${n}"]`);
      const answer = n => page.locator(`#rail-body [data-alert-answer="ask-${n}"]`);
      await page.locator(".rail-surface-menu .caret").click();
      await page.locator('.rail-surface-menu [data-action="detail:activity"]').click();
      await page.locator('.rail-surface-menu [data-action="detail:otherAgents"]').click();
      await page.keyboard.press("Escape");
      await page.locator("#rail-body").dispatchEvent("wheel");
      await message(7).locator(".thread-arrival-press").click();
      const copy = message(13).locator(".message-copy");
      expect(await copy.count()).toBe(1);
      expect(await copy.isVisible()).toBe(false);
      await message(13).locator(".thread-sent-preview").click();
      expect(await copy.isVisible()).toBe(true);
      expect(await answer(2).locator(".chat-author").innerText()).toBe("You answered");
      expect(await answer(2).locator(".alert-answer-badge").innerText()).toBe("?");
      expect(await page.locator("#rail-body [data-alert-answer]").count()).toBe(2);
      expect(await page.locator("#rail-body .thread-continues").count()).toBe(2);
      const rows = [
        ["question", message(2)], ["user answer", answer(2)], ["open ask", message(3)], ["update", message(4)],
        ["dismissed", message(5)], ["expired", message(6)], ["incoming", message(7)], ["task", message(8)],
        ["recording", message(9)], ["grouped user", message(10)], ["summary", message(11)],
        ["grouped agent", message(12)], ["outgoing", message(13)], ["quote", message(14)], ["agent answer", answer(15)],
      ];
      for (const activity of [false, true]) {
        if (activity) {
          await page.evaluate(() => {
            const address = { deviceId: "mark-device", entityId: "mark-run", kind: "row", sub: "" };
            const surfaces = { subagents: [{ id: "sub-1", label: "Review", state: "running" }] };
            return window.__layoutModules.cache.mergeCachedAtomically(address, row =>
              ({ ...row, agents: [{ ...row.agents[0], surfaces }] }));
          });
          await page.locator("[data-floating-panels-bar]").waitFor();
        }
        for (const [label, row] of rows) {
          const own = ["question", "open ask", "update", "dismissed", "expired", "summary", "grouped agent", "quote"].includes(label);
          expect.soft(await row.evaluate(inspect), `${label}, activity ${activity}`).toEqual(own ? {
            time: true, unpinned: true, stable: true,
          } : {
            flush: true, solid: true, clear: true, visible: true, stable: true, current: true,
          });
        }
        expect(await message(12).locator(".chat-author").isVisible()).toBe(false);
        const positions = await answer(2).evaluate(answerHandoff);
        expect(positions.every(p => p.inside && Math.abs(p.quote - positions[0].quote) < 1)).toBe(true);
        expect(positions[0].top).toBeGreaterThan(0);
        expect(positions.slice(2, 6).every(p => Math.abs(p.top) < 1)).toBe(true);
        expect(positions.at(-1).bottom).toBeLessThan(1);
      }
    }, { ...size, hasTouch: layout === "phone" });
  }, 40_000);
}
