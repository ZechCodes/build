// Voice controls over a greyed page (#1967), on the production page: the real
// toolbar, router, shell, shade, voice controls and voice controller. Only the
// connection to the voice model is a stand-in.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
const modules = { ...sidePanelModules, toolbar: "src/core/toolbar.js", conversation: "src/core/conversationHost.js",
  conversations: "src/core/inboxConversations.js", voice: "src/core/voiceAgent/controls.js", controller: "src/core/voiceAgent/controller.js",
  sides: "src/core/focusedSide.js", lightbox: "src/core/threadAttachmentLightbox.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const PROJECT = "#/device/dev/project/build";
const LANDING = `${PROJECT}/workspace/landing/changes`;
const PAYMENTS = `${PROJECT}/workspace/payments/changes`;
const LAPTOP = { width: 1440, height: 900, layoutMode: "two" };
const FLOATING = { width: 1024, height: 900, layoutMode: "workspace" };
const TOUCH = { width: 1180, height: 820, layoutMode: "one", hasTouch: true };

/** Runs in the page: two workspaces, each with an agent, on the landing page's changes. */
async function seed({ hash, layoutMode, theme }) {
  const { app, cache, contexts, controller, feed, layout, shell, toolbar, ui, voice } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const roster = (entityId, id, over) => ({ ...stamps, entity_id: entityId, anchor: now, last_activity: now, ...over,
    agents: [{ id, name: id, topic: id, ordinal: 1, provider: "codex", state: "live", watched: true, unread_count: 0 }] });
  const rosters = [
    roster("project-run", "Coordinator", { kind: "project", pinned_agent_id: "Coordinator" }),
    roster("payments-run", "Builder", { kind: "workspace", workspace_id: "payments" }),
    roster("landing-run", "Writer", { kind: "workspace", workspace_id: "landing" }),
  ];
  const workspaces = [["payments", "Payment work"], ["landing", "Landing page"]].map(([id, name]) => ({ ...stamps, id, workspace_id: id,
    workspaceKey: `dev/${id}`, name, status: "ready", entity_id: `${id}-run`, managed: true, directories: [] }));
  const projects = [{ ...stamps, id: "build", name: "Build", entity_id: "project-run" }];
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", projects);
  await write("workspaces", workspaces);
  await write("feed", { items: rosters, runs: rosters, projects, workspaces });
  await write("tracker-tasks", { columns: [], tasks: [] }, "build");
  await write("project-agents-support", { projectWorkers: true });
  for (const row of rosters) await write("row", row, row.entity_id);
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: layoutMode });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId,
    deviceFilter: null, gated: false });
  contexts.knownDeviceContext(deviceId);
  document.documentElement.dataset.theme = theme;
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await toolbar.initToolbar();
  app.render();

  const { voiceController, installVoiceSession } = controller;
  const evidence = { microphone: false, closed: 0 };
  installVoiceSession((options) => {
    evidence.fail = options.onFailure;
    return { ready: Promise.resolve(), capture(on) { evidence.microphone = on; }, chime() {}, setTalking() {}, hold() {},
      announce: () => true, close() { evidence.closed += 1; } };
  });
  voiceController.configure({ enabled: true, providerDeviceId: deviceId });
  voice.mountVoiceControls(voiceController);
  window.__voice = { evidence, controller: voiceController };
}

const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
const control = (page, name) => page.locator(`#voice-desktop [data-voice-action="${name}"]`);
const pageShade = (page) => page.locator("#view > .mismatch-shade");
const microphone = (page) => page.evaluate(() => window.__voice.evidence.microphone);
const connection = (page) => page.evaluate(() => window.__voice.controller.state().connection);
const startVoice = (page) => page.evaluate(() => window.__voice.controller.start());
const activeSide = (page) => page.evaluate(() => window.__layoutModules.sides.focusedSide());
const redraw = (page) => page.evaluate(() => window.__layoutModules.toolbar.toolbarRouteChanged());

async function onPage({ hash = LANDING, layoutMode, theme = "light", ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await mountLayout(page, body, { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed, { hash, layoutMode, theme });
    await page.locator('#toolbar [data-select="agents"]').waitFor();
    await settled(page);
    await check(page);
  }, viewport);
}

/** Open a chat the way voice and a row of the list do: the page stays where it is. */
async function openChat(page, name) {
  await page.evaluate(async (wanted) => {
    const { cache, conversation, conversations } = window.__layoutModules;
    const feed = (await cache.readCached({ deviceId: "dev", entityId: "", kind: "feed" })).value;
    conversation.openConversation(conversations.everyAgentRow(feed).find((row) => row.name === wanted));
  }, name);
  await settled(page);
}

async function expectPageGreyed(page) {
  await settled(page);
  expect(await pageShade(page).isVisible()).toBe(true);
  expect(await page.locator("#conversation-host > .mismatch-shade").isVisible()).toBe(false);
}

/** The page's controls a press at its middle reaches: voice's own, and any below the nav. */
const pressable = (page) => page.evaluate(() => [...document.querySelectorAll("#view :is(button, a, input, select, textarea)")]
  .filter((node) => node.dataset.voiceAction || !node.closest("#view-head"))
  .filter((node) => !node.closest(".mismatch-shade"))
  .filter((node) => {
    const { left, top, width, height } = node.getBoundingClientRect();
    return width && height && node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }).map((node) => node.dataset.voiceAction || node.outerHTML));

const LIVE = ["mute", "settings", "hold", "stop"];

it.each([["laptop", "light", LAPTOP], ["laptop", "dark", LAPTOP], ["floating", "light", FLOATING], ["touch", "light", TOUCH]])(
  "takes the first press on Mute, Hold and Stop over the greyed page (%s, %s)", async (form, theme, size) => {
    await onPage({ ...size, theme }, async (page) => {
      const press = (name) => size.hasTouch ? control(page, name).tap() : control(page, name).click();
      await startVoice(page);
      await openChat(page, "Builder");
      await expectPageGreyed(page);
      expect(await pressable(page)).toEqual(LIVE);
      expect(await microphone(page)).toBe(true);
      await captureLayout(page, `voice-over-shade-${form}-${theme}.png`);

      await press("mute");
      expect(await microphone(page)).toBe(false);
      await expectPageGreyed(page);
      await press("hold");
      expect(await page.evaluate(() => window.__voice.controller.state().hold)).toBe(true);
      await expectPageGreyed(page);
      await press("stop");
      expect(await connection(page)).toBe("off");
      await expectPageGreyed(page);
      expect(await pressable(page)).toEqual(["start"]);
    });
  }, 60_000);

it("opens voice's settings and holds to talk over the greyed page", async () => {
  await onPage(LAPTOP, async (page) => {
    await startVoice(page);
    await openChat(page, "Builder");
    await control(page, "settings").click();
    await page.getByRole("button", { name: "Push to talk", exact: true }).click();
    await expectPageGreyed(page);
    expect(await microphone(page)).toBe(false);
    const talk = await control(page, "press").boundingBox();
    await page.mouse.move(talk.x + talk.width / 2, talk.y + talk.height / 2);
    await page.mouse.down();
    expect(await microphone(page)).toBe(true);
    await page.mouse.up();
    expect(await microphone(page)).toBe(false);
    await expectPageGreyed(page);
  });
}, 60_000);

it("is walked by keyboard: Tab reaches the voice controls, then the shade, and nothing under it", async () => {
  await onPage(LAPTOP, async (page) => {
    await startVoice(page);
    await openChat(page, "Builder");
    const reached = await page.evaluate(() => {
      const shade = document.querySelector("#view > .mismatch-shade");
      return [...document.querySelectorAll("#view *")].filter((node) => {
        if (shade.contains(node) || node.tabIndex < 0) return false;
        if (node.closest("#view-head") && !node.dataset.voiceAction) return false;
        node.focus({ preventScroll: true });
        return document.activeElement === node;
      }).map((node) => node.dataset.voiceAction || node.outerHTML);
    });
    expect(reached).toEqual(LIVE);
    await control(page, "mute").focus();
    const walked = [];
    for (let step = 0; step < 40 && walked.at(-1) !== "shade"; step += 1) {
      walked.push(await page.evaluate(() => {
        const { activeElement: node } = document;
        if (node.dataset.voiceAction) return node.dataset.voiceAction;
        if (node.closest(".mismatch-shade")) return "shade";
        return node.closest("#view-head") ? "nav" : node.outerHTML;
      }));
      await page.keyboard.press("Tab");
    }
    expect(walked.filter((stop) => stop !== "nav")).toEqual([...LIVE, "shade"]);
    await expectPageGreyed(page);

    await control(page, "mute").focus();
    await page.keyboard.press("Enter");
    expect(await microphone(page)).toBe(false);
    await expectPageGreyed(page);
    await control(page, "stop").focus();
    await page.keyboard.press("Enter");
    expect(await connection(page)).toBe("off");
    await expectPageGreyed(page);
    // Start takes the place of the controls, and the focus with it.
    expect(await page.evaluate(() => document.activeElement.dataset.voiceAction)).toBe("start");
  });
}, 60_000);

it("follows voice starting, failing and stopping, a redrawn toolbar and the shade lifting", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await expectPageGreyed(page);
    expect(await pressable(page)).toEqual(["start"]);

    await startVoice(page);
    await expectPageGreyed(page);
    expect(await pressable(page)).toEqual(LIVE);
    await redraw(page);
    await expectPageGreyed(page);
    expect(await pressable(page)).toEqual(LIVE);

    // Voice ending by itself is said by the button that replaces its controls.
    await page.evaluate(() => window.__voice.evidence.fail("mic_lost"));
    await expectPageGreyed(page);
    expect(await pressable(page)).toEqual(["error"]);
    await control(page, "error").click();
    const details = page.getByRole("dialog", { name: "Voice session" });
    await details.getByRole("button", { name: "Retry voice" }).click();
    await expectPageGreyed(page);
    expect(await pressable(page)).toEqual(LIVE);

    // A press beside them turns to the page, frees all of it and does what it says.
    const agents = await page.locator('#toolbar [data-select="agents"]').boundingBox();
    await page.mouse.click(agents.x + agents.width / 2, agents.y + agents.height / 2);
    await settled(page);
    expect(await pageShade(page).isVisible()).toBe(false);
    expect(await page.locator(".tb-picker").count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await page.locator("#view [inert]:not(.mismatch-shade, .mismatch-shade *)").count()).toBe(0);
    expect(await page.locator("#conversation-host > .mismatch-shade").isVisible()).toBe(true);
    // A lost microphone stays muted until it is unmuted.
    expect(await microphone(page)).toBe(false);
    await control(page, "mute").click();
    expect(await microphone(page)).toBe(true);
    await control(page, "mute").click();
    expect(await microphone(page)).toBe(false);
    await settled(page);
    expect(await page.locator("#conversation-host > .mismatch-shade").isVisible()).toBe(true);
    await control(page, "stop").click();
    expect(await connection(page)).toBe("off");
  });
}, 60_000);

it("leaves the chat the active side when a voice control is used on a page that matches it", async () => {
  await onPage({ ...FLOATING, hash: PAYMENTS }, async (page) => {
    await startVoice(page);
    await openChat(page, "Builder");
    expect(await pageShade(page).isVisible()).toBe(false);
    await control(page, "mute").click();
    await settled(page);
    expect(await page.locator("#conversation-host").isVisible()).toBe(true);
    expect(await microphone(page)).toBe(false);
    expect(await activeSide(page)).toBe("chat");
    // Stopping by keyboard moves the focus to Start, which is voice's own move.
    await control(page, "stop").focus();
    await page.keyboard.press("Enter");
    await settled(page);
    expect(await connection(page)).toBe("off");
    expect(await page.evaluate(() => document.activeElement.dataset.voiceAction)).toBe("start");
    expect(await activeSide(page)).toBe("chat");
  });
}, 60_000);

const chatPlace = (page) => page.evaluate(() => ({
  hash: location.hash, chat: window.__layoutModules.conversation.selectedConversationKey(),
}));

// Writer's chat is in the page's address; the other two are not.
it.each([[1440, "Writer", "Builder"], [390, "Writer", "Builder"], [1440, "Builder", "Coordinator"]])(
  "shows the chat voice opens over a file preview, and keeps it open (%i px, %s to %s)", async (width, first, second) => {
    await onPage({ ...LAPTOP, width }, async (page) => {
      await startVoice(page);
      await openChat(page, second);
      const wanted = await chatPlace(page);
      await openChat(page, first);
      expect(await chatPlace(page)).not.toEqual(wanted);
      await page.evaluate(() => window.__layoutModules.lightbox.openAttachmentLightbox([{
        path: "notes.txt", kind: "text", name: "notes.txt",
        source: async () => ({ body: new Blob(["The notes"], { type: "text/plain" }), mime: "text/plain" }),
      }]));
      const preview = page.locator(".thread-lightbox");
      await preview.waitFor();
      await settled(page);

      await openChat(page, second);
      await expect.poll(() => preview.count()).toBe(0);
      await settled(page);
      expect(await chatPlace(page)).toEqual(wanted);
      expect(await connection(page)).toBe("live");
    });
  }, 60_000);
