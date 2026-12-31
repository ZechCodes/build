import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, mountLongChat } from "./longChatSeed.mjs";

const session = await useLayoutSession();
const body = "The conversation should keep the speaker and the message controls together as the reader scrolls.\n\n".repeat(24);
const replies = {
  2: { role: "agent", body },
  3: { role: "agent", body: "One more detail." },
  4: { role: "user", body },
  5: { role: "agent", body },
};

async function scrollIntoMessage(row, distance) {
  const scroller = row.closest(".rail-body");
  scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + distance;
  await new Promise(requestAnimationFrame);
}

function checkHead(row) {
  const box = (el) => el.getBoundingClientRect();
  const bar = document.querySelector("[data-floating-panels-bar]");
  const edge = Math.max(box(document.querySelector(".rail-head")).bottom, box(row.closest(".rail-body")).top, box(bar).bottom);
  const speaker = row.querySelector(".thread-speaker");
  const head = box(speaker);
  const fill = getComputedStyle(speaker, "::before");
  const panel = getComputedStyle(document.querySelector(".rail-head"));
  const parts = [...row.querySelectorAll(".chat-avatar, .chat-author, .chat-time, .message-copy svg:first-child, .message-reply svg")];
  const controls = parts.map((part) => {
    const rect = box(part);
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { offset: y - edge, visible: (part.closest("button") || part).contains(hit) };
  });
  return {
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

for (const { layout, size } of LAYOUTS) {
  it.each(["light", "dark"])(`pins only the current speaker and their actions in a ${layout} %s chat`, async theme => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      // Exercise the older bridge's extra project notice on the phone.
      const banner = layout === "phone" && theme === "light";
      await mountLongChat(page, basePath, { total: 10, every: 10, replies, projectWorkers: !banner });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const message = (n) => page.locator(`.thread-message[data-sequence="${n}"]`);
      const agent = message(2), grouped = message(3), user = message(4);
      await agent.locator(".message-reply").waitFor();
      expect(await page.locator(".rail-project-agents-update").isVisible()).toBe(banner);
      await page.locator("#rail-body").dispatchEvent("wheel");
      const expectPinned = async (row, count) => {
        const { controls, gap, clearance, seamless } = await row.evaluate(checkHead);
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
      const expectOwn = async () => {
        expect(await page.locator(".rail-head time").innerText()).toBe(await agent.locator("time").first().innerText());
        expect(await agent.locator(".thread-speaker[data-pinned]").count()).toBe(0);
      };
      await agent.evaluate(scrollIntoMessage, 150);
      await expectOwn();
      await agent.evaluate(scrollIntoMessage, 360);
      await expectOwn();

      // A rebuilt header can keep the same agent. If there is no name
      // to carry the time, the original sticky line must still work.
      await page.locator(".rail-head").evaluate(head => {
        head.replaceWith(head.cloneNode(true));
        document.querySelector(".rail-head time")?.remove();
      });
      await agent.evaluate(scrollIntoMessage, 340);
      await expectOwn();
      await page.locator(".rail-who-name").evaluate(name => name.classList.replace("rail-who-name", "unnamed"));
      await agent.evaluate(scrollIntoMessage, 350);
      await expectPinned(agent, 5);
      expect(await page.locator(".rail-head time").count()).toBe(0);
      await page.locator(".unnamed").evaluate(name => name.classList.replace("unnamed", "rail-who-name"));
      await agent.evaluate(scrollIntoMessage, 360);
      await expectOwn();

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
      for (const expanded of [false, true, false]) {
        if (await pill.getAttribute("aria-expanded") !== String(expanded)) await pill.click();
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        await expectOwn();
        expect(await agent.boundingBox()).toEqual(reading);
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

      await loadBrowserModules(page, { copy: "src/core/copyControls.js" }, basePath);
      await page.evaluate(() => window.__layoutModules.copy.installCopyControls(document, {
        clipboard: () => ({ writeText: async (text) => { window.__copied = text; } }),
      }));
      await agent.evaluate(scrollIntoMessage, -270);
      await agent.locator(".message-copy").click();
      expect(await page.evaluate(() => window.__copied)).toBe(body);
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
