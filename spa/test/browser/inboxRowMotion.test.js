import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { view: "src/core/inboxGroupView.js", groups: "src/core/inboxGroups.js" };
const session = await useLayoutSession([], [Object.values(modules)]);
const rail = '<div id="shell"><div id="side-panel"><aside id="inbox-rail"><div id="inbox-list"></div></aside></div></div>';

// Seek both heights together. Let Chromium run layout and the scroll correction
// before sampling, even on a host where one frame takes longer than the move.
async function exerciseRows(phone) {
  const { view, groups } = window.__layoutModules;
  const inbox = groups.createInboxGroups();
  document.body.dataset.layout = phone ? "workspace" : "one";
  document.body.dataset.panelFace = "list";
  if (phone) {
    document.body.dataset.panelFills = "";
    document.body.classList.add("panel-open");
  }
  const list = document.querySelector("#inbox-list");
  const now = Date.now();
  const task = (key, unreadCount, done = false) => ({ key, kind: "task", title: key, project: "Atlas", unreadCount, done, doneAtMs: now });
  const history = Array.from({ length: 22 }, (_, i) => task(`history-${i}`, 0, true));
  const expanded = new Set(["unread", "done"]);
  function paint(reopened, added = false) {
    const rows = [task("atlas", reopened ? 7 : 2, !reopened), task("neighbour", 1), ...history];
    if (added) rows.unshift(task("added", 3));
    const state = inbox.project(rows, { expanded, now });
    view.renderInboxGroups(list, { ...state, expanded, renderTask() {} });
  }
  const painted = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const button = key => list.querySelector(`[data-conversation-key="${key}"]`);
  const row = key => button(key).parentElement;
  const exit = () => list.querySelector("[data-exiting]");
  const height = element => element?.getBoundingClientRect().height ?? 0;
  const top = key => row(key).getBoundingClientRect().top;
  const effects = () => list.getAnimations({ subtree: true }).filter(a => a.effect.getKeyframes().some(f => f.height));
  function seek(fraction) {
    for (const effect of effects()) {
      effect.pause();
      effect.currentTime = fraction * effect.effect.getTiming().duration;
    }
    return painted();
  }
  function finish() {
    for (const effect of effects()) effect.finish();
    return painted();
  }

  paint(false);
  const initial = effects().length;
  await document.fonts.ready;
  await painted();
  const full = height(row("atlas"));
  button("atlas").focus({ preventScroll: true });
  paint(true);
  await seek(0.3);
  const bubble = host => {
    const pill = host?.querySelector(".conversation-count");
    return { count: pill?.textContent, moving: pill?.getAnimations({ subtree: true }).length };
  };
  const middle = { incoming: height(row("atlas")), outgoing: height(exit()), old: bubble(exit()), updated: bubble(row("atlas")),
    focused: document.activeElement === button("atlas"), unique: list.querySelectorAll('[data-conversation-key="atlas"]').length };
  paint(false);
  const reversed = { incoming: height(row("atlas")), outgoing: height(exit()), focused: document.activeElement === button("atlas") };
  await finish();
  const remaining = list.querySelectorAll("[data-exiting]").length;

  const start = top("neighbour");
  paint(false, true);
  await seek(0.3);
  const entering = top("neighbour") - start;
  await finish();
  const pushed = top("neighbour") - start;
  const scroll = list.querySelector(".inbox-scroll");
  scroll.scrollTop = 360;
  const reading = top("history-6");
  paint(false);
  await seek(0.3);
  const leaving = height(exit());
  const drift = top("history-6") - reading;
  await finish();
  const endDrift = top("history-6") - reading;
  scroll.scrollTop = 0;
  // A type filter drops a project heading when its last match leaves.
  // Its space, including the gap, must close along with the row.
  function projects(withFirst) {
    const groups = { ...(withFirst ? { first: [task("atlas", 2)] } : {}), last: [task("other", 1)] };
    const ids = Object.keys(groups);
    view.renderInboxGroups(list, { groups, kinds: ["task"], expanded: new Set(ids),
      metadata: new Map(ids.map(id => [id, { label: id }])), renderTask() {} });
  }
  projects(true);
  const origin = top("other");
  projects(false);
  const firstFrame = top("other");
  await seek(0.3);
  const halfway = top("other");
  await finish();
  const lastFrame = top("other");
  paint(false);
  window.moveAgain = () => {
    paint(true);
    return { count: effects().length, outgoing: Boolean(exit()), height: height(row("atlas")) };
  };
  return { initial, full, middle, reversed, remaining, entering, pushed, leaving, drift, endDrift, origin, firstFrame, halfway, lastFrame };
}

it.each([{ width: 1200, height: 690 }, { width: 390, height: 740, hasTouch: true }])(
  "expands, collapses and reverses Inbox rows at $width px without losing focus or scroll", async viewport => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await mountLayout(page, rail, { basePath });
      await loadBrowserModules(page, modules, basePath);
      const { initial, full, middle, reversed, remaining, entering, pushed, leaving, drift, endDrift, origin, firstFrame, halfway, lastFrame } =
        await page.evaluate(exerciseRows, !!viewport.hasTouch);
      expect(initial).toBe(0);
      expect(firstFrame).toBeCloseTo(origin, 0);
      expect(halfway).toBeLessThan(origin - 1);
      expect(halfway).toBeGreaterThan(lastFrame + 1);
      expect(middle).toMatchObject({ old: { count: "2", moving: 0 }, updated: { count: "7", moving: 0 }, focused: true, unique: 1 });
      expect(middle.incoming).toBeGreaterThan(1);
      expect(middle.outgoing).toBeGreaterThan(1);
      expect(middle.incoming + middle.outgoing).toBeCloseTo(full, 0);
      expect(reversed.incoming).toBeCloseTo(middle.outgoing, 0);
      expect(reversed.outgoing).toBeCloseTo(middle.incoming, 0);
      expect(reversed.focused).toBe(true);
      expect(remaining).toBe(0);
      for (const distance of [entering, leaving]) {
        expect(distance).toBeGreaterThan(1);
        expect(distance).toBeLessThan(pushed - 1);
      }
      expect(Math.abs(drift)).toBeLessThan(1);
      expect(Math.abs(endDrift)).toBeLessThan(1);
      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(await page.evaluate(() => window.moveAgain())).toEqual({ count: 0, outgoing: false, height: full });
    }, viewport);
  }, 30_000);
