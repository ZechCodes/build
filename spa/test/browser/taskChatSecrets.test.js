// A secret on a task chat reply, in a real browser (#367): the attach menu, the
// modal, the staged chip and the reply on its way, on a phone and in the panel
// beside the list. The bridge is a stub; the greeting, the seal, the form and
// the cache are the app's own. The jsdom suite (test/taskChatSecrets.test.js)
// holds the recovery and task-switching rules.

import { afterAll, beforeAll, expect, it } from "vitest";
import { accountId, descriptor, deviceId, projectId, taskId } from "../taskSecretFixtures.js";
import { comment as wireComment, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { browserSinkContains } from "./secretBrowserSinks.mjs";

const modules = {
  app: "src/appState.js", contexts: "src/core/deviceContexts.js",
  tracker: "src/core/trackerCache.js", chat: "src/core/taskChat.js",
};
const VALUE = "synthetic-task-chat-value";
const NAME = "DEPLOY_TOKEN_FOR_THE_STAGING_ENVIRONMENT_AND_VALIDATION_SERVICE";
/** A public curve point nobody holds the key to: a seal needs a valid one. */
const PUBLIC_KEY = `CQ${"A".repeat(41)}`;
const CHIP = "[data-task-composer] .secret-chip";
const PENDING = "[data-pending-task-comment]";

const task = wireTask({
  id: taskId, project_id: projectId, number: 367, title: "Attach secrets in task chat", status: "in_progress",
  body: "", secrets: [{ secret_id: "sec_old", name: "OLD_TOKEN", scope: "project", ttl_seconds: 3600, expires_at: "2020-01-01T00:00:00Z" }],
});
const timeline = [wireComment({ id: "tc-first", task_id: taskId, body: "Which token should I use?" })];

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function openChat(page, basePath, width) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, `<div id="frame">${width ? '<div id="list"></div>' : ""}
    <div id="conversation-host" data-conversation="task" style="${width ? `flex:0 0 ${width}px` : "flex:1 1 auto"}"><div id="task-chat"></div></div></div>`, {
    basePath,
    styles: `html, body { height:100%; margin:0; } #frame { display:flex; height:100vh; } #list { flex:1 1 0; min-width:0; }
      #conversation-host { display:flex; flex-direction:column; min-width:0; min-height:0; } #task-chat { flex:1 1 auto; min-height:0; }`,
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ ids, account, publicKey, held, descriptor, compact }) => {
    const { app, contexts, tracker, chat } = window.__layoutModules;
    document.head.insertAdjacentHTML("beforeend", `<meta name="build-account-id" content="${account}">`);
    document.body.dataset.layout = compact ? "two" : "workspace";
    document.body.dataset.panelFace = "detail";
    app.App.devices = [{ id: ids.deviceId, name: "Fixture computer", transport_public_key_b64: publicKey }];
    window.__calls = [];
    const answers = {
      "secrets.create": (params) => ({ ...descriptor, name: params.name, request_id: params.request_id, scope: params.scope, ttl_seconds: params.ttl_seconds }),
      "tasks.comment": () => new Promise((resolve) => { window.__fileComment = resolve; }),
    };
    const call = async (method, params) => {
      window.__calls.push({ method, params: structuredClone(params) });
      return answers[method] ? answers[method](params) : new Promise(() => {});
    };
    const context = contexts.adoptDeviceSession({ deviceId: ids.deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    contexts.adoptBridgeSelection(context, { version: "3.46.0" }, { capabilities: { tasks: { secretAttachments: true, bodyPrecondition: true } } });
    await tracker.writeTaskRecord(ids.deviceId, ids.projectId, ids.taskId, held);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      ...ids, projectKey: `${ids.deviceId}|${ids.projectId}`, callRpc: call, header: compact ? "compact" : "single", backLabel: "Inbox",
      feed: () => ({ projects: [], workspaces: [], items: [] }),
    });
  }, { ids: { deviceId, projectId, taskId }, account: accountId, publicKey: PUBLIC_KEY, held: { task, timeline }, descriptor, compact: Boolean(width) });
  await page.locator(".task-chat-message").first().waitFor();
}

/** Runs in the page: whether every part of the reply box stands inside it. */
function replyBox() {
  const box = (element) => element.getBoundingClientRect();
  const form = document.querySelector("[data-task-composer]"), frame = box(form);
  const shown = [...form.querySelectorAll("button, textarea, .composer-chip")].filter((part) => part.getClientRects().length);
  return {
    outside: shown.filter((part) => box(part).left < frame.left - 1 || box(part).right > frame.right + 1).map((part) => part.outerHTML.slice(0, 90)),
    sideways: document.documentElement.scrollWidth - innerWidth,
    bottom: frame.bottom, height: innerHeight,
  };
}
async function expectFits(page) {
  const seen = await page.evaluate(replyBox);
  expect(seen.outside).toEqual([]);
  expect(seen.sideways).toBeLessThanOrEqual(0);
  expect(seen.bottom).toBeLessThanOrEqual(seen.height);
}

async function openAttachMenu(page) {
  await page.locator("[data-task-composer] .composer-attach .caret").click();
  const option = page.locator('[data-task-composer] .composer-attach [data-action="secret"]');
  await option.waitFor({ state: "visible" });
  return option;
}

const SURFACES = [
  ["phone", 0, { width: 390, height: 844 }],
  ["desktop", 480, { width: 1280, height: 800 }],
];

// Measure the actual text so a separator left behind on the first line fails.
function chipLines(chip) {
  const range = document.createRange();
  const top = (text, offset) => {
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    return Math.round(range.getBoundingClientRect().top);
  };
  const walker = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT);
  let name, separator;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (text.data.startsWith("OLD_TOKEN")) name = top(text, 0);
    if (text.data.includes("·")) separator = top(text, text.data.lastIndexOf("·"));
  }
  return { name, separator, time: top(chip.querySelector("time").firstChild, 0) };
}

async function expectSentChipFits(page, chip, surface) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await captureLayout(page, `task-chat-secret-sent-${surface}-${theme}.png`);
    const textLines = await chip.evaluate((node, name) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
        acceptNode: text => text.data.startsWith(name) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
      }).nextNode();
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, name.length);
      return [...range.getClientRects()].map(({ top, right }) => ({
        top, fits: right <= node.getBoundingClientRect().right + 1,
      }));
    }, NAME);
    expect(new Set(textLines.map(line => line.top)).size, theme).toBeGreaterThan(1);
    expect(textLines.every(line => line.fits), theme).toBe(true);
    expect(await chip.locator("time").evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    }), theme).toBe(1);
    await expectFits(page);
  }
}

it.each(SURFACES)("attaches a secret to a reply and sends it alone (%s)", async (surface, width, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    const { now, deadline } = await page.evaluate(() => ({
      now: new Date(2026, 11, 19, 12).toISOString(),
      deadline: new Date(2026, 11, 19, 13, 11).toISOString(),
    }));
    await page.clock.install({ time: new Date(now) });
    await openChat(page, basePath, width);
    const option = await openAttachMenu(page);
    await captureLayout(page, `task-chat-secret-menu-${surface}.png`);
    await option.click();
    await page.locator("#secret-key").fill(NAME);
    await page.locator("#secret-value").fill(VALUE);
    await page.locator("[data-expiry-clock]").click();
    await page.locator('[data-expiry-choice="3600"]').click();
    await captureLayout(page, `task-chat-secret-modal-${surface}.png`);
    await page.locator("[data-secret-submit]").click();
    await page.locator(".modal-secret").waitFor({ state: "detached" });
    await page.locator(CHIP).waitFor();
    expect(await page.locator(CHIP).textContent()).toContain("1 hour after sending");
    // Discard stands with the open box's controls, as on the task page.
    await page.locator("[data-task-composer] textarea").focus();
    await page.locator("[data-task-comment-discard]").waitFor({ state: "visible" });
    await expectFits(page);
    await captureLayout(page, `task-chat-secret-staged-${surface}.png`);

    await page.locator("[data-task-chat-send]").click();
    await page.locator(PENDING).waitFor();
    const pending = page.locator(PENDING);
    expect(await pending.innerText()).toContain(NAME);
    expect(await pending.locator(".thread-secret-chip").textContent()).toContain("1 hour after sending");
    expect(await pending.locator(".secret-chip-icon svg").isVisible()).toBe(true);
    expect(await pending.locator("[data-secret-remove]").count()).toBe(0);
    expect(await page.locator("[data-task-composer] textarea").evaluate((field) => field.readOnly)).toBe(true);
    await page.waitForFunction(() => window.__fileComment);
    await expectFits(page);
    await captureLayout(page, `task-chat-secret-sending-${surface}.png`);

    const calls = await page.evaluate(() => window.__calls);
    expect(calls.filter(({ method }) => method === "tasks.comment").map(({ params }) => [params.body, params.secret_ids])).toEqual([["", [descriptor.secret_id]]]);
    expect(JSON.stringify(calls)).not.toContain(VALUE);

    await page.evaluate((answer) => window.__fileComment(answer), {
      task, comment: wireComment({
        id: "tc-filed", task_id: taskId, body: "",
        secrets: [{ secret_id: descriptor.secret_id, name: NAME, scope: "project", ttl_seconds: 3600, expires_at: deadline }],
      }),
    });
    await page.locator('[data-task-chat-rows="tc-filed"]').waitFor();
    await page.locator(PENDING).waitFor({ state: "detached" });
    await page.locator(CHIP).waitFor({ state: "detached" });
    await expectFits(page);
    const filed = page.locator('[data-task-chat-rows="tc-filed"]');
    const sentChip = filed.locator(".thread-secret-chip");
    const sentLabel = async () => (await sentChip.textContent()).trim();
    expect(await sentLabel()).toBe(`${NAME} · Project · Expires 1:11 PM`);
    await expectSentChipFits(page, sentChip, surface);
    expect(await filed.locator(".secret-chip-icon svg").isVisible()).toBe(true);
    expect(await filed.innerText()).toContain(NAME);
    expect(await filed.innerText()).not.toContain("Staged");
    expect(await filed.locator("[data-secret-remove]").count()).toBe(0);
    const description = page.locator("[data-task-chat-message-content]");
    expect(await description.locator(".secret-chip-icon svg").isVisible()).toBe(true);
    expect(await description.innerText()).toContain("OLD_TOKEN");
    expect(await description.innerText()).toContain("Expired");
    const lines = await description.locator(".thread-secret-chip").evaluate(chipLines);
    if (surface === "desktop") expect(lines.time).toBe(lines.name);
    else expect(lines.time).toBeGreaterThan(lines.name);
    expect(lines.separator).toBe(lines.time);
    await page.clock.fastForward(72 * 60_000);
    await expect.poll(sentLabel).toBe(`${NAME} · Project · Expired 1:11 PM`);
    expect(await browserSinkContains(page, VALUE)).toBe(false);
    // The sweep can see a value that was kept.
    await page.evaluate((value) => localStorage.setItem("negative-control", value), VALUE);
    expect(await browserSinkContains(page, VALUE)).toBe(true);
  }, viewport);
}, 60_000);
