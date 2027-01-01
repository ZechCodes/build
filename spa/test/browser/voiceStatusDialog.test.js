// Voice changes the status of many tasks at once (#2040): the real tool, its
// permission and its dialog in Chromium, over a device the check answers for.
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  app: "src/appState.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", contexts: "src/core/deviceContexts.js",
  events: "src/core/changeEvents.js", tracker: "src/core/trackerCache.js", tools: "src/core/voiceAgent/buildTools.js",
  controller: "src/core/voiceAgent/controller.js", preferences: "src/core/voiceAgent/settings.js",
  limits: "src/core/voiceAgent/requestLimits.js", theme: "src/core/theme.js", voiceStyles: "src/styles/voice-agent.css",
};
const session = await useLayoutSession([], [Object.values(modules)]);
const COUNT = 60;
const DEVICE = "voice-device";
const SAID = { to: "Closed", status: "Backlog", agent: "nobody", project: "Garden" };

/** One project with more open tasks than any dialog can show, and voice on. */
async function seed({ permission, device, count }) {
  const { app: { App }, cache, contexts, controller, events, feed, limits, preferences, tools, tracker } = window.__layoutModules;
  document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="10000000-0000-4000-8000-000000000060">');
  App.devices = [{ id: device, name: "Studio", status: "online" }];
  App.selectedDeviceId = device;
  App.route = { name: "inbox" };
  const project = { id: "garden", project_id: "garden", name: "Garden", entity_id: "garden-owner", deviceId: device, projectKey: `${device}/garden` };
  await cache.writeCached({ deviceId: device, entityId: "", kind: "projects" }, [project]);
  await cache.writeCached({ deviceId: device, entityId: "", kind: "workspaces" }, []);
  await cache.writeCached({ deviceId: device, entityId: "", kind: "feed" }, { items: [], runs: [], projects: [project], workspaces: [] });
  const task = (number, over) => ({ id: `task-${number}`, number, title: `Water bed ${number}`, project_id: "garden", state: "open",
    status: "backlog", assignee: null, unread_count: 0, created_at: "2026-12-27T08:00:00Z", updated_at: "2026-12-27T08:00:00Z", ...over });
  const tasks = Array.from({ length: count }, (_, index) => task(index + 1, index === 1 ? { title: `Repair ${"the_long_unbroken_hose_".repeat(8)}` } : {}));
  tasks.push(task(count + 1, { title: "Left alone", status: "in_review" }));
  const columns = [["backlog", "Backlog"], ["in_progress", "In progress"], ["in_review", "In review"], ["done", "Done"], ["closed", "Closed"]]
    .map(([id, name]) => ({ id, name }));
  await tracker.writeTasksRecord(device, "garden", { tasks, columns });
  window.moves = [];
  const greeting = { api_version: "3.24.0", capabilities: ["bridge.epoch"], bridge_epoch: "epoch", push_events: false };
  const call = async (method, params) => {
    if (method === "session.hello") return greeting;
    if (method === "project.list") return { projects: [project] };
    if (method === "workspace.list") return { workspaces: [] };
    if (method === "tasks.list") return { tasks: structuredClone(tasks), columns };
    if (method === "tasks.get") return { task: structuredClone(tasks.find(({ id }) => id === params.task_id)), timeline: [] };
    if (method !== "tasks.update") throw Object.assign(new Error("Not on this device"), { error_code: "unavailable" });
    window.moves.push([params.task_id, params.status]);
    const held = tasks.find(({ id }) => id === params.task_id);
    return { task: Object.assign(held, params.status === "closed" ? { state: "closed" } : { status: params.status }) };
  };
  const context = contexts.adoptDeviceSession({ deviceId: device, call, bridgeEpoch: { current: () => greeting }, close() {}, peer() {}, onCarrier() {}, onPush() {} });
  await events.greetBridge(call, { deviceId: device, install: (selection) => {
    const adapter = selection.create(call);
    contexts.adoptBridgeSelection(context, selection, adapter);
    return adapter;
  } });
  await feed.startFeed();
  const account = { id: "voice-status", current: () => true };
  await preferences.saveVoiceSettings(account, { enabled: true, provider: { deviceId: device, model: "voice-model" }, permissions: { status: permission } });
  let handler;
  let offered;
  controller.voiceController.setToolCallHandler = (given, options) => { handler = given; offered = options?.tools; };
  tools.mountBuildVoiceTools(account);
  window.offered = (await offered({ signal: new AbortController().signal })).map(({ name }) => name);
  window.say = (args) => {
    let sent = false;
    const life = { signal: new AbortController().signal, isCurrent: () => true, approved() {}, sent() { sent = true; }, wasSent: () => sent,
      hasSent: () => sent, repeats() {}, shares() {}, waitForUser: (ask) => ask(), fit: async (packed) => packed(4096) };
    const request = limits.createRequestLimits({ onStop() {} });
    window.answer = request.run({ id: "call-1", name: "change_task_status", arguments: args, spokenSince: performance.now() },
      (own) => handler({ name: "change_task_status", arguments: args, spokenSince: performance.now(), request: own }, life));
  };
}

const withVoice = (permission, check, size) => session.withPage(async ({ page, basePath }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<button id="origin" class="sr-only">Voice</button>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(seed, { permission, device: DEVICE, count: COUNT });
  await page.focus("#origin");
  await check(page);
}, size);

const say = (page) => page.evaluate((args) => { window.say(args); }, SAID);
const answer = (page) => page.evaluate(() => window.answer);
const moves = (page) => page.evaluate(() => window.moves);
const boxOf = (locator) => locator.boundingBox();

it("lists every task on Ask, keeps the buttons in reach, and changes exactly those", async () => {
  await withVoice("ask", async (page) => {
    await say(page);
    await page.waitForSelector("[data-voice-cancel]:focus", { timeout: 10_000 });
    const dialog = page.getByRole("dialog");
    const rows = dialog.locator(".voice-status-changes li");
    const list = dialog.locator(".confirm-preview-body");
    expect(await dialog.locator("h3").innerText()).toBe(`Change ${COUNT} tasks to Closed`);
    expect(await dialog.locator("[data-voice-choice]").innerText()).toBe(`Change ${COUNT} tasks`);
    expect(await rows.count()).toBe(COUNT);
    expect(await dialog.innerText()).not.toContain("Left alone");
    for (const [width, height] of [[1280, 800], [768, 900], [320, 568]]) {
      await page.setViewportSize({ width, height });
      // The long preview fills its 80dvh cap. Chromium can still use the
      // previous viewport's height when setViewportSize resolves.
      await expect.poll(async () => (await boxOf(dialog)).height).toBeCloseTo(height * 0.8, 1);
      for (const theme of ["dark", "light"]) {
        await page.evaluate((name) => window.__layoutModules.theme.applyTheme(name), theme);
        await list.evaluate((node) => { node.scrollTop = 0; });
        await captureLayout(page, `status-${width}-${theme}.png`);
        const footer = await boxOf(dialog.locator(".row"));
        expect(footer.x).toBeGreaterThan(0);
        expect(footer.x + footer.width).toBeLessThan(width);
        expect(footer.y + footer.height).toBeLessThan(height);
        expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
        expect(await list.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight > node.clientHeight)).toBe(true);
        // The outline that shows the focus needs some room beside the text.
        expect((await boxOf(rows.first())).x - (await boxOf(list)).x).toBeGreaterThanOrEqual(4);
        await list.focus();
        await page.keyboard.press("End");
        await expect.poll(async () => {
          const [last, shown] = [await boxOf(rows.last()), await boxOf(list)];
          return last.y >= shown.y && last.y + last.height <= shown.y + shown.height + 1;
        }).toBe(true);
        expect(await boxOf(dialog.locator(".row"))).toEqual(footer);
      }
    }
    expect(await moves(page)).toEqual([]);
    await dialog.locator("[data-voice-choice]").click();
    expect(await answer(page)).toMatchObject({ status: "status_changed", to: "Closed", changed: COUNT, failed: 0, unknown: 0 });
    const moved = await moves(page);
    expect(moved).toHaveLength(COUNT);
    expect(new Set(moved.map(([id]) => id))).toEqual(new Set(Array.from({ length: COUNT }, (_, index) => `task-${index + 1}`)));
    await page.getByRole("dialog").waitFor({ state: "detached" });
  });
}, 60_000);

it("changes nothing on Ask when the dialog is closed", async () => {
  await withVoice("ask", async (page) => {
    await say(page);
    await page.waitForSelector("[data-voice-cancel]:focus", { timeout: 10_000 });
    await page.keyboard.press("Escape");
    expect(await answer(page)).toEqual({ error: "declined" });
    expect(await moves(page)).toEqual([]);
    expect(await page.locator("#origin:focus").count()).toBe(1);
  });
}, 30_000);

it("shows no dialog on Always", async () => {
  await withVoice("always", async (page) => {
    await page.evaluate(() => {
      window.dialogs = 0;
      new MutationObserver(() => { window.dialogs += document.querySelectorAll('[role="dialog"], dialog').length; })
        .observe(document.body, { childList: true, subtree: true });
    });
    await say(page);
    expect(await answer(page)).toMatchObject({ status: "status_changed", changed: COUNT });
    expect(await page.evaluate(() => window.dialogs)).toBe(0);
    expect(await moves(page)).toHaveLength(COUNT);
  });
}, 30_000);

it("isn't offered and does nothing on Never", async () => {
  await withVoice("never", async (page) => {
    expect(await page.evaluate(() => window.offered)).not.toContain("change_task_status");
    await say(page);
    expect(await answer(page)).toEqual({ error: "denied" });
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(await moves(page)).toEqual([]);
  });
}, 30_000);
