// Choosing an agent in the Agents menu (#405), on the production page: the real
// toolbar, router, shell, layout controller and conversation host over cached
// records. Navigation settles through real hashchange events, which is where a
// phone's one panel used to hide the conversation it had just opened.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
const modules = { ...sidePanelModules, conversation: "src/core/conversationHost.js", toolbar: "src/core/toolbar.js",
  voice: "src/core/voiceAgent/controls.js", controller: "src/core/voiceAgent/controller.js", life: "src/core/voiceAgent/lifecycle.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const PROJECT = "#/device/dev/project/build";
const PAYMENTS = `${PROJECT}/workspace/payments/changes`;
const LANDING = `${PROJECT}/workspace/landing/changes`;
const LONG_NAME = "Landing page copy, pricing table and sign-up form rewrite for the spring release";
const PHONE = { width: 390, height: 760 };
const DESKTOP = { width: 1440, height: 840 };
const IPAD = { width: 1180, height: 820 };
const IPAD_UPRIGHT = { width: 820, height: 1180 };

/** Runs in the page: a project and three workspaces, each agent with a cached
 *  thread that names it. */
async function seed({ hash, longName }) {
  const { app, cache, contexts, feed, layout, shell, toolbar, ui } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const agent = (id, name, over) => ({ id, name, topic: name, ordinal: 1, provider: "codex", state: "live",
    watched: true, unread_count: 0, ...over });
  const coordinators = [agent("coordinator", "Coordinator"), agent("planner", "Planner", { ordinal: 2, project_role: "worker" })];
  const roster = (entityId, agents, over) => ({ ...stamps, entity_id: entityId, anchor: now, last_activity: now, agents, ...over });
  const rosters = [
    roster("project-run", coordinators, { kind: "project", pinned_agent_id: "coordinator" }),
    roster("payments-run", [agent("builder", "Builder"), agent("checker", "Checker", { ordinal: 2 })], { kind: "workspace", workspace_id: "payments" }),
    roster("landing-run", [agent("writer", "Writer")], { kind: "workspace", workspace_id: "landing" }),
    roster("stuck-run", [], { kind: "workspace", workspace_id: "stuck" }),
  ];
  const workspace = (id, name, status = "ready") => ({ ...stamps, id, workspace_id: id, workspaceKey: `dev/${id}`, name, status,
    entity_id: `${id}-run`, managed: true, directories: [] });
  const workspaces = [workspace("payments", "Payment work"), workspace("landing", longName),
    workspace("stuck", "Old import", "recovery_blocked")];
  const projects = [{ ...stamps, id: "build", name: "Build", entity_id: "project-run" }];
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", projects);
  await write("workspaces", workspaces);
  await write("feed", { items: rosters, runs: rosters, projects, workspaces });
  await write("tracker-tasks", { columns: [], tasks: Array.from({ length: 60 }, (_, at) => ({ id: `t-${at}`, number: at + 1,
    title: `Tidy receipt ${at + 1}`, status: "ready", state: "open", body: "", created_at: now, updated_at: now })) }, "build");
  await write("project-agents-support", { projectWorkers: true });
  for (const row of rosters) {
    await write("row", row, row.entity_id);
    if (row.kind === "project") await write("project-agents", row, row.entity_id);
    for (const { id, name } of row.agents) {
      await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `${name} reporting` } }],
        deliveredSequence: 1 }, row.entity_id, id);
    }
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: innerWidth > 900 ? "two" : "workspace" });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId,
    deviceFilter: null, gated: false });
  contexts.knownDeviceContext(deviceId);
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await toolbar.initToolbar();
  app.render();
}

const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
const agentsButton = (page) => page.locator('#toolbar [data-select="agents"]');
const menu = (page) => page.locator(".tb-picker");
const agentRow = (page, name) => menu(page).locator(".tb-agent-row", { hasText: name });
const hashOf = (page) => page.evaluate(() => location.hash);

async function onPage({ hash = PROJECT, ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, body, { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed, { hash, longName: LONG_NAME });
    await agentsButton(page).waitFor();
    await settled(page);
    await check(page);
  }, viewport);
}

async function chooseAgent(page, name) {
  await agentsButton(page).click();
  await agentRow(page, name).click();
  await settled(page);
}

/** The conversation as the reader sees it: its words are what is on top in the
 *  middle of the message, not merely in the document. */
const seenOnTop = (locator) => locator.evaluate((node) => {
  const box = node.getBoundingClientRect();
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return Boolean(top && (node.contains(top) || top.contains(node)));
});

async function expectChatOnTop(page, name) {
  const words = page.locator("#agent-rail").getByText(`${name} reporting`);
  await words.waitFor({ state: "visible" });
  expect(await seenOnTop(words)).toBe(true);
}

/** A chat the reader opened from the page also takes the focus. */
async function expectVisibleChat(page, name) {
  await expectChatOnTop(page, name);
  expect(await page.locator("#conversation-host").evaluate((host) => host.contains(document.activeElement))).toBe(true);
}

const rerender = async (page) => {
  await page.evaluate(() => window.__layoutModules.app.render());
  await settled(page);
};

const CHOICES = [
  { choice: "a workspace agent from the project's task list", from: PROJECT, name: "Builder", lands: PROJECT },
  { choice: "a workspace agent from the project's files", from: `${PROJECT}/files`, name: "Builder", lands: `${PAYMENTS}?agent=builder` },
  { choice: "an agent in another workspace", from: LANDING, name: "Builder", lands: `${PAYMENTS}?agent=builder` },
  { choice: "a project agent from a workspace", from: PAYMENTS, name: "Planner", lands: PAYMENTS },
  { choice: "an agent of the workspace on screen", from: PAYMENTS, name: "Checker", lands: `${PAYMENTS}?agent=checker` },
  { choice: "an agent of the project on screen", from: PROJECT, name: "Coordinator", lands: `${PROJECT}?agent=coordinator` },
];

it.each(CHOICES)("shows the chat on a phone after choosing $choice", async ({ from, name, lands }) => {
  await onPage({ ...PHONE, hash: from }, async (page) => {
    await chooseAgent(page, name);
    expect(await hashOf(page)).toBe(lands);
    await expectVisibleChat(page, name);
    await rerender(page);
    await expectVisibleChat(page, name);
    expect(await hashOf(page)).toBe(lands);
    // The owner is the page underneath, for when the panel goes away.
    await page.locator("[data-panel-close]:visible").first().click();
    await settled(page);
    expect(await hashOf(page)).toBe(lands);
    expect(await agentsButton(page).isVisible()).toBe(true);
  });
}, 60_000);

it("brings the same agent's chat back on a phone after it was put away", async () => {
  await onPage({ ...PHONE, hash: PAYMENTS }, async (page) => {
    for (const name of ["Builder", "Builder", "Checker", "Builder"]) {
      await chooseAgent(page, name);
      await expectVisibleChat(page, name);
      await page.locator("[data-panel-close]:visible").first().click();
      await settled(page);
    }
    await chooseAgent(page, "Builder");
    await expectVisibleChat(page, "Builder");
    await captureLayout(page, "agents-menu-chat-phone.png");
  });
}, 60_000);

it.each(CHOICES)("shows the chat beside its page on a desktop after choosing $choice", async ({ from, name, lands }) => {
  await onPage({ ...DESKTOP, hash: from }, async (page) => {
    await chooseAgent(page, name);
    expect(await hashOf(page)).toBe(lands);
    await expectVisibleChat(page, name);
  });
}, 60_000);

// An agent of the open page only changes the chat (#550): the page is not left,
// so nothing on it is lost and Back has no new step to undo.
const TASK = `${PROJECT}/tasks/t-7`;
const SCREENS = [["phone", PHONE], ["iPad", IPAD], ["upright iPad", IPAD_UPRIGHT], ["desktop", DESKTOP]];
const KEEPS = [
  { choice: "a workspace agent over a task", from: TASK, name: "Builder" },
  { choice: "a workspace agent over the task list", from: PROJECT, name: "Builder" },
  { choice: "a workspace agent over its workspace", from: PAYMENTS, name: "Checker", names: "?agent=checker" },
  { choice: "the project agent over a workspace", from: PAYMENTS, name: "Coordinator" },
  { choice: "a project worker over a task", from: TASK, name: "Planner", names: "?agent=planner" },
];

/** Runs in the page: what the reader would lose if the page were drawn again. */
function markPage() {
  const root = document.querySelector("#root");
  const draft = document.createElement("textarea");
  draft.id = "test-draft";
  draft.value = "half a thought";
  const scroller = Object.assign(document.createElement("div"), { style: "height:80px;overflow:auto", innerHTML: "<div style='height:900px'></div>" });
  root.append(draft, scroller);
  // The page's own scrollers, where it is long enough to have any, and one it always has.
  const scrollers = [...document.querySelectorAll("#view, #view *")].filter((node) => (node === scroller || node.contains(root) || root.contains(node))
    && node.scrollHeight > node.clientHeight + 90 && /auto|scroll/.test(getComputedStyle(node).overflowY));
  for (const node of scrollers) node.scrollTop = 90;
  window.__marked = { first: root.firstElementChild, scrollers, draft, history: history.length };
}

const pageHeld = (page) => page.evaluate(() => {
  const { first, scrollers, draft, history: steps } = window.__marked;
  return { first: first.isConnected, scrollTops: [...new Set(scrollers.map((node) => node.scrollTop))], draft: draft.isConnected && draft.value, newSteps: history.length - steps };
});

it.each(KEEPS.flatMap((keep) => SCREENS.map(([screen, viewport]) => ({ ...keep, screen, viewport }))))(
  "changes only the chat when choosing $choice on $screen", async ({ from, name, names = "", viewport }) => {
    await onPage({ ...viewport, hash: from }, async (page) => {
      await page.evaluate(markPage);
      await chooseAgent(page, name);
      await expectVisibleChat(page, name);
      expect(await hashOf(page)).toBe(`${from}${names}`);
      expect(await pageHeld(page)).toEqual({ first: true, scrollTops: [90], draft: "half a thought", newSteps: 0 });
      expect(await page.locator(".mismatch-shade:visible").count()).toBe(0);
      if (viewport !== PHONE) return;
      await page.locator("[data-panel-close]:visible").first().click();
      await settled(page);
      expect(await hashOf(page)).toBe(`${from}${names}`);
      expect(await page.locator("#test-draft").isVisible()).toBe(true);
    });
  }, 60_000);

it("goes back to the page before, and comes back to the same page on a reload", async () => {
  await onPage({ ...DESKTOP, hash: LANDING }, async (page) => {
    await page.evaluate((hash) => { location.hash = hash; }, TASK);
    await settled(page);
    await chooseAgent(page, "Planner");
    expect(await hashOf(page)).toBe(`${TASK}?agent=planner`);
    await page.goBack();
    await settled(page);
    expect(await hashOf(page)).toBe(LANDING);
    await page.goForward();
    await settled(page);
    expect(await hashOf(page)).toBe(`${TASK}?agent=planner`);
  });
  // A reload starts from the address alone.
  await onPage({ ...DESKTOP, hash: `${TASK}?agent=planner` }, async (page) => {
    expect(await hashOf(page)).toBe(`${TASK}?agent=planner`);
    await expectChatOnTop(page, "Planner");
  });
}, 60_000);

it("puts the agent's chat in place of an open task discussion", async () => {
  for (const viewport of [PHONE, DESKTOP]) {
    await onPage({ ...viewport, hash: TASK }, async (page) => {
      await page.evaluate(() => window.__layoutModules.conversation.openConversation({ kind: "task", key: "task:t-3", taskId: "t-3",
        deviceId: "dev", projectId: "build", projectKey: "dev/build", route: { name: "trackerTask", deviceId: "dev", projectId: "build", taskId: "t-3" } }));
      await settled(page);
      expect(await page.locator("#conversation-host").getAttribute("data-conversation")).toBe("task");
      if (viewport === PHONE) await page.locator("[data-panel-close]:visible").first().click();
      await chooseAgent(page, "Builder");
      expect(await page.locator("#conversation-host").getAttribute("data-conversation")).toBe("agent");
      await expectVisibleChat(page, "Builder");
      expect(await hashOf(page)).toBe(TASK);
    });
  }
}, 60_000);

// The agents overview had an address of its own until the menu replaced it
// (#448). A bookmark of it opens its page's usual chat, on the page's address.
const OLD_OVERVIEWS = [
  { page: "a project", hash: PROJECT, name: "Coordinator" },
  { page: "a workspace", hash: PAYMENTS, name: "Builder" },
].flatMap((old) => [{ ...old, screen: "desktop", viewport: DESKTOP }, { ...old, screen: "phone", viewport: PHONE }]);
const oldOverview = (hash) => `${hash}?agentView=overview`;

it.each(OLD_OVERVIEWS)("opens the usual chat of $page from an old overview link on a $screen", async ({ hash, name, viewport }) => {
  await onPage({ ...viewport, hash: oldOverview(hash) }, async (page) => {
    await expectChatOnTop(page, name);
    expect(await hashOf(page)).toBe(hash);
  });
});

it("opens the usual chat from an old overview link to the page on screen", async () => {
  await onPage({ ...PHONE, hash: PAYMENTS }, async (page) => {
    expect(await page.locator("#conversation-host").isVisible()).toBe(false);
    await page.evaluate((hash) => { location.hash = hash; }, oldOverview(PAYMENTS));
    await settled(page);
    await expectVisibleChat(page, "Builder");
    expect(await hashOf(page)).toBe(PAYMENTS);
  });
});

it("stays put when the page refuses to be left, and shows the chat once it agrees", async () => {
  await onPage({ ...PHONE, hash: LANDING }, async (page) => {
    await page.evaluate(() => { window.__layoutModules.app.App.routeLeaveGuard = async () => Boolean(window.__mayLeave); });
    await chooseAgent(page, "Builder");
    expect(await hashOf(page)).toBe(LANDING);
    expect(await page.locator("#conversation-host").isVisible()).toBe(false);
    // The refused choice is spent: a later stand does not open it.
    await rerender(page);
    expect(await page.locator("#conversation-host").isVisible()).toBe(false);
    await page.evaluate(() => {
      window.__mayLeave = true;
      window.__layoutModules.app.App.routeLeaveGuard = async () => true;
    });
    await chooseAgent(page, "Builder");
    expect(await hashOf(page)).toBe(`${PAYMENTS}?agent=builder`);
    await expectVisibleChat(page, "Builder");
  });
}, 60_000);

const newAgentIn = (page, name) => menu(page).locator("a[data-new-agent]").and(page.getByTitle(`Add an agent to ${name}`, { exact: true }));
const composer = (page) => page.locator("#agent-rail #railinput");

const STARTS = [
  { place: "this workspace", from: PAYMENTS, owner: "Payment work", lands: `${PAYMENTS}?newAgent=1` },
  { place: "another workspace", from: LANDING, owner: "Payment work", lands: `${PAYMENTS}?newAgent=1` },
];
const FORMS = [{ form: "phone", ...PHONE }, { form: "desktop", ...DESKTOP }];

it.each(STARTS.flatMap((start) => FORMS.map((form) => ({ ...start, ...form }))))(
  "opens a new agent's composer for $place on a $form", async ({ from, owner, lands, width, height }) => {
    await onPage({ width, height, hash: from }, async (page) => {
      await agentsButton(page).click();
      await newAgentIn(page, owner).click();
      await settled(page);
      expect(await hashOf(page)).toBe(lands);
      await composer(page).waitFor({ state: "visible" });
      expect(await seenOnTop(composer(page))).toBe(true);
      await rerender(page);
      expect(await seenOnTop(composer(page))).toBe(true);
    });
  }, 60_000);

it("offers no new agent where a workspace takes none", async () => {
  await onPage({ ...PHONE, hash: PROJECT }, async (page) => {
    await agentsButton(page).click();
    expect(await newAgentIn(page, "Payment work").count()).toBe(1);
    expect(await newAgentIn(page, "Old import").count()).toBe(0);
  });
});

// A finger gets a taller and wider target than a pointer, and neither gets two that overlap.
it.each([["phone-320", { width: 320, height: 640, hasTouch: true }], ["phone-390", { ...PHONE, hasTouch: true }], ["desktop", DESKTOP]])(
  "keeps every workspace name on one line with room for its controls at %s", async (form, viewport) => {
    const target = viewport.hasTouch ? { width: 36, height: 44 } : { width: 24, height: 32 };
    await onPage({ ...viewport, hash: PAYMENTS }, async (page) => {
      await agentsButton(page).click();
      const long = menu(page).locator(".tb-workspace-group .mt", { hasText: "Landing page copy" });
      expect(await long.getAttribute("title")).toBe(LONG_NAME);
      const line = await long.evaluate((node) => ({ height: node.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(getComputedStyle(node).fontSize) * 2, clipped: node.scrollWidth > node.clientWidth,
        ellipsis: getComputedStyle(node).textOverflow, width: node.clientWidth }));
      expect(line.height).toBeLessThan(line.lineHeight);
      expect(line).toMatchObject({ clipped: true, ellipsis: "ellipsis" });
      expect(line.width).toBeGreaterThan(80);
      for (const control of await menu(page).locator("[data-new-agent], [data-workspace]").all()) {
        const box = await control.boundingBox();
        expect({ width: box.width, height: box.height }).toEqual(target);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      }
      expect(await menu(page).innerText()).not.toMatch(/\bready\b|\bOpen\b/);
      await captureLayout(page, `agents-menu-${form}.png`);
    });
  });

// Voice shares the bottom bar. Mute and Stop stay reachable over the Agents picker.

/** Runs in the page: the real voice controls over a live session's state. */
function mountLiveVoice() {
  const listeners = new Set();
  const calls = [];
  let state = { enabled: true, canStart: true, canTakeOver: false, connection: "live", mic: "ready", playback: "idle",
    mode: "open", hold: false, muted: false, pressed: false, inputLevel: 0.4, outputLevel: 0, error: null,
    shortcut: null, destination: null };
  const update = (patch) => {
    state = { ...state, ...patch };
    for (const listen of listeners) listen(state);
  };
  const controller = {
    state: () => state,
    subscribe(listen) { listeners.add(listen); return () => listeners.delete(listen); },
    start() { calls.push("start"); },
    stop() { calls.push("stop"); update({ connection: "off", mic: "released" }); },
    release() { calls.push("release"); },
    press() { calls.push("press"); return false; },
    setMode(mode) { update({ mode }); },
    setShortcut(shortcut) { update({ shortcut }); },
    setHold(hold) { update({ hold }); },
    setMuted(muted) { calls.push("mute"); update({ muted, mic: muted ? "muted" : "ready" }); },
  };
  window.__voice = { calls, state: () => state };
  window.__layoutModules.voice.mountVoiceControls(controller);
}

/** Runs in the page: the workspace on screen is renamed elsewhere, which redraws the bar. */
async function renameStandingWorkspace(name) {
  const { cache } = window.__layoutModules;
  const at = { deviceId: "dev", entityId: "" };
  const workspaces = (await cache.readCached({ ...at, kind: "workspaces" })).value
    .map((row) => (row.id === "payments" ? { ...row, name } : row));
  const feed = (await cache.readCached({ ...at, kind: "feed" })).value;
  await cache.writeCached({ ...at, kind: "workspaces" }, workspaces);
  await cache.writeCached({ ...at, kind: "feed" }, { ...feed, workspaces });
}

const VOICE_FORMS = [
  { form: "phone-320", width: 320, height: 640, host: "#voice-mobile" },
  { form: "phone-390", ...PHONE, host: "#voice-mobile" },
  { form: "desktop-901", width: 901, height: 760, host: "#voice-desktop" },
  { form: "desktop", ...DESKTOP, host: "#voice-desktop" },
];

const voiceAction = (voice, action) => voice.locator(`[data-voice-action="${action}"]`);

async function onVoicePage({ width, height, host }, check) {
  await onPage({ width, height, hash: PAYMENTS }, async (page) => {
    await page.evaluate(mountLiveVoice);
    const voice = page.locator(host);
    const stop = voiceAction(voice, "stop");
    await stop.waitFor();
    await check(page, voice, stop);
  });
}

const box = (locator) => locator.boundingBox();
const apart = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
const isInert = (locator) => locator.evaluate((node) => node.inert);
const voiceCalls = (page) => page.evaluate(() => window.__voice.calls);

async function expectVoiceWhileMenuIsOpen(at, voice) {
  const secondary = at.host === "#voice-mobile" ? "more" : "settings";
  await expect.poll(() => voiceAction(voice, secondary).isDisabled()).toBe(true);
  expect(await seenOnTop(voiceAction(voice, "mute"))).toBe(true);
  expect(await seenOnTop(voiceAction(voice, "stop"))).toBe(true);
}

it.each(VOICE_FORMS)("opens the menu beside live voice and gives voice back at $form", async (at) => {
  await onVoicePage(at, async (page, voice, control) => {
    const button = agentsButton(page);
    expect(await seenOnTop(button)).toBe(true);
    expect(await seenOnTop(control)).toBe(true);
    expect(apart(await box(button), await box(voice))).toBe(true);
    for (const { x, width } of [await box(button), await box(voice)]) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + width).toBeLessThanOrEqual(at.width);
    }
    await captureLayout(page, `agents-voice-${at.form}.png`);

    await button.click();
    await agentRow(page, "Checker").waitFor();
    await expectVoiceWhileMenuIsOpen(at, voice);
    expect(await seenOnTop(agentRow(page, "Checker"))).toBe(true);
    await captureLayout(page, `agents-voice-${at.form}-menu.png`);

    await page.keyboard.press("Escape");
    await control.waitFor({ state: "visible" });
    expect(await menu(page).count()).toBe(0);
    expect(await isInert(voice)).toBe(false);
    expect(await button.evaluate((node) => node === document.activeElement)).toBe(true);

    await chooseAgent(page, "Checker");
    await expectVisibleChat(page, "Checker");
    await control.waitFor({ state: "visible" });
    expect(await seenOnTop(control)).toBe(true);
    expect(apart(await box(composer(page)), await box(voice))).toBe(true);
    expect(await voiceCalls(page)).toEqual([]);
  });
}, 60_000);

it.each(VOICE_FORMS)("keeps the open menu when the bar redraws under live voice at $form", async (at) => {
  await onVoicePage(at, async (page, voice, control) => {
    await agentsButton(page).click();
    await page.keyboard.type("check");
    await agentRow(page, "Checker").waitFor();
    await page.evaluate((host) => {
      window.__drawn = document.querySelector("#toolbar .toolbar > *");
      window.__slot = document.querySelector(host);
    }, at.host);
    await page.evaluate(renameStandingWorkspace, "Billing work");
    await page.waitForFunction(() => !window.__drawn.isConnected);

    const filter = menu(page).locator(".tb-filter");
    expect(await filter.inputValue()).toBe("check");
    expect(await filter.evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await agentRow(page, "Checker").isVisible()).toBe(true);
    expect(await agentsButton(page).getAttribute("aria-expanded")).toBe("true");
    expect(await voice.evaluate(node => node === window.__slot)).toBe(true);
    await expectVoiceWhileMenuIsOpen(at, voice);
    await captureLayout(page, `agents-voice-${at.form}-redrawn.png`);

    await page.keyboard.press("Escape");
    await control.waitFor({ state: "visible" });
    expect(await agentsButton(page).evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await agentsButton(page).getAttribute("aria-expanded")).toBe("false");
    expect(apart(await box(agentsButton(page)), await box(voice))).toBe(true);
    expect(await seenOnTop(control)).toBe(true);
    expect(await voiceCalls(page)).toEqual([]);
  });
}, 60_000);

it.each(VOICE_FORMS)("mutes and stops voice from the open Agents menu at $form", async (at) => {
  await onVoicePage(at, async (page, voice, stop) => {
    await agentsButton(page).click();
    await agentRow(page, "Checker").waitFor();
    await expectVoiceWhileMenuIsOpen(at, voice);
    await voiceAction(voice, "mute").click();
    expect(await page.evaluate(() => window.__voice.state())).toMatchObject({ connection: "live", muted: true, mic: "muted" });

    await agentsButton(page).click();
    await agentRow(page, "Checker").waitFor();
    await expectVoiceWhileMenuIsOpen(at, voice);
    await stop.click();
    expect(await page.evaluate(() => window.__voice.state())).toMatchObject({ connection: "off", mic: "released" });
    expect(await voiceCalls(page)).toEqual(["mute", "stop"]);
  });
}, 60_000);

async function startPushToTalk(page) {
  await page.evaluate(async () => {
    const { controller, life, voice } = window.__layoutModules;
    const capture = [];
    const session = { ready: Promise.resolve(), capture: enabled => capture.push(enabled),
      chime() {}, setTalking() {}, close() {} };
    const control = controller.createVoiceController({ connect: () => session });
    window.__ptt = { state: control.state, capture };
    control.configure({ enabled: true, providerDeviceId: "dev" });
    life.mountVoiceLifecycle(control);
    voice.mountVoiceControls(control);
    control.setMode("ptt");
    await control.start();
  });
}

async function moveToCenter(page, control) {
  await control.waitFor();
  const { x, y, width, height } = await box(control);
  await page.mouse.move(x + width / 2, y + height / 2);
}

const pttState = (page) => page.evaluate(() => ({
  ...window.__ptt.state(), sentAudio: window.__ptt.capture.includes(true),
}));

it.each([0, 90])("mutes Push to talk when the Agents menu closes during a %i ms click", async (delay) => {
  await onPage({ width: 1280, height: 780, hash: PAYMENTS }, async (page) => {
    await startPushToTalk(page);
    const voice = page.locator("#voice-desktop");
    const mute = voiceAction(voice, "mute");
    const press = voiceAction(voice, "press");
    await agentsButton(page).click();
    await agentRow(page, "Checker").waitFor();
    await moveToCenter(page, mute);
    await page.mouse.down();
    if (delay) await page.waitForTimeout(delay);
    await page.mouse.up();
    await menu(page).waitFor({ state: "detached" });
    expect(await pttState(page)).toMatchObject({ muted: true, mic: "muted", sentAudio: false });

    await moveToCenter(page, press);
    await page.mouse.down();
    expect(await pttState(page)).toMatchObject({ muted: true, pressed: false, sentAudio: false });
    await page.mouse.up();

    await agentsButton(page).click();
    await agentRow(page, "Checker").waitFor();
    await moveToCenter(page, mute);
    await page.mouse.down();
    await page.mouse.up();
    await menu(page).waitFor({ state: "detached" });
    expect(await pttState(page)).toMatchObject({ muted: false, pressed: false, sentAudio: false });
    await moveToCenter(page, press);
    await page.mouse.down();
    expect(await pttState(page)).toMatchObject({ muted: false, pressed: true, sentAudio: true });
    await page.mouse.up();
  });
}, 60_000);

it("repaints the Push to talk button when a touch on Mute is canceled", async () => {
  await onPage({ width: 1280, height: 780, hasTouch: true, hash: PAYMENTS }, async (page) => {
    await startPushToTalk(page);
    const voice = page.locator("#voice-desktop");
    const mute = voiceAction(voice, "mute");
    await agentsButton(page).tap();
    await agentRow(page, "Checker").waitFor();
    await mute.waitFor();
    const { x, y, width, height } = await box(mute);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
    await menu(page).waitFor({ state: "detached" });
    expect(await mute.isVisible()).toBe(true);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await voiceAction(voice, "press").waitFor();
    expect(await pttState(page)).toMatchObject({ muted: false, pressed: false, sentAudio: false });
    await cdp.detach();
  });
}, 60_000);
