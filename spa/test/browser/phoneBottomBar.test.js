import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { settled } from "./chatMenuSeed.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, openFlowAgent, showFlowChat } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { update, voiceFixture, voiceModules } from "./voiceControlsFixture.mjs";

const modules = { ...voiceModules, ring: "src/connectionStatus.js", conversation: "src/core/conversationHost.js",
  confirmations: "src/core/voiceAgent/toolPreview.js", folder: "src/sheets/folderBrowserDialog.js", pane: "src/terminal/pane.js" };
const bootModules = { app: "src/app.js", ring: modules.ring, gate: "src/views/gate.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim],
  [...chatOverviewModuleGroups(modules), bootModules].map(Object.values));
const footer = "#phone-bottom-bar";
const input = "#agent-rail .thread-composer textarea";
const status = "#connection-status-button";
const LIVE = { connection: "live", mic: "ready", playback: "playing", outputLevel: 0.75, inputLevel: 0.6 };
const appBody = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

async function mount(page, basePath) {
  await voiceFixture(page, basePath, modules);
  await page.evaluate(() => window.__layoutModules.ring.mountConnectionStatus());
  await page.locator(footer).waitFor();
  await page.locator(status).waitFor();
}

function onTop(node) {
  const { x, y, width, height } = node.getBoundingClientRect();
  return width >= 1 && height >= 1 && node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}

async function bootShell(page, basePath, hash) {
  await page.goto(new URL(`${basePath}src/styles.css`, page.url()).href);
  await mountLayout(page, appBody, { basePath });
  await loadBrowserModules(page, bootModules, basePath);
  await page.evaluate(hash => {
    history.replaceState(null, "", hash);
    const { app, ring, gate } = window.__layoutModules;
    app.initRouter();
    ring.mountConnectionStatus();
    void gate.boot();
  }, hash);
}

it("keeps the composer clear when the app boots on a cached chat link before the device answers", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const cold = Promise.withResolvers();
    let reply = cold.promise;
    await page.route("**/api/devices", async route => route.fulfill({ json: { devices: await reply } }));

    const coldRequest = page.waitForRequest("**/api/devices");
    await bootShell(page, basePath, "#/inbox");
    await coldRequest;
    expect(await page.locator(footer).isHidden()).toBe(true);
    cold.resolve([{ id: "flow-device", name: "Fixture computer", fingerprint: "AABBCCDD", status: "offline" }]);
    await page.getByRole("button", { name: "Connection", exact: true }).waitFor();
    expect(await page.locator(status).evaluate(onTop)).toBe(true);

    await page.goto(new URL(`${basePath}src/styles.css`, page.url()).href);
    await voiceFixture(page, basePath, modules);
    const cached = Promise.withResolvers();
    reply = cached.promise;
    const cachedRequest = page.waitForRequest("**/api/devices");
    try {
      await bootShell(page, basePath, "#/device/flow-device/project/p/changes?source=code&agent=project-pin");
      await cachedRequest;
      const field = page.locator(input);
      await field.waitFor();
      expect(await field.evaluate(onTop)).toBe(true);
      await field.fill("A draft before the device answers");
      const send = page.locator("#rail-composer .composer-send");
      expect(await field.evaluate(onTop)).toBe(true);
      expect(await send.evaluate(onTop)).toBe(true);
      const composer = await page.locator("#rail-composer").boundingBox();
      expect(composer.y + composer.height).toBeLessThanOrEqual((await page.locator(footer).boundingBox()).y);
    } finally {
      cached.resolve([]);
    }
  }, { width: 320, height: 568, hasTouch: true });
}, 75_000);

async function openDeviceMenu(page) {
  expect(await page.locator(status).evaluate(onTop)).toBe(true);
  await page.locator(status).tap();
  const menu = page.getByRole("group", { name: "Devices and settings" });
  await menu.waitFor();
  // Even with reduced motion, a notice can keep its old z-index for the first frame.
  await settled(page);
  expect(await menu.getByRole("button", { name: "App settings" }).evaluate(onTop)).toBe(true);
  return menu;
}

async function openTaskDiscussion(page) {
  await page.evaluate(async () => {
    const { tasks, conversation } = window.__layoutModules;
    const deviceId = "flow-device";
    const projectId = "p";
    const taskId = "task-fixture";
    await tasks.writeTasksRecord(deviceId, projectId, tasks.tasksRecord([
      { id: taskId, number: 1, title: "Review the layout", project_id: projectId, state: "open", status: "in_progress" },
    ], []));
    conversation.openConversation({ kind: "task", key: `task:${taskId}`, taskId, projectId, deviceId, projectKey: `${deviceId}/${projectId}` });
  });
  await page.locator('#conversation-host[data-conversation="task"] #task-chat').waitFor();
}

it("keeps the same phone bar nodes and status targets over pages, chat, the Inbox, task discussion and settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34, right: 12 } });
    await mount(page, basePath);
    await page.evaluate(() => window.__layoutModules.layout.revealFace("detail", { still: true }));
    expect(await page.getByText("Select a conversation", { exact: true }).isVisible()).toBe(true);
    const emptyPanel = await page.locator("#side-panel").boundingBox();
    expect(emptyPanel.y + emptyPanel.height).toBeLessThan((await page.locator(footer).boundingBox()).y);
    await page.evaluate(() => window.__layoutModules.layout.setPanelOpen(false));
    const selectors = [footer, status, "#console-region", "#status-tools", "#voice-mobile [data-voice-action=start]"];
    await page.evaluate(selectors => { window.__phoneNodes = selectors.map(selector => document.querySelector(selector)); }, selectors);
    const original = await page.locator(status).boundingBox();
    expect(original).toEqual({ x: 334, y: 622, width: 44, height: 44 });
    const sameBar = async () => {
      expect(await page.locator(status).boundingBox()).toEqual(original);
      expect(await page.evaluate(selectors => selectors.every((selector, index) =>
        document.querySelector(selector) === window.__phoneNodes[index]), selectors)).toBe(true);
    };
    await captureLayout(page, "phone-390-empty-console.png");
    await openDeviceMenu(page);
    await page.keyboard.press("Escape");
    await openFlowAgent(page, "project-pin");
    await sameBar();
    await openDeviceMenu(page);
    await captureLayout(page, "phone-390-device-menu.png");
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list"));
    await sameBar();
    await openDeviceMenu(page);
    await page.keyboard.press("Escape");
    await openTaskDiscussion(page);
    await sameBar();
    const menu = await openDeviceMenu(page);
    await menu.getByRole("button", { name: "App settings" }).tap();
    await page.waitForFunction(() => window.__layoutModules.app.App.route.name === "account");
    await sameBar();
    expect(await page.locator("#console-region .console-head").count()).toBe(0);
    await openDeviceMenu(page);
  }, { width: 390, height: 700, hasTouch: true });
}, 40_000);

async function seedTerminals(page, names, sourceName) {
  await page.evaluate(async ({ names, sourceName }) => {
    const { cache, directory } = window.__layoutModules;
    const { record, terminals } = window.__flowDevices["flow-device"];
    const source = record.sources.find(({ id }) => id === "code");
    if (sourceName) {
      source.name = sourceName;
      await cache.writeCached({ deviceId: "flow-device", entityId: "", kind: "projects" }, [record]);
    }
    const tabs = names.map((name, index) => ({ name, term_id: `term-${index}` }));
    terminals.set("code", tabs);
    const entityId = directory.directoryCacheId({ project_id: "p", source_id: source.id, source_path: source.path });
    await cache.writeCached({ deviceId: "flow-device", entityId, kind: "terminals" }, { tabs });
  }, { names, sourceName });
  await expect.poll(() => page.locator(".console-tabs .console-tab").count()).toBe(names.length);
}

it("folds the tabs when voice needs the space and restores the same nodes when voice stops", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await seedTerminals(page, ["Shell"]);
    const bar = page.locator("#phone-bottom-bar");
    const tab = bar.locator(".console-tabs .console-tab-name");
    const overflow = bar.getByRole("button", { name: "Consoles (1)" });
    await tab.evaluate(node => { window.__phoneConsoleTab = node; });
    await tab.waitFor();
    await bar.getByRole("button", { name: "Start voice" }).tap();
    await overflow.waitFor();
    await tab.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await bar.getByRole("button", { name: "Mute microphone" }).tap();
    await bar.getByRole("button", { name: "Unmute microphone" }).waitFor();
    await bar.getByRole("button", { name: "Stop voice" }).tap();
    await tab.waitFor();
    expect(await tab.evaluate(node => node === window.__phoneConsoleTab)).toBe(true);
    await overflow.waitFor({ state: "hidden" });
  }, { width: 390, height: 700, hasTouch: true });
}, 40_000);

const consoleMenu = (page) => page.getByRole("group", { name: "Consoles", exact: true });
const showConsoles = (page, count) => page.getByRole("button", { name: `Consoles (${count})` }).tap();

it.each([
  { width: 390, voice: false, names: ["Shell"] },
  { width: 320, voice: true, names: ["Shell", "Build output", "Watch"] },
])("hides console controls behind both phone panels at $width px", async ({ width, voice, names }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => window.__flowGreet());
    await seedTerminals(page, names);
    await update(page, voice ? LIVE : { enabled: false });
    const bar = page.locator(footer);
    const head = bar.locator(".console-head");
    const trigger = bar.locator(".phone-console-count");
    const tab = bar.locator(".console-tab.active .console-tab-name");
    const terminal = bar.locator(".project-terminal-screen");
    const device = page.locator(status);
    const consoleControl = voice ? trigger : head;
    if (voice) {
      await showConsoles(page, names.length);
      await consoleMenu(page).getByRole("button", { name: "Code · Shell", exact: true }).tap();
    } else {
      await head.locator(".console-tab-name").tap();
    }
    await consoleControl.waitFor();
    await terminal.waitFor();
    const nodes = await Promise.all([tab.elementHandle(), terminal.elementHandle()]);
    const original = await Promise.all([bar.boundingBox(), device.boundingBox()]);
    const terminalCalls = () => page.evaluate(() => window.__flowCalls.filter(({ method }) => (
      ["term.attach", "term.create", "term.close"].includes(method)
    )));
    const calls = await terminalCalls();
    await captureLayout(page, `2158-${width}-page.png`);

    if (voice) await showConsoles(page, names.length);
    // Opening via the layout also exercises dismissal when there is no outside pointer press.
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list", { still: true }));
    for (const [panel, face] of [["inbox", "list"], ["chat", "detail"]]) {
      await page.locator(`body[data-phone-panel][data-panel-face="${face}"].panel-open`).waitFor({ state: "attached" });
      expect(await head.isHidden(), `console tabs with ${panel} open`).toBe(true);
      expect(await trigger.isHidden(), `console menu button with ${panel} open`).toBe(true);
      expect(await bar.locator("#phone-console-menu").evaluate(menu => menu.hidden)).toBe(true);
      expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      expect(await Promise.all([bar.boundingBox(), device.boundingBox()])).toEqual(original);
      expect(await device.evaluate(onTop)).toBe(true);
      for (const action of ["Mute microphone", "Stop voice"]) {
        const button = bar.getByRole("button", { name: action });
        if (voice) expect(await button.evaluate(onTop)).toBe(true);
        else expect(await button.count()).toBe(0);
      }
      await captureLayout(page, `2158-${width}-${panel}.png`);
      await clearFlowPage(page);
      await consoleControl.waitFor();
      for (const [index, locator] of [tab, terminal].entries()) {
        expect(await locator.evaluate((node, originalNode) => node === originalNode, nodes[index])).toBe(true);
      }
      if (panel === "inbox") await openFlowAgent(page, "project-pin");
    }
    expect(await terminalCalls()).toEqual(calls);
    await captureLayout(page, `2158-${width}-restored.png`);
  }, { width, height: width === 320 ? 568 : 780, hasTouch: true });
}, 40_000);

it("keeps the page's console over a conversation and the Inbox without losing the draft", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => window.__flowGreet());
    await seedTerminals(page, ["Shell", "Build output", "Watch", "Tests"], "Application source");
    await openFlowAgent(page, "project-pin");
    await page.locator(input).fill("Keep this draft while I check the logs.");
    await clearFlowPage(page);
    await update(page, LIVE);
    const menu = consoleMenu(page);
    await showConsoles(page, 4);
    await menu.getByRole("button", { name: "Application source · Build output", exact: true }).tap();
    const terminal = page.locator('#console-region[data-size="half"] .console-body');
    const trigger = page.locator(`${footer} .phone-console-count`);
    await terminal.waitFor();
    await terminal.locator(".project-terminal-screen").waitFor();
    await showFlowChat(page);
    expect(await page.locator(input).inputValue()).toContain("Keep this draft");
    expect(await page.locator(input).evaluate(onTop)).toBe(true);
    await trigger.waitFor({ state: "hidden" });
    await captureLayout(page, "phone-390-half-console.png");
    await openDeviceMenu(page);
    await page.keyboard.press("Escape");
    await clearFlowPage(page);
    await showConsoles(page, 4);
    expect(await menu.locator('[aria-current="true"]').innerText()).toContain("Build output");
    const source = menu.getByLabel("Terminal source");
    expect(await source.locator("option:checked").innerText()).toBe("Application source");
    expect((await source.boundingBox()).width).toBeGreaterThan(200);
    await captureLayout(page, "phone-390-console-menu.png");
    await menu.getByRole("button", { name: "Over the whole view" }).tap();
    const full = page.locator('#console-region[data-size="full"] .console-body');
    await full.waitFor();
    await showConsoles(page, 4);
    await page.evaluate(() => window.__layoutModules.layout.revealFace("detail"));
    expect(await full.evaluate(node => node.contains(document.elementFromPoint(20, 40)))).toBe(true);
    expect(await trigger.evaluate(onTop)).toBe(true);
    expect(await trigger.getAttribute("aria-expanded")).toBe("true");
    await menu.getByRole("button", { name: "Half the view" }).waitFor();
    await captureLayout(page, "phone-390-full-console-over-chat.png");
    await openDeviceMenu(page);
    await page.keyboard.press("Escape");
    expect(await page.locator('[data-voice-action="stop"]:visible').evaluate(onTop)).toBe(true);
    await showConsoles(page, 4);
    await menu.getByRole("button", { name: "Half the view" }).tap();
    await terminal.waitFor();
    await trigger.waitFor({ state: "hidden" });
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    expect(await page.locator(input).evaluate(onTop)).toBe(true);
    expect(await page.locator(input).inputValue()).toBe("Keep this draft while I check the logs.");
    await captureLayout(page, "phone-390-chat-after-shrinking-console.png");
    await clearFlowPage(page);
    await showConsoles(page, 4);
    await menu.getByRole("button", { name: "Over the whole view" }).tap();
    await full.waitFor();
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list"));
    expect(await full.evaluate(onTop)).toBe(true);
    await showConsoles(page, 4);
    await menu.getByRole("button", { name: "Shut the console" }).tap();
    await page.locator("#console-region .console-body").waitFor({ state: "hidden" });
    await trigger.waitFor({ state: "hidden" });
    await page.locator("#side-panel [data-panel-close]:visible").tap();
    await showConsoles(page, 4);
    await menu.getByRole("button", { name: "Close Application source · Tests" }).tap();
    await page.getByRole("button", { name: "Consoles (3)" }).waitFor();
    expect(await menu.getByRole("button", { name: "Close Application source · Tests" }).count()).toBe(0);
    await menu.getByRole("button", { name: "New console" }).tap();
    await expect.poll(() => page.evaluate(() => window.__flowCalls.some(call => call.method === "term.create" && call.params.source_id === "code"))).toBe(true);
    expect(await page.locator("body").getAttribute("data-panel-face")).toBe("list");
  }, { width: 390, height: 780, hasTouch: true });
}, 40_000);

it.each([
  { controls: "inline", panel: "#conversation-host", size: "half" },
  { controls: "folded", panel: "#inbox-rail", size: "collapsed" },
])("returns keyboard focus to the panel when $controls console controls hide", async ({ controls, panel, size }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => window.__flowGreet());
    const folded = controls === "folded";
    await seedTerminals(page, folded ? ["Shell", "Watch", "Tests"] : ["Shell"]);
    await update(page, folded ? LIVE : { enabled: false });
    await openFlowAgent(page, "project-pin");
    await clearFlowPage(page);
    const grow = page.locator(`${footer} .console-grow`);
    const menu = consoleMenu(page);
    if (folded) {
      await showConsoles(page, 3);
      await menu.getByRole("button", { name: "Code · Shell", exact: true }).tap();
      await showConsoles(page, 3);
      await menu.getByRole("button", { name: "Over the whole view" }).tap();
    } else {
      await page.locator(`${footer} .console-tab-name`).tap();
      await grow.tap();
    }
    await page.locator('#console-region[data-size="full"] .project-terminal-screen').waitFor();

    if (folded) {
      await page.evaluate(() => window.__layoutModules.layout.revealFace("list", { still: true }));
      await page.getByRole("button", { name: "Consoles (3)" }).press("Enter");
    } else {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.locator("#inbox-open").tap();
      await page.locator(input).tap();
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const action = folded ? menu.getByRole("button", { name: "Shut the console" }) : grow;
    await action.press("Enter");
    await page.locator(`#console-region[data-size="${size}"]`).waitFor();
    await page.locator(`${footer}[data-console-controls-hidden]`).waitFor();
    const face = page.locator(panel);
    expect(await face.evaluate(node => document.activeElement === node)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await face.evaluate(node => node.contains(document.activeElement) && document.activeElement !== node)).toBe(true);
  }, { width: 390, height: 844, hasTouch: true });
}, 40_000);

it("returns terminal focus to the Inbox when it hides the console controls", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => window.__flowGreet());
    await seedTerminals(page, ["Shell"]);
    await page.locator(".console-tab-name").tap();
    await page.locator(".project-terminal-screen").waitFor();
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list", { still: true }));
    await page.locator(`${footer}[data-console-controls-hidden]`).waitFor();
    await page.locator(".project-terminal-screen").evaluate(screen => {
      screen.tabIndex = -1;
      screen.focus();
    });
    await seedTerminals(page, []);
    await page.locator('#console-region[data-size="collapsed"]').waitFor();
    expect(await page.locator("#inbox-rail:focus").count()).toBe(1);
  }, { width: 390, height: 844, hasTouch: true });
}, 40_000);

it("keeps terminal keyboard focus across phone widths without moveBefore", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath, modules);
    await page.evaluate(() => window.__flowGreet());
    await seedTerminals(page, ["Shell"]);
    await page.locator(".console-tab-name").click();
    const placeholder = page.locator(".project-terminal-screen");
    await placeholder.evaluate(async element => {
      Element.prototype.moveBefore = undefined;
      window.__terminalKeys = [];
      const { terminal } = await window.__layoutModules.pane.mountTerminalPane(element.parentElement, {
        attach: async () => {}, resize: async () => {}, input: async data => { window.__terminalKeys.push(data); },
      });
      terminal.focus();
    });
    const screen = page.locator(".term-screen");
    expect(await screen.evaluate(element => document.activeElement === element)).toBe(true);
    for (const width of [520, 521]) {
      await page.setViewportSize({ width, height: 780 });
      await page.waitForFunction(phone => Boolean(document.querySelector("#phone-bottom-bar #console-region")) === phone, width === 520);
      expect(await screen.evaluate(element => document.activeElement === element)).toBe(true);
      await page.keyboard.press("A");
      if (width === 520) {
        await page.evaluate(() => window.__layoutModules.layout.revealFace("list", { still: true }));
        expect(await page.locator("#view").evaluate(element => element.inert)).toBe(true);
        // Opening the Inbox moves focus into it. Focus the console above the Inbox before resizing back.
        await screen.focus();
      }
    }
    expect(await page.evaluate(() => window.__terminalKeys)).toEqual(["A", "A"]);
  }, { width: 521, height: 780 });
}, 40_000);

it("keeps Mute and device status tappable around a folder chooser with trapped Tab", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await update(page, LIVE);
    await page.evaluate(() => {
      const host = document.createElement("div");
      document.querySelector("#root").append(host);
      window.__layoutModules.folder.openFolderBrowserDialog(host, { title: "Add folder", headingId: "folder-title",
        bodyHtml: '<input aria-label="Folder name"><button>Choose</button>', restoreFocus: () => null });
    });
    const dialog = page.getByRole("dialog", { name: "Add folder" });
    await dialog.waitFor();
    const mute = page.locator('#voice-mobile [data-voice-action="mute"]');
    expect(await mute.evaluate(onTop)).toBe(true);
    await mute.tap();
    expect(await mute.getAttribute("aria-pressed")).toBe("true");
    await openDeviceMenu(page);
    expect(await dialog.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.getByRole("group", { name: "Devices and settings" }).waitFor({ state: "hidden" });
    await dialog.getByRole("button", { name: "Choose" }).focus();
    await page.keyboard.press("Tab");
    expect(await dialog.getByRole("textbox").evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }, { width: 390, height: 780, hasTouch: true });
}, 40_000);

it("keeps the device menu's settings row clickable above a persistent notice", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await update(page, { enabled: false });
    await page.evaluate(() => window.__layoutModules.notify.notifyError("Test device needs attention"));
    await page.getByText("Test device needs attention").waitFor();
    const menu = await openDeviceMenu(page);
    await menu.getByRole("button", { name: "App settings" }).tap();
    await page.waitForFunction(() => window.__layoutModules.app.App.route.name === "account");
  }, { width: 390, height: 780, hasTouch: true });
}, 40_000);

it.each([[320, 568, 250], [390, 760, 286]])("keeps the last message, Send and voice above a %i px phone's keyboard", async (width, height, keyboard) => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await seedTerminals(page, ["Shell", "Logs"]);
    await openFlowAgent(page, "project-pin");
    await page.locator(input).fill("The phone layout looks good.");
    const message = page.locator("#agent-rail .thread-message:visible").last();
    await message.waitFor();
    const messageBody = message.locator(".thread-body");
    const send = page.locator("#agent-rail").getByRole("button", { name: "Send message", exact: true });
    const visibleEnd = height - keyboard;
    await page.evaluate(visibleEnd => {
      const viewport = window.visualViewport;
      Object.defineProperty(viewport, "height", { value: visibleEnd });
      viewport.dispatchEvent(new Event("resize"));
    }, visibleEnd);
    for (const [name, state] of [["stopped", { connection: "off", playback: "idle" }], ["talking", LIVE]]) {
      await update(page, state);
      await expect.poll(() => page.locator(status).evaluate(node => node.getBoundingClientRect().bottom)).toBe(visibleEnd);
      const bar = await page.locator(status).boundingBox();
      expect(bar.x + bar.width).toBeLessThanOrEqual(width - 8);
      for (const [name, target] of Object.entries({ composer: page.locator(input), lastMessage: messageBody, send, status: page.locator(status) })) {
        await expect.poll(() => target.evaluate(onTop), { message: name }).toBe(true);
        const box = await target.boundingBox();
        expect(box.y + box.height).toBeLessThanOrEqual(visibleEnd);
      }
      const composer = page.locator("#rail-composer .composer");
      await expect.poll(async () => {
        const box = await messageBody.boundingBox();
        return (await composer.boundingBox()).y - box.y - box.height;
      }).toBeGreaterThanOrEqual(12);
      if (width === 320) expect(await page.locator("#rail-body").evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      await captureLayout(page, `phone-${width}-keyboard-${name}.png`);
    }
    await send.tap({ trial: true });
    await openDeviceMenu(page);
  }, { width, height, hasTouch: true });
}, 40_000);

it("keeps the device menu above voice controls and a voice approval over the conversation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await seedTerminals(page, ["Shell", "Build output"]);
    await openFlowAgent(page, "project-pin");
    await update(page, LIVE);
    await captureLayout(page, "phone-390-dark.png");
    const voice = page.locator("#voice-mobile");
    await voice.getByRole("button", { name: /Open voice controls/ }).tap();
    const controls = voice.getByRole("dialog", { name: "Voice controls" });
    await controls.getByRole("button", { name: "Open mic" }).waitFor();
    expect(await controls.getByRole("button", { name: "Push to talk", exact: true }).count()).toBe(1);
    expect(await controls.getByRole("button", { name: /Mute|shortcut/ }).count()).toBe(0);
    expect(await controls.getByRole("link", { name: "Voice settings" }).isVisible()).toBe(true);
    await captureLayout(page, "phone-390-voice-menu.png");
    await controls.getByRole("button", { name: "Push to talk", exact: true }).tap();
    await controls.getByRole("button", { name: "Hold to talk", exact: true }).waitFor();
    await captureLayout(page, "phone-390-voice-ptt.png");
    await openDeviceMenu(page);
    await page.keyboard.press("Escape");
    await page.evaluate(async () => {
      const { confirmations, preference } = window.__layoutModules;
      const account = { id: "phone-bar-confirmation", current: () => true };
      await preference.saveVoiceSettings(account, { enabled: true });
      const { revision } = await preference.readVoiceSettings(account);
      const life = { signal: new AbortController().signal, current: () => true, policyRevision: revision, waitForUser: ask => ask() };
      void confirmations.createVoiceConfirmations(account).preview({ title: "Message an agent", target: "Project agent",
        message: "Please check the layout at 320 pixels.", confirmLabel: "Send message" }, life);
    });
    const approval = page.getByRole("dialog", { name: "Message an agent" });
    await approval.waitFor();
    await captureLayout(page, "phone-390-voice-approval.png");
    await openDeviceMenu(page);
    expect(await approval.isVisible()).toBe(true);
  }, { width: 390, height: 780, hasTouch: true });
}, 40_000);

async function sampleChatSeam(page) {
  const image = (await page.screenshot()).toString("base64");
  return page.evaluate(async image => {
    const bytes = Uint8Array.from(atob(image), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    const bottom = Math.floor(document.querySelector("#conversation-host").getBoundingClientRect().bottom);
    const pixel = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data).join(",");
    return Array.from({ length: 8 }, (_, index) => bottom - index - 1).every(y =>
      pixel(0, y) === pixel(12, y) && pixel(canvas.width - 1, y) === pixel(canvas.width - 13, y));
  }, image);
}

it("paints the same conversation background at both bottom corners in light and dark", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await openFlowAgent(page, "project-pin");
    await page.keyboard.press("Tab");
    await page.locator("#conversation-host").focus();
    expect(await page.locator("#conversation-host:focus").count()).toBe(1);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      for (const [state, patch] of [["off", { enabled: false }], ["stopped", { enabled: true, connection: "off" }], ["talking", LIVE]]) {
        await update(page, patch);
        expect(await sampleChatSeam(page), `${theme}, voice ${state}`).toBe(true);
      }
      await captureLayout(page, `phone-390-corners-${theme}.png`);
    }
  }, { width: 390, height: 780, hasTouch: true });
}, 40_000);
