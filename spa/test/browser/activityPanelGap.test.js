// The panel stays against the bar over signed, grouped and unsigned messages.
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";
import { longChatModules, mountLongChat } from "./longChatSeed.mjs";
import { task as wireTask } from "../trackerWireFixture.js";

const modules = { ...longChatModules, lineage: "src/core/agentLineageSupport.js", tracker: "src/core/trackerCache.js" };
const session = await useLayoutSession([], [longChatModules, modules].map(Object.values));
const long = "The conversation keeps going while the reader looks at what the agents are doing.\n\n".repeat(24);
const replies = {
  2: { role: "agent", body: long },
  3: { role: "agent", body: long },
  4: { role: "user", from_build: true, body: long },
  5: { role: "user", body: long },
};
// An alert replaces its message. Keep both long rows above the panel's edge
// reachable even when a tall panel covers the start of the transcript.
const ALERT = { id: "alert-1", kind: "ask", text: "Which one?", raised_at: "2026-01-01T00:08:00Z",
  source: { kind: "thread", run_id: "mark-run", project_id: "mark-project", agent_id: "mark-agent", message_id: "message-8" } };

/** Runs in the page: `rows` rows for each panel, and no harness sub-agents. */
async function seedPanels({ rows, tasks }) {
  const { cache, lineage, tracker } = window.__layoutModules;
  const deviceId = "mark-device", many = make => Array.from({ length: rows }, (_, index) => make(index));
  await lineage.rememberAgentLineageSupport(deviceId, { agents: { createdBy: true } });
  await cache.writeCached({ deviceId, entityId: "made-run", kind: "row", sub: "" }, {
    kind: "workspace", run_id: "made-run", workspace_id: "made", title: "Made here", project_id: "mark-project",
    agents: many(index => ({ id: `made-${index}`, ordinal: index + 1, provider: "claude_adk", state: "live", name: `Helper ${index + 1}`,
      created_by: "mark-agent", working: true, working_time: { since: new Date().toISOString() }, unread_count: 0 })),
  });
  await tracker.writeTasksRecord(deviceId, "mark-project", tracker.tasksRecord(tasks, []));
  const shells = many(index => ({ id: `shell-${index}`, description: `npx vitest run ${index}`, state: "running", tail: [] }));
  await cache.mergeCachedAtomically({ deviceId, entityId: "mark-run", kind: "row", sub: "" },
    row => ({ ...row, agents: [{ ...row.agents[0], surfaces: { shells } }] }));
}

const settle = page => page.evaluate(async () => {
  for (let still = 0; still < 4;) {
    await new Promise(requestAnimationFrame);
    still = document.getAnimations().some(({ effect }) => effect.getTiming().iterations !== Infinity) ? 0 : still + 1;
  }
});

/** Scrolls `distance` past the start of a message, then reads the empty room
 *  between the panel and what it hangs from. */
async function roomAbove(page, sequence, distance) {
  await page.locator(`.thread-message[data-sequence="${sequence}"]`).evaluate((row, by) => {
    const edge = document.querySelector("[data-floating-panels-clip]").getBoundingClientRect().bottom;
    row.closest(".rail-body").scrollTop += row.getBoundingClientRect().top - edge + by;
  }, distance);
  await settle(page);
  return page.evaluate(() => {
    const box = element => element.getBoundingClientRect();
    const head = box(document.querySelector(".rail-head")).bottom;
    const bar = box(document.querySelector("[data-floating-panels-bar]"));
    const panel = box(document.querySelector("[data-floating-panels-clip]"));
    return {
      room: Math.abs(bar.top - head) + Math.abs(panel.top - bar.bottom),
      time: !!document.querySelector(".rail-head time"),
      pinned: document.querySelector(".thread-speaker[data-pinned]")?.parentElement.dataset.sequence ?? null,
    };
  });
}

/** From the panel's own heading to its first visible group or row. */
const roomBelowHead = page => page.evaluate(() => {
  const body = document.querySelector(".floating-panels-body");
  const first = [...body.querySelectorAll(".surface-group, .surface-row")].find(element => element.getClientRects().length);
  return first.getBoundingClientRect().top - body.getBoundingClientRect().top;
});

const PHONE = { width: 390, height: 844, hasTouch: true }, WIDE_PHONE = { width: 440, height: 956, hasTouch: true };
const DESKTOP = { width: 1440, height: 900 };
it.each([
  ["390 px phone, project chat", PHONE, { rows: 1 }],
  ["390 px phone, workspace chat with an alert", PHONE, { rows: 14, kind: "workspace", alerts: [ALERT] }],
  ["440 px phone, project chat with an alert", WIDE_PHONE, { rows: 14, alerts: [ALERT] }],
  ["440 px phone, workspace chat", WIDE_PHONE, { rows: 1, kind: "workspace" }],
  ["desktop, project chat with an alert", DESKTOP, { rows: 1, alerts: [ALERT] }],
  ["desktop, workspace chat", DESKTOP, { rows: 14, kind: "workspace" }],
])("hangs the open panel directly from the heading (%s)", async (name, viewport, { rows, kind = "project", alerts = null }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountLongChat(page, basePath, { total: 9, every: 10, replies, projectWorkers: true, kind, alerts });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.evaluate(seedPanels, { rows, tasks: Array.from({ length: rows }, (_, index) => wireTask({
      id: `held-${index}`, project_id: "mark-project", number: 300 + index, title: `Held task ${index + 1}`,
      status: "in_progress", assignee: { kind: "agent", agent_id: "mark-agent" },
      dependencies: { blocked: false, waiting_on: [] }, deferred_assignment: { state: "queued" },
    })) });
    await page.locator(".thread-activity-group-toggle").first().click();
    await page.locator('.thread-message[data-sequence="4"] summary').click();
    await page.locator("#rail-body").dispatchEvent("wheel");
    if (alerts) await page.getByText("Which one?").first().waitFor();

    for (const panel of ["subagents", "shells", "tasks"]) {
      await page.locator(`[data-floating-panel="${panel}"]`).click();
      await page.locator(`.surface-${panel} .surface-row`).nth(rows - 1).waitFor();
      for (const [place, sequence, distance, expected] of [
        ["signed", 2, 200, "2"], ["grouped start", 3, 20, null], ["grouped", 3, 200, "3"],
        ["unsigned", 4, 80, null], ["user", 5, 200, "5"],
      ]) {
        const { pinned, time, room } = await roomAbove(page, sequence, distance);
        const label = `${panel}, ${place}`;
        expect.soft(pinned, label).toBe(expected);
        expect.soft(time, label).toBe(false);
        expect.soft(Math.abs(room), label).toBeLessThan(1);
        if (panel === "subagents") await captureLayout(page, `panel-gap-${name}-${place}.png`.replaceAll(/[ ,]+/g, "-"));
      }
      expect.soft(await roomBelowHead(page), `${panel}: first row under the panel's heading`).toBeLessThanOrEqual(10);
    }
  }, viewport);
}, 60_000);
