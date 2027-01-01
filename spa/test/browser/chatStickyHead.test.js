import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";
import { longChatModules, mountLongChat } from "./longChatSeed.mjs";

const copyModules = { copy: "src/core/copyControls.js" };
const session = await useLayoutSession([], [longChatModules, copyModules].map(Object.values));
const body = "The conversation should keep the speaker and the message controls together as the reader scrolls.\n\n".repeat(24);
const reviewer = { id: "reviewer", name: "Reviewer", owner: { kind: "project", id: "mark-project", name: "Build" } };
const replies = {
  2: { role: "agent", body },
  3: { role: "agent", body },
  4: { role: "user", body },
  5: { role: "user", from_agent: reviewer, body },
  6: { role: "agent", body },
};

async function scrollIntoMessage(row, distance) {
  const scroller = row.closest(".rail-body");
  scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + distance;
  await new Promise(requestAnimationFrame);
}

function checkHead(row) {
  const box = (el) => el.getBoundingClientRect();
  const bar = document.querySelector(".floating-panels-layer");
  const edge = Math.max(box(document.querySelector(".rail-head")).bottom, box(row.closest(".rail-body")).top, box(bar).bottom);
  const speaker = row.querySelector(".thread-speaker");
  const head = box(speaker);
  const fill = getComputedStyle(speaker, "::before");
  const panel = getComputedStyle(document.querySelector(".rail-head"));
  const parts = [...row.querySelectorAll(".chat-avatar, .chat-author, .thread-from, .chat-time, .message-copy svg:first-child, .message-reply svg")];
  const controls = parts.map((part) => {
    const rect = box(part);
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { offset: y - edge, visible: (part.closest("button") || part).contains(hit) };
  });
  return {
    current: speaker.hasAttribute("data-pinned") && document.querySelectorAll(".thread-speaker[data-pinned]").length === 1,
    fade: fill.maskImage,
    controls, gap: head.top - edge, clearance: bar.offsetHeight ? head.top - box(bar).bottom : null,
    seamless: fill.backgroundColor === panel.backgroundColor && fill.backdropFilter === "none",
  };
}

// Walk the handoff in both directions. The body tracks the scroll exactly,
// the incoming name moves at most that far, and the pill stands still.
async function handoff(row) {
  const scroller = row.closest(".rail-body");
  const edge = Math.max(document.querySelector(".rail-head").getBoundingClientRect().bottom, scroller.getBoundingClientRect().top, document.querySelector(".floating-panels-layer").getBoundingClientRect().bottom);
  const top = el => el.getBoundingClientRect().top;
  const body = row.querySelector(".thread-body"), name = row.querySelector(".chat-author");
  const bar = document.querySelector("[data-floating-panels-bar]");
  const samples = [];
  for (const offset of [44, 32, 20, 8, 2, 1, 0, -1, -2, -8, 0, 8, 20, 32, 44]) {
    scroller.scrollTop += top(row) - edge - offset;
    await new Promise(requestAnimationFrame);
    samples.push({ body: top(body) + scroller.scrollTop, name: top(name), pill: top(bar), scroll: scroller.scrollTop });
  }
  return samples;
}

const chats = ["project", "workspace"].flatMap(kind => ["light", "dark"].map(theme => ({ kind, theme })));
for (const [layout, size] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 800 }]]) {
  it.each(chats)(`pins only the current speaker and their actions in a ${layout} $theme $kind chat`, async ({ kind, theme }) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      // Exercise the older bridge's extra project notice on the phone.
      const banner = kind === "project" && layout === "phone" && theme === "light";
      await mountLongChat(page, basePath, { kind, total: 10, every: 10, replies, projectWorkers: !banner });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const message = (n) => page.locator(`.thread-message[data-sequence="${n}"]`);
      const agent = message(2), grouped = message(3), user = message(4), other = message(5);
      await agent.locator(".message-reply").waitFor();
      expect(await page.locator(".rail-project-agents-update").isVisible()).toBe(banner);
      if (kind === "project") {
        await page.locator(".rail-surface-menu .caret").click();
        await page.locator('.rail-surface-menu [data-action="detail:otherAgents"]').click();
        await page.keyboard.press("Escape");
      }
      await page.locator("#rail-body").dispatchEvent("wheel");
      await other.locator(".thread-arrival-press").click();
      const expectPinned = async (row, count) => {
        const { controls, gap, clearance, seamless, current, fade } = await row.evaluate(checkHead);
        expect(current, `only the current speaker pins at ${row}`).toBe(true);
        expect(await page.locator(".rail-head time").count()).toBe(0);
        expect(fade).toContain("linear-gradient");
        expect(seamless, "solid panel fill").toBe(true);
        expect(Math.abs(gap), "speaker touches the panel").toBeLessThan(1);
        if (clearance !== null) expect(clearance, "bar above the speaker").toBeGreaterThanOrEqual(0);
        expect(controls).toHaveLength(count);
        for (const { offset, visible } of controls) {
          expect(offset).toBeGreaterThan(0);
          expect(offset).toBeLessThan(32);
          expect(visible).toBe(true);
        }
      };
      const checkSpeakers = async state => {
        for (const [label, row, count] of [["agent", agent, 5], ["grouped", grouped, 5], ["user", user, 4], ["other", other, 5]]) {
          await row.evaluate(scrollIntoMessage, 360);
          await expectPinned(row, count);
          await captureLayout(page, `speaker-${kind}-${layout}-${theme}-${state}-${label}.png`);
        }
        await agent.evaluate(scrollIntoMessage, 360);
      };
      expect(await page.locator("[data-floating-panels-bar]").isVisible()).toBe(false);
      await checkSpeakers("absent");

      // Change the cached message under the pinned speaker without scrolling.
      await page.evaluate(() => {
        const address = { deviceId: "mark-device", entityId: "mark-run", kind: "thread", sub: "mark-agent" };
        return window.__layoutModules.cache.mergeCachedAtomically(address, thread => ({
          ...thread, items: thread.items.map(item => item.data.sequence === 2
            ? { ...item, data: { ...item.data, body: item.data.body + "Edited." } } : item),
        }));
      });
      await agent.getByText("Edited.", { exact: true }).waitFor();
      await expectPinned(agent, 5);
      const reading = await agent.boundingBox();
      // Activity appears over the same transcript, then expands and closes.
      await page.evaluate(async () => {
        const { cache } = window.__layoutModules;
        const address = { deviceId: "mark-device", entityId: "mark-run", kind: "row", sub: "" };
        const surfaces = { subagents: [{ id: "sub-1", label: "Review", state: "running" }] };
        await cache.mergeCachedAtomically(address, row => ({ ...row, agents: [{ ...row.agents[0], surfaces }] }));
      });
      const pill = page.locator('[data-floating-panel="subagents"]');
      await pill.waitFor({ timeout: 5000 });
      for (const state of ["closed", "open", "reclosed"]) {
        const expanded = state === "open";
        if (await pill.getAttribute("aria-expanded") !== String(expanded)) await pill.click();
        // The viewer reads its saved folds before painting rows. ResizeObserver
        // then publishes the panel height used by the sticky speaker.
        if (expanded) await page.locator(".floating-panels-layer .surface-subagents .surface-row").first().waitFor();
        await page.waitForFunction(() => {
          const layer = document.querySelector(".floating-panels-layer");
          const measured = parseFloat(document.querySelector("#rail-body").style.getPropertyValue("--activity-height"));
          return Math.abs(measured - layer.getBoundingClientRect().height) < 0.1;
        });
        await expectPinned(agent, 5);
        expect(await agent.boundingBox()).toEqual(reading);
        if (state !== "reclosed") await checkSpeakers(state);
        if (expanded) {
          await page.locator("#rail-body").evaluate(el => {
            window.__landed = new Promise(done => el.addEventListener("scrollend", () => done(), { once: true }));
          });
          await page.locator('.thread-user-tick[data-key="4"]').click();
          await page.evaluate(() => window.__landed);
          const firstLine = await user.locator(".thread-body").boundingBox();
          const speaker = await user.locator(".chat-msg-head").boundingBox();
          const bar = await page.locator(".floating-panels-layer").boundingBox();
          expect(speaker.y).toBeGreaterThanOrEqual(bar.y + bar.height);
          expect(firstLine.y).toBeGreaterThanOrEqual(speaker.y + speaker.height);
          await agent.evaluate(scrollIntoMessage, 360);
        }
      }

      await loadBrowserModules(page, copyModules, basePath);
      await page.evaluate(() => window.__layoutModules.copy.installCopyControls(document, {
        clipboard: () => ({ writeText: async (text) => { window.__copied = text; } }),
      }));
      await expectPinned(agent, 5);
      await agent.locator(".message-copy").click();
      expect(await page.evaluate(() => window.__copied)).toBe(body + "Edited.");
      await agent.locator(".message-reply").click();
      await page.locator('[aria-label="Cancel reply"]').click();

      const samples = await user.evaluate(handoff);
      for (const [index, next] of samples.slice(1).entries()) {
        const prev = samples[index];
        expect(next.body).toBeCloseTo(prev.body, 1);
        expect(Math.abs(next.name - prev.name)).toBeLessThanOrEqual(Math.abs(next.scroll - prev.scroll) + 0.1);
        expect(next.pill).toBe(prev.pill);
      }
      await user.evaluate(scrollIntoMessage, 150);
      await expectPinned(user, 4);
      expect(await agent.locator(".chat-author").evaluate(el => el.getBoundingClientRect().bottom <=
        el.closest("article").getBoundingClientRect().bottom)).toBe(true);
      expect(await grouped.locator(".chat-author").isVisible()).toBe(false);
      expect(await grouped.locator(".message-reply").isVisible()).toBe(true);
    }, { ...size, hasTouch: layout === "phone" });
  }, 40_000);
}
