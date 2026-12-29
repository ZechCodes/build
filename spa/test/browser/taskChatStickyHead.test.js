// #1723: a long message's author row pins to the top of the task chat
// transcript. Sticky offsets start inside the scroller's top padding, so a
// pinned row at `top:0` left a strip of moving text above it. Pinned, the row
// now reaches the transcript's top edge and carries its own air; unpinned, the
// message keeps its spacing, and crossing the threshold moves nothing.
import { afterAll, beforeAll, expect, it } from "vitest";
import { comment as wireComment, event as wireEvent, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js" };
const DEVICE = "chat-device", PROJECT = "chat-project", TASK = "chat-task", PROJECT_KEY = `${DEVICE}|${PROJECT}`;
const AGENT = { kind: "agent", agent_id: "chat-agent" };
const STYLES = `
  html, body { height:100%; margin:0; }
  #frame { display:flex; height:100vh; }
  #list { flex:1 1 0; min-width:0; }
  #conversation-host { display:flex; flex-direction:column; min-width:0; min-height:0; }
  #task-chat { flex:1 1 auto; min-height:0; }
`;
const markup = (width) => `<div id="frame">${width ? '<div id="list"></div>' : ""}
  <div id="conversation-host" data-conversation="task" style="${width ? `flex:0 0 ${width}px` : "flex:1 1 auto"}"><div id="task-chat"></div></div></div>`;

const id = (prefix, number) => `${prefix}-01M37FGQD48628P29BG1A4B${String(number).padStart(3, "0")}`;
const at = (number) => new Date(Date.UTC(2026, 7, 21, 9, number)).toISOString();
const paragraph = (index) => `**Read this before you deploy ${index}:** the video advertising goes live with the deploy, but clients can't send footage until you turn on file storage.`;
const longBody = Array.from({ length: 14 }, (_, index) => paragraph(index + 1)).join("\n\n");
const AGENT_LONG = id("tc", 3), USER_LONG = id("tc", 5);

function record() {
  const rows = [wireEvent({ id: id("te", 0), task_id: TASK, at: at(0), kind: "created", actor: { kind: "user" } })];
  for (let number = 1; number <= 7; number += 1) {
    const long = number === 3 || number === 5;
    rows.push(wireComment({
      id: id("tc", number), task_id: TASK, created_at: at(number),
      body: long ? longBody : `Note ${number}. A short reply between the long ones.`,
      ...(number % 2 ? { author: AGENT } : {}),
    }));
  }
  // Message 5 is the reader's own: the mint-tinted card (#1717).
  rows[5] = { ...rows[5], author: { kind: "user" } };
  return {
    task: wireTask({
      id: TASK, project_id: PROJECT, number: 1723,
      title: "Close the seam above a pinned author row in the task conversation, even when this title wraps",
      status: "in_progress", assignee: AGENT, read_through: id("tc", 7), unread_count: 0,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
    }),
    timeline: rows,
  };
}
const feed = { projects: [{ deviceId: DEVICE, projectKey: PROJECT_KEY, project_id: PROJECT, name: "Build" }], workspaces: [], items: [] };

const modes = [
  { label: "phone", header: "single", width: 390, height: 844, column: 0 },
  { label: "desktop", header: "compact", width: 1280, height: 800, column: 560 },
].flatMap((mode) => ["light", "dark"].map((theme) => ({ ...mode, theme })));

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function openChat(page, basePath, mode, snapshot = record()) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, markup(mode.column), { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ ids, header, theme, record, feed }) => {
    document.documentElement.dataset.theme = theme;
    document.body.dataset.layout = header === "compact" ? "two" : "workspace";
    document.body.dataset.panelFace = "detail";
    const { chat, tracker } = window.__layoutModules;
    await tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, record);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: ids.DEVICE, projectId: ids.PROJECT, projectKey: ids.PROJECT_KEY, taskId: ids.TASK,
      callRpc: (method) => (method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})),
      feed: () => feed, header, backLabel: "Inbox",
    });
  }, { ids: { DEVICE, PROJECT, TASK, PROJECT_KEY }, header: mode.header, theme: mode.theme, record: snapshot, feed });
  await page.locator(".task-chat-message").first().waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** Runs in the page: put the message's card top `offset` px below the
 *  transcript's top edge, then read where its parts stand, relative to that
 *  edge, and what the reader sees just under it. */
function readAt({ key, offset }) {
  const scroller = document.querySelector("[data-task-chat-scroll]");
  const row = document.querySelector(`[data-task-chat-rows~="${key}"]`);
  const card = row.querySelector(".task-comment-card");
  scroller.scrollTop += card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
  const edge = scroller.getBoundingClientRect().top;
  const head = card.querySelector(".task-entry-head");
  const top = (node) => node.getBoundingClientRect().top - edge;
  const box = card.getBoundingClientRect();
  // Sample the transcript's first pixel rows across the card: each must be
  // the pinned row, never the body scrolling under it.
  const seam = [];
  for (let y = 0.5; y < 14; y += 1) {
    for (const x of [box.left + 14, (box.left + box.right) / 2, box.right - 14]) {
      const hit = document.elementFromPoint(x, edge + y);
      seam.push(head.contains(hit) ? "head" : hit?.closest(".task-comment-body") ? "body" : "other");
    }
  }
  return {
    card: top(card), cardBottom: box.bottom - edge, head: top(head), headBottom: head.getBoundingClientRect().bottom - edge,
    author: top(head.querySelector(".task-comment-author")), body: top(card.querySelector(".task-comment-body")),
    seam,
  };
}

for (const mode of modes) {
  it(`pins the expanded brief and action list authors in ${mode.label} ${mode.theme} task chat`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const snapshot = record();
      snapshot.task.body = longBody;
      snapshot.timeline.splice(1, 0, ...Array.from({ length: 40 }, (_, i) => wireEvent({
        id: id("te", i + 1), task_id: TASK, actor: AGENT, at: new Date(Date.parse(at(0)) + 1000 * (i + 1)).toISOString(),
        kind: "labelled", payload: { added: [`label-${i}`] },
      })));
      await openChat(page, basePath, mode, snapshot);
      await page.locator("[data-task-chat-scroll]").dispatchEvent("wheel");
      await page.locator(".task-chat-brief [data-task-body-toggle]").click();
      await page.locator(".task-chat-actions [data-task-chat-run]").click();
      for (const selector of [".task-chat-brief", ".task-chat-actions"]) {
        const { height, top } = await page.locator(selector).evaluate(row => {
          const scroll = row.closest("[data-task-chat-scroll]");
          const edge = scroll.getBoundingClientRect().top;
          scroll.scrollTop += row.getBoundingClientRect().top - edge + 200;
          const head = row.querySelector(".task-entry-head, .task-chat-head");
          return { height: row.getBoundingClientRect().height, top: head.getBoundingClientRect().top - edge };
        });
        expect(height, selector).toBeGreaterThan(500);
        expect.soft(top, selector).toBeCloseTo(0, 0);
        await captureLayout(page, `${selector.slice(1)}-${mode.label}-${mode.theme}-pinned.png`);
      }
    }, { width: mode.column ? 1440 : mode.width, height: mode.height, hasTouch: !mode.column });
  }, 60_000);

  it(`pins the ${mode.label} ${mode.theme} author row to the transcript edge with no seam and no jump`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath, mode);
      const read = (key, offset) => page.evaluate(readAt, { key, offset });
      for (const [kind, key] of [["agent", AGENT_LONG], ["user", USER_LONG]]) {
        // Unpinned: the message's own spacing, unchanged by this fix.
        const rest = await read(key, 40);
        expect(rest.author - rest.card, `${kind} author sits in the card's top padding`).toBeCloseTo(10, 0);
        expect(rest.body - rest.author, `${kind} body follows the 18px author line and its 4px gap`).toBeCloseTo(22, 0);
        await captureLayout(page, `task1723-${mode.label}-${mode.theme}-${kind}-unpinned.png`);

        // Pinned in the middle of the message: no text above the row.
        const pinned = await read(key, -300);
        await captureLayout(page, `task1723-${mode.label}-${mode.theme}-${kind}-pinned.png`);
        expect(pinned.head, `${kind} pinned row reaches the transcript edge`).toBeLessThanOrEqual(0.5);
        expect(pinned.seam.every((hit) => hit === "head"), `${kind} no body text shows above the pinned row: ${pinned.seam}`).toBe(true);
        expect(pinned.author, `${kind} pinned row keeps air above the name`).toBeGreaterThanOrEqual(8);
        expect(pinned.headBottom - pinned.author, `${kind} pinned row keeps air below the name`).toBeGreaterThanOrEqual(21);

        // Crossing the threshold, both ways, a pixel at a time: the body moves
        // exactly with the scroll and the name moves at most that far.
        for (const offsets of [[20, -20], [-20, 20]]) {
          const step = Math.sign(offsets[1] - offsets[0]);
          let last = await read(key, offsets[0]);
          for (let offset = offsets[0] + step; offset !== offsets[1] + step; offset += step) {
            const next = await read(key, offset);
            expect(next.body - last.body, `${kind} body moves with the scroll at ${offset}`).toBeCloseTo(step, 1);
            expect(Math.abs(next.author - last.author), `${kind} name never jumps at ${offset}`).toBeLessThanOrEqual(1.01);
            if (next.card <= -1) expect(next.head, `${kind} row never leaves a strip above it at ${offset}`).toBeLessThanOrEqual(0.5);
            last = next;
          }
        }

        // Leaving: the row goes with the end of its message.
        const leaving = await read(key, 30 - (await read(key, 0)).cardBottom);
        expect(leaving.headBottom, `${kind} row stays inside its card`).toBeLessThanOrEqual(leaving.cardBottom + 1);
      }
    }, { width: mode.width, height: mode.height });
  }, 120_000);
}
