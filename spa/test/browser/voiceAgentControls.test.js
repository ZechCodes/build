import epochGreeting from "../../../fixtures/api/v1/writes/epoch-greeting.json";
import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow } from "./projectWorkspaceFlowFixture.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { sidePanelAtRest } from "./hostedChatShell.mjs";
import { action, coveredControls, update, voiceFixture, voiceModules } from "./voiceControlsFixture.mjs";
import { task } from "../trackerWireFixture.js";

const modules = { ...voiceModules, reviewBatch: "src/core/taskReviewBatch.js", reviewSupport: "src/core/taskReviewSupport.js",
  confirm: "src/core/confirm.js" };
const fixtureGroups = [...chatOverviewModuleGroups(voiceModules), ...chatOverviewModuleGroups(modules)];
const session = await useLayoutSession([deviceShim, flowTerminalShim], fixtureGroups.map(Object.values));

const events = (page) => page.evaluate(() => window.__voiceFixture.events.map(([action]) => action));

const workspaceHeaderControls = [
  ".tb-project", ".tb-workspace-link", '[data-select="agents"]',
  "[data-workspace-lock]", '[data-select="workspace-actions"]',
];

async function expectVoiceBubble(start, size, width, height) {
  expect(await start.getAttribute("aria-label")).toBe("Start voice");
  expect(await start.boundingBox()).toMatchObject({ width, height });
  const icon = start.locator("svg");
  expect(await icon.boundingBox()).toMatchObject({ width: size, height: size });
  expect(await icon.locator("path").count()).toBe(2); // Bubble outline and sound bars.
  expect(await icon.getAttribute("aria-hidden")).toBe("true");
  expect(await icon.getAttribute("stroke")).toBe("currentColor");
}

it("keeps desktop voice in the bottom bar and keeps a held press while the page changes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const header = page.locator("#toolbar .toolbar");
    const controls = page.locator("#voice-desktop");
    const start = action(controls, "start");
    await start.waitFor();
    await expectVoiceBubble(start, 18, 36, 34);
    await update(page, { canStart: false });
    expect(await controls.getByRole("button", { name: "Voice provider unavailable" }).isDisabled()).toBe(true);
    await update(page, { canStart: true });
    expect(await header.locator(".chat-head-device").textContent()).toBe("Fixture computer");
    expect(await controls.getByRole("button").count()).toBe(1);
    await captureLayout(page, "voice-desktop-stopped.png");
    await start.click();
    expect(await events(page)).toEqual(["start"]);
    expect(await controls.locator(".voice-wave span").count()).toBe(8);
    await captureLayout(page, "voice-desktop-listening.png");
    await update(page, { playback: "playing", outputLevel: 0.7, inputLevel: 0.5 });
    await captureLayout(page, "voice-desktop-speaking.png");
    await action(controls, "mute").click();
    expect(await action(controls, "mute").getAttribute("aria-pressed")).toBe("true");
    await captureLayout(page, "voice-desktop-muted.png");
    await action(controls, "hold").click();
    expect(await action(controls, "hold").getAttribute("aria-pressed")).toBe("true");
    await captureLayout(page, "voice-desktop-held.png");
    await action(controls, "hold").click();
    await action(controls, "mute").click();
    await action(controls, "settings").click();
    await page.getByRole("button", { name: "Set shortcut", exact: true }).click();
    await page.keyboard.press("Alt+V");
    expect(await page.getByRole("button", { name: "Alt+V", exact: true }).isVisible()).toBe(true);
    await page.getByRole("button", { name: "Push to talk", exact: true }).click();
    await captureLayout(page, "voice-desktop-push-to-talk.png");
    const press = action(controls, "press");
    const box = await press.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    expect(await events(page)).toEqual(["start", "press"]);
    await captureLayout(page, "voice-desktop-push-to-talk-pressed.png");
    await redrawToolbar(page);
    await page.evaluate(() => window.__flowNavigate({
      name: "workspace", deviceId: "flow-device", projectId: "p", workspaceId: "child", tab: "changes", sourceId: "code",
    }));
    expect(await events(page)).toEqual(["start", "press"]);
    expect(await press.evaluate(el => el === document.activeElement)).toBe(true);
    await page.mouse.up();
    expect(await events(page)).toEqual(["start", "press", "release"]);
    await page.mouse.down();
    await page.mouse.move(box.x - 30, box.y + box.height / 2);
    await page.mouse.up();
    expect(await events(page)).toEqual(["start", "press", "release", "press", "release"]);
    await page.evaluate(async () => {
      await window.__layoutModules.cache.writeCached({
        deviceId: "flow-device", entityId: "", kind: "workspace-lock-support",
      }, { setLocked: true });
      await window.__flowNavigate({
        name: "workspace", deviceId: "flow-device", projectId: "p", workspaceId: "child", tab: "changes", sourceId: "code",
      });
      window.__layoutModules.toolbar.toolbarRouteChanged();
    });
    await header.locator("[data-workspace-lock]").waitFor();
    // Voice leaves the head alone, so the machine stands wherever the page has room for it.
    for (const width of [1024, 901, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => header.evaluate(coveredControls, [".chat-head-device", ...workspaceHeaderControls]), { message: `${width}px` })
        .toEqual([]);
      expect(await header.locator(".tb-workspace-link .tb-name").evaluate((name) => name.clientWidth), `${width}px`)
        .toBeGreaterThanOrEqual(40);
      expect(await header.locator(".tb-project").getAttribute("aria-label")).toContain("Fixture computer");
      await captureLayout(page, `voice-desktop-workspace-${width}.png`);
    }
    expect(await action(controls, "stop").isVisible()).toBe(true);
    await captureLayout(page, "voice-desktop-workspace-toolbar.png");
    await action(controls, "stop").click({ position: { x: 2, y: 3 } });
    expect(await events(page)).toEqual(["start", "press", "release", "press", "release", "stop"]);
  }, { width: 1280, height: 800 });
}, 40_000);

const notice = "Was that for voice?";
const spokenStatus = (page) => page.locator('.sr-only[role="status"]').filter({ hasText: "Answer" }).textContent();

it("asks beside the desktop controls whether ignored speech was for voice", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const controls = page.locator("#voice-desktop");
    await action(controls, "start").click();
    const answer = action(controls, "answer");
    expect(await answer.isVisible()).toBe(false);
    for (const width of [1280, 1024, 901, 761]) {
      await page.setViewportSize({ width, height: 800 });
      await update(page, { ignored: false });
      const before = await action(controls, "stop").boundingBox();
      await update(page, { ignored: true });
      expect(await controls.getByText(notice).isVisible()).toBe(true);
      await expect.poll(() => page.locator("#status-tools").evaluate(coveredControls,
        ['[data-voice-action="answer"]', '[data-voice-action="mute"]', '[data-voice-action="stop"]']), { message: `${width}px` }).toEqual([]);
      expect(await action(controls, "stop").boundingBox(), `${width}px`).toEqual(before);
      expect(await page.locator(".console-head").evaluate((bar) => bar.scrollWidth - bar.clientWidth), `${width}px`).toBeLessThanOrEqual(0);
      const cut = await controls.getByText(notice).evaluate((words) => words.scrollWidth - words.clientWidth);
      if (width > 901) expect(cut, `${width}px`).toBeLessThanOrEqual(0);
      await captureLayout(page, `voice-ignored-desktop-${width}.png`);
    }
    expect(await spokenStatus(page)).toBe("Was that for voice? Press Answer to get a reply.");
    expect(await page.evaluate(() => document.activeElement?.dataset.voiceAction)).not.toBe("answer");
    await answer.click();
    expect(await events(page)).toEqual(["start", "answer"]);
    expect(await answer.isVisible()).toBe(false);
    expect(await page.locator('.sr-only[role="status"]').filter({ hasText: "Answer" }).count()).toBe(0);
  }, { width: 1280, height: 800 });
}, 40_000);

const focusedAction = (page) => page.evaluate(() => document.activeElement?.dataset.voiceAction);

/** Presses Answer, or lets its question go away, and then presses Enter again. */
async function pressesEnterOnAnswer(page, controls, withdrawn) {
  await update(page, { ignored: true });
  await action(controls, "answer").focus();
  if (withdrawn) await update(page, { ignored: false });
  else await page.keyboard.press("Enter");
  expect(await focusedAction(page)).toBe("mute");
  await page.keyboard.press("Enter");
  expect(await action(controls, "mute").getAttribute("aria-pressed")).toBe("true");
  await page.keyboard.press("Enter");
  expect(await action(controls, "stop").isVisible()).toBe(true);
}

it("never ends voice when Enter is pressed again after Answer", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const controls = page.locator("#voice-desktop");
    await action(controls, "start").click();
    for (const withdrawn of [false, true]) await pressesEnterOnAnswer(page, controls, withdrawn);
    await update(page, { ignored: true });
    await action(controls, "answer").focus();
    await update(page, { ignored: false, mode: "ptt" });
    expect(await focusedAction(page)).toBe("settings");
    expect(await events(page)).toEqual(["start", "answer"]);

    // The focus stays where the user put it.
    await update(page, { ignored: true, mode: "open" });
    await action(controls, "hold").focus();
    await update(page, { ignored: false });
    expect(await focusedAction(page)).toBe("hold");
  }, { width: 1280, height: 800 });
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    await update(page, { connection: "live", mic: "ready" });
    const phone = page.locator("#voice-mobile");
    await action(phone, "more").tap();
    for (const withdrawn of [false, true]) await pressesEnterOnAnswer(page, phone, withdrawn);
    expect(await events(page)).toEqual(["answer"]);
  }, { width: 375, height: 812, hasTouch: true, isMobile: true });
}, 40_000);

it("marks unheard speech in the phone bar and lets the reader Answer in voice controls", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const phone = page.locator("#voice-mobile");
    const more = action(phone, "more");
    const tray = phone.getByRole("dialog", { name: "Voice controls" });
    await update(page, { connection: "live", mic: "ready" });
    const before = await more.boundingBox();
    await update(page, { ignored: true });
    expect(await more.getAttribute("aria-label")).toContain("Review what voice heard");
    expect(await more.boundingBox()).toEqual(before);
    await captureLayout(page, "voice-ignored-phone-bar.png");
    await more.tap();
    expect(await tray.getByText(notice).isVisible()).toBe(true);
    await captureLayout(page, "voice-ignored-phone-tray.png");
    await action(tray, "answer").tap();
    expect(await events(page)).toEqual(["answer"]);
    expect(await tray.getByText(notice).isVisible()).toBe(false);
    expect(await more.getAttribute("aria-label")).not.toContain("Review what voice heard");
  }, { width: 375, height: 812, hasTouch: true });
}, 40_000);

it("keeps Start, Mute and Stop in the phone bar and opens the same tray over the Inbox", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const phone = page.locator("#voice-mobile");
    const more = action(phone, "more");
    const tray = phone.getByRole("dialog", { name: "Voice controls" });
    expect(await page.locator("#toolbar .chat-head-device").textContent()).toBe("Fixture computer");
    expect(await page.locator("#voice-desktop").isVisible()).toBe(false);
    const start = action(phone, "start");
    await expectVoiceBubble(start, 18, 44, 44);
    await captureLayout(page, "voice-phone-workspace-stopped.png");
    await start.tap();
    expect(await more.getAttribute("data-status")).toBe("listening");
    await captureLayout(page, "voice-phone-workspace-listening.png");
    await update(page, { playback: "playing", outputLevel: 0.75, inputLevel: 0.5 });
    expect(await more.getAttribute("data-status")).toBe("speaking");
    await captureLayout(page, "voice-phone-workspace-speaking.png");
    await update(page, { playback: "idle" });
    await action(phone, "mute").tap();
    expect(await more.getAttribute("data-status")).toBe("muted");
    await captureLayout(page, "voice-phone-workspace-muted.png");
    await more.tap();
    await action(tray, "hold").tap();
    expect(await more.getAttribute("data-status")).toBe("held");
    await more.tap();
    await page.evaluate(() => window.__layoutModules.layout.setPanelOpen(true));
    await page.locator("body[data-panel-fills]").waitFor({ state: "attached" });
    await page.evaluate(sidePanelAtRest);
    expect(await page.locator("#view[inert]").count()).toBe(1);
    await more.tap();
    await action(tray, "hold").tap();
    await action(phone, "mute").tap();
    await tray.getByRole("button", { name: "Push to talk", exact: true }).tap();
    await captureLayout(page, "voice-phone-inbox-push-to-talk.png");
    const press = action(tray, "press-large");
    const box = await press.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const cue = tray.locator(".voice-talk-cue");
    expect(await cue.textContent()).toBe("");
    await update(page, { opening: true });
    await page.mouse.down();
    expect(await cue.textContent()).toBe("Wait…");
    expect(await press.getAttribute("data-pressed")).toBe("false");
    await update(page, { opening: false });
    expect(await cue.textContent()).toBe("Talk now");
    expect(await press.getAttribute("data-pressed")).toBe("true");
    await captureLayout(page, "voice-phone-inbox-push-to-talk-pressed.png");
    expect(await press.boundingBox()).toEqual(box);
    expect(await cue.evaluate((element) => element.closest("[aria-live], [role=status], [role=alert]"))).toBeNull();
    await press.dispatchEvent("lostpointercapture", { pointerId: 1, pointerType: "mouse" });
    expect(await events(page)).toEqual(["start", "press", "release"]);
    await page.mouse.up();
    await page.keyboard.press("Escape");
    expect(await tray.isVisible()).toBe(false);
    expect(await page.locator("body[data-panel-fills]").count()).toBe(1);
    await action(phone, "stop").tap();
    expect(await events(page)).toEqual(["start", "press", "release", "stop"]);
  }, { width: 375, height: 812, hasTouch: true });
}, 40_000);

it("shows no words about a press that ended as the window became a phone's", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    await action(page.locator("#voice-desktop"), "start").click();
    await update(page, { mode: "ptt", mic: "muted" });
    const press = action(page.locator("#voice-desktop"), "press");
    // Another paint soon follows, so this keeps every text that the phone's controls showed.
    await page.evaluate(() => {
      const phone = document.querySelector("#voice-mobile");
      window.__cues = [];
      new MutationObserver(() => {
        const cue = phone.querySelector(".voice-talk-cue");
        if (cue) window.__cues.push(cue.textContent);
      }).observe(phone, { childList: true, subtree: true });
    });
    for (const opening of [true, false]) {
      await update(page, { opening });
      await press.focus();
      await page.keyboard.down("Space");
      expect(await press.getAttribute("data-pressed")).toBe(String(!opening));
      await page.setViewportSize({ width: 390, height: 844 });
      await action(page.locator("#voice-mobile"), "more").waitFor();
      expect((await events(page)).at(-1)).toBe("release");
      expect(new Set(await page.evaluate(() => window.__cues))).toEqual(new Set([""]));
      expect(await action(page.locator("#voice-mobile"), "press-large").getAttribute("data-pressed")).toBe("false");
      await page.keyboard.up("Space");
      await page.setViewportSize({ width: 1280, height: 800 });
      await press.waitFor();
    }
  }, { width: 1280, height: 800 });
}, 40_000);

it("keeps notices clear of the phone voice controls", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    await update(page, { connection: "live", mic: "ready" });
    const more = action(page.locator("#voice-mobile"), "more");
    await more.waitFor();
    for (const kind of ["success", "error"]) {
      await page.evaluate((kind) => {
        window.__layoutModules.notify[kind === "error" ? "notifyError" : "notifySuccess"]("Task 7 was filed");
      }, kind);
      const notice = page.locator(`#notices .notice.${kind}`);
      await notice.waitFor();
      const box = await notice.boundingBox();
      expect(box.y + box.height, kind).toBeLessThan((await more.boundingBox()).y);
    }
    await captureLayout(page, "voice-phone-notices.png");
    await more.tap();
    expect(await page.getByRole("dialog", { name: "Voice controls" }).isVisible()).toBe(true);
  }, { width: 375, height: 812, hasTouch: true });
}, 40_000);

/** Redraw the toolbar, and prove it is new. */
const redrawToolbar = async (page) => {
  await page.evaluate(() => { document.querySelector("#toolbar .toolbar > *").dataset.drawnBefore = ""; });
  await page.evaluate(() => window.__layoutModules.toolbar.toolbarRouteChanged());
  expect(await page.locator("#toolbar [data-drawn-before]").count()).toBe(0);
};

const destination = { label: "Fixture computer", model: "Fixture voice", trust: "hosted", hostname: "voice.example.test" };

it.each([1280, 375])("shows safe recovery and confirms same-owner takeover at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const phone = width === 375;
    const prefix = phone ? "voice-phone" : "voice-desktop";
    const controls = controlsAt(page, width);
    await update(page, { destination });
    await action(controls, "start").click();
    const disclosure = page.getByRole("dialog", { name: "Start voice" });
    expect(await disclosure.textContent()).toContain("On hosted HTTPS, voice audio and text are encrypted in transit, but TLS terminates at Cloudflare's edge, not at your Build bridge.");
    expect(await events(page)).toEqual([]);
    await captureLayout(page, `${prefix}-disclosure.png`);
    await disclosure.getByRole("button", { name: "Cancel" }).click();
    await update(page, { connection: "opening", mic: "requesting" });
    await captureLayout(page, `${prefix}-starting.png`);
    await update(page, { connection: "failed", mic: "released", error: "busy" });
    await action(controls, "error").click();
    const recovery = page.getByRole("dialog", { name: "Voice session" });
    const takeover = recovery.getByRole("button", { name: "End the other session and start here" });
    expect(await recovery.textContent()).toContain("The voice model is already in use.");
    expect(await takeover.count()).toBe(0);
    await captureLayout(page, `${prefix}-busy.png`);
    await recovery.getByRole("button", { name: "Cancel" }).click();
    await update(page, { error: "takeover_available", canTakeOver: true });
    await action(controls, "error").click();
    await captureLayout(page, `${prefix}-takeover.png`);
    expect(await events(page)).toEqual([]);
    await takeover.click();
    const calls = await page.evaluate(() => window.__voiceFixture.events);
    expect(calls).toEqual([["start", { takeover: true, destination }]]);
  }, { width, height: 812, hasTouch: width === 375 });
}, 40_000);

const focused = (locator) => locator.evaluate(element => element === document.activeElement);

const controlsAt = (page, width) => page.locator(width === 375 ? "#voice-mobile" : "#voice-desktop");

it.each([1280, 375])("keeps an open voice dialog and its focus while the toolbar redraws at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const controls = controlsAt(page, width);
    await update(page, { destination });
    await action(controls, "start").click();
    const dialog = page.getByRole("dialog", { name: "Start voice" });
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    await cancel.focus();
    const opened = await dialog.elementHandle();
    await redrawToolbar(page);
    expect(await dialog.count()).toBe(1);
    expect(await dialog.evaluate((element, opened) => element === opened, opened)).toBe(true);
    expect(await focused(cancel)).toBe(true);
    await cancel.click();
    expect(await dialog.count()).toBe(0);
    expect(await focused(action(controls, "start"))).toBe(true);

    await action(controls, "start").click();
    await redrawToolbar(page);
    await dialog.getByRole("button", { name: "Start voice" }).click();
    expect(await page.evaluate(() => window.__voiceFixture.events)).toEqual([["start", { takeover: false, destination }]]);

    if (width === 375) {
      await action(controls, "more").tap();
      const details = controls.getByRole("dialog", { name: "Voice controls" });
      const ptt = details.getByRole("button", { name: "Push to talk", exact: true });
      await ptt.tap();
      await redrawToolbar(page);
      expect(await ptt.getAttribute("aria-pressed")).toBe("true");
      expect(await details.getByRole("button", { name: "Hold to talk" }).isVisible()).toBe(true);
      const openMic = details.getByRole("button", { name: "Open mic", exact: true });
      await openMic.tap();
      const confirm = details.getByRole("button", { name: "Switch to open mic" });
      await confirm.waitFor();
      expect(await page.getByRole("dialog").count()).toBe(1);
      await details.getByRole("button", { name: "Cancel" }).tap();
      expect(await ptt.getAttribute("aria-pressed")).toBe("true");
      await openMic.tap();
      await confirm.tap();
      expect(await openMic.getAttribute("aria-pressed")).toBe("true");
      expect(await details.getByRole("button", { name: "Hold to talk" }).count()).toBe(0);
      await update(page, { connection: "off", mic: "released" });
      expect(await details.isVisible()).toBe(false);
      expect(await focused(action(controls, "start"))).toBe(true);
      return;
    }
    const settings = page.getByRole("dialog", { name: "Voice input settings" });
    await action(controls, "settings").click();
    const shortcut = settings.getByRole("button", { name: "Set shortcut" });
    await shortcut.click();
    await redrawToolbar(page);
    expect(await action(controls, "settings").getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Alt+V");
    expect(await settings.getByRole("button", { name: "Alt+V" }).isVisible()).toBe(true);
    await update(page, { canStart: false, destination: null });
    expect(await settings.count()).toBe(1);
    await update(page, { canStart: true, destination });
    expect(await settings.count()).toBe(1);
    await update(page, { connection: "off", mic: "released" });
    expect(await settings.count()).toBe(0);
    expect(await focused(action(controls, "start"))).toBe(true);

    await update(page, { connection: "live", mic: "ready" });
    await action(controls, "settings").click();
    await update(page, { connection: "failed", mic: "released", error: "busy" });
    expect(await settings.count()).toBe(0);
    expect(await focused(action(controls, "error"))).toBe(true);
  }, { width, height: 812, hasTouch: width === 375 });
}, 40_000);

it.each([1280, 375])("closes Start and Retry when the machine's voice offer goes or changes at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const controls = controlsAt(page, width);
    const dialogs = {
      start: [page.getByRole("dialog", { name: "Start voice" }), { connection: "off", error: null }],
      error: [page.getByRole("dialog", { name: "Voice session" }), { connection: "failed", error: "busy" }],
    };
    for (const [name, [dialog, state]] of Object.entries(dialogs)) {
      for (const gone of [{ canStart: false, destination: null }, { destination: { ...destination, hostname: "moved.example.test" } }]) {
        await update(page, { ...state, canStart: true, destination });
        await action(controls, name).click();
        await update(page, { inputLevel: 0.1 });
        await update(page, { inputLevel: 0 });
        expect(await dialog.count()).toBe(1);
        await update(page, gone);
        expect(await dialog.count(), `${name} ${JSON.stringify(gone)}`).toBe(0);
      }
    }
    expect(await focused(action(controls, "error"))).toBe(true);

    // A failure stays readable on a machine that already had no voice to retry.
    await update(page, { canStart: false, destination: null, canTakeOver: true });
    await action(controls, "error").click();
    await redrawToolbar(page);
    await update(page, { inputLevel: 0.1 });
    expect(await dialogs.error[0].textContent()).toContain("The voice model is already in use.");
    expect(await dialogs.error[0].getByRole("button").allTextContents()).toEqual(["Cancel"]);
    expect(await events(page)).toEqual([]);
  }, { width, height: 812, hasTouch: width === 375 });
}, 40_000);

it("lifts the phone bar above an overlay keyboard and keeps Mute and Stop above a sheet", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const host = page.locator("#voice-mobile");
    const more = action(host, "more");
    const tray = host.getByRole("dialog", { name: "Voice controls" });
    await action(host, "start").tap();
    await more.tap();
    await tray.waitFor();
    await page.evaluate(() => {
      const viewport = window.visualViewport;
      Object.defineProperty(viewport, "height", { value: 572 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await expect.poll(() => more.evaluate(node => Math.round(node.getBoundingClientRect().bottom))).toBe(572);
    await captureLayout(page, "voice-phone-overlay-keyboard.png");
    await page.evaluate(() => document.querySelector("#scrim").classList.add("show"));
    await tray.waitFor({ state: "hidden" });
    expect(await more.isDisabled()).toBe(true);
    await action(host, "mute").tap();
    expect(await action(host, "mute").getAttribute("aria-pressed")).toBe("true");
    await page.evaluate(() => document.querySelector("#scrim").classList.remove("show"));
    await more.tap();
    expect(await tray.isVisible()).toBe(true);
  }, { width: 375, height: 812, hasTouch: true });
}, 40_000);

const ACCOUNT = "11111111-1111-4111-8111-111111111111";

async function mountRuntimeFixture({ kind = "http", hello, permissions, capabilities, greeting, replies = {}, registry = false, holdMic = false, desktopLegacy = false, shareAcrossDevices = false, cached = false, cachedRegistrationError = false, refusal } = {}) {
  const { app, cache, controller, contexts, events, http, preference, runtime, settingsAccount, toolbar, toolFrames, voice } = window.__layoutModules;
  const deviceId = "flow-device";
  const transport = kind === "http"
    ? { source: "hosted", origin: "https://voice.example.test", rtc_allowed: false, assignment_revision: 1 }
    : { source: "webrtc", rtc_allowed: true };
  const listing = app.App.devices.map((device) => device.id === deviceId ? { ...device, transport } : device);
  app.App.devices = listing;
  app.App.selectedDeviceId = "other-device";
  await cache.writeCached(cache.DEVICES_ADDRESS, listing);
  await http.restoreHttpConnections();
  const support = { adapter: "edgeinstant", model: "Fixture voice", controls: 2 };
  let offered = registry ? { ...support, services: true, ...(desktopLegacy && { boundSelection: false }) } : support;
  const list = Promise.withResolvers();
  const mic = Promise.withResolvers();
  await cache.writeCached({ deviceId, entityId: "", kind: "voice-provider" }, support);
  const stats = { grants: 0, openings: 0, closed: 0, pcm: 0, rejected: 0 };
  const inputGates = [];
  let syntheticAudio;
  let track;
  let gateOpen = false;
  let providerTools;
  let frames;
  const readers = new Map();
  const announced = [];
  const called = [];
  navigator.mediaDevices.getUserMedia = async () => {
    stats.grants++;
    if (holdMic) await mic.promise;
    syntheticAudio = new AudioContext();
    const tone = syntheticAudio.createOscillator();
    const destination = syntheticAudio.createMediaStreamDestination();
    tone.connect(destination);
    tone.start();
    [track] = destination.stream.getAudioTracks();
    return destination.stream;
  };
  const epoch = { bridge_epoch: greeting?.bridge_epoch ?? "voice-fixture-epoch" };
  const legacy = { id: "legacy", name: support.model, binding: "00000000-0000-4000-8000-000000002043",
    adapter: "edgeinstant", transport_kind: "socket", state: "unchecked" };
  const snapshot = (registrationError) => ({ ...epoch, revision: registrationError ? 2 : 1,
    registration_error: registrationError, services: registrationError ? [] : [legacy] });
  const reached = () => kind === "http"
    ? { transport: kind, transportSelectionKey: http.deviceTransportFor(deviceId).key, transportHostname: "voice.example.test" }
    : {};
  const makeSession = () => ({
    deviceId, ...reached(), close() {},
    async call(method, params) {
      called.push({ method, params });
      if (method === "voice.services.list") return list.promise;
      if (method === "tasks.file") return { receipt_incarnation: "voice-fixture-store", task: null };
      return replies[method] ?? {};
    },
    voiceSupport: () => offered, voiceOffered: () => offered, bridgeEpoch: { current: () => epoch },
    async openVoice(options) {
      providerTools = options;
      frames = toolFrames.createToolFrames({ ...options, live: () => true, send: (body) => readers.get(body.item?.call_id)?.(body) });
      stats.openings++;
      if (refusal) throw new Error(refusal);
      return {
        setInputGate(open) { inputGates.push(open); gateOpen = open; return true; },
        sendAudio(_pcm, current) {
          const taken = gateOpen && current();
          stats[taken ? "pcm" : "rejected"]++;
          return taken || null;
        },
        consumed: () => true, setHold() {}, interrupt() {}, setTalking() {},
        announce(text) { announced.push(text); return true; },
        close() { stats.closed++; void syntheticAudio.close(); },
      };
    },
  });
  const session = makeSession();
  const context = contexts.adoptDeviceSession(session);
  const authority = contexts.greetingInFlight(context);
  if (greeting) await context.writeOperations.bind({ session, greeting, active: () => true });
  contexts.adoptBridgeSelection(context, { version: "3.71.0" }, { capabilities: {
    writes: { epoch: true }, ...capabilities,
  } }, authority);
  toolbar.initToolbar();
  voice.mountVoiceControls(controller.voiceController);
  runtime.mountVoiceRuntime();
  const account = settingsAccount.captureSettingsAccount();
  const provider = { deviceId, model: support.model };
  if (cached) {
    await cache.writeCached({ deviceId, entityId: account.id, kind: "voice-services" },
      { ...snapshot(cachedRegistrationError), registry: true, selectable: true });
    await preference.saveVoiceSettings(account, { provider: { ...provider, serviceId: legacy.id, binding: legacy.binding } });
  }
  await preference.saveVoiceSettings(account, { enabled: true, shareAcrossDevices,
    ...(!cached && { provider }), permissions: { lookup: "always", message: "never", ...permissions },
  });
  window.__voiceRuntimeEvidence = {
    async reconnect({ voice: hasVoice }) {
      app.App.devices = listing.map((device) => ({ ...device, transport: { ...transport } }));
      await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
      offered = hasVoice ? { ...support } : undefined;
      const context = contexts.adoptDeviceSession(makeSession());
      const authority = contexts.greetingInFlight(context);
      const call = async (method, params) => method === "session.hello" ? hello : window.__flowCall(deviceId, method, params);
      await events.greetBridge(call, { deviceId, isCurrent: authority.current, install: (selection) => {
        const adapter = selection.create(call);
        contexts.adoptBridgeSelection(context, selection, adapter, authority);
        return adapter;
      } });
      return Boolean(contexts.captureDeviceGreeting(context));
    },
    stats, announced, called, inputGates,
    releaseMic: mic.resolve,
    async saveDuringStart(change, pending) {
      const transaction = IDBDatabase.prototype.transaction;
      if (pending) IDBDatabase.prototype.transaction = function (names, mode, ...args) {
        if (this.name !== "build-ui" || mode !== "readwrite") return transaction.call(this, names, mode, ...args);
        IDBDatabase.prototype.transaction = transaction;
        // Suspend this write before it reaches IndexedDB so reads still see the old policy.
        const held = { objectStore: () => ({ get: () => ({}) }) };
        window.__voiceRuntimeEvidence.finishSave = () => held.oncomplete();
        return held;
      };
      return preference.saveVoiceSettings(account, change);
    },
    select: () => providerTools?.selection,
    finishList({ registrationError = false, revision } = {}) {
      const result = snapshot(registrationError);
      list.resolve({ ...result, revision: revision ?? result.revision });
    },
    trackState: () => track?.readyState, state: controller.voiceController.state,
    disable: () => preference.saveVoiceSettings(account, { enabled: false }),
    forbidLookup: () => preference.saveVoiceSettings(account, { permissions: { lookup: "never" } }),
    offered: () => providerTools.tools.map(({ name }) => name),
    call: (id, name) => providerTools.onToolCall({ id, name, arguments: {}, remainingMs: 12000 }),
    receive(frame, readAnswer) {
      if (readAnswer) readers.set(frame.call_id, readAnswer);
      return frames.receive(frame, () => {});
    },
    hide() {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

const TURN_DISCLOSURE = "Voice audio and text are encrypted between this browser and that device.";

async function hit(page, target, touch = false) {
  const { x, y, width, height } = await target.boundingBox();
  await (touch ? page.touchscreen.tap(x + width / 2, y + height / 2) : page.mouse.click(x + width / 2, y + height / 2));
}

it.each([375, 1280])("honors a coordinate tap on Mute before voice is ready at %i px", async width => {
  const touch = width === 375;
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { holdMic: true });
    const controls = controlsAt(page, width);
    await action(controls, "start").click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.grants === 1);
    const mute = action(controls, "mute");
    await hit(page, mute, touch);
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.state())).toMatchObject({ connection: "opening", muted: true });
    await page.evaluate(() => window.__voiceRuntimeEvidence.releaseMic());
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.state().connection === "live");
    await page.waitForTimeout(350);
    const evidence = await page.evaluate(() => {
      const { state, inputGates, stats } = window.__voiceRuntimeEvidence;
      return { ...state(), inputGates, pcm: stats.pcm };
    });
    expect(evidence).toMatchObject({ mic: "muted", muted: true, pcm: 0 });
    expect(evidence.inputGates).not.toContain(true);
    await hit(page, mute, touch);
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.pcm > 0);
  }, { width, height: 800, hasTouch: touch });
}, 40_000);

it("keeps desktop Mute and Stop available over a confirmation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath, modules);
    const controls = page.locator("#voice-desktop");
    await action(controls, "start").click();
    await page.evaluate(() => { void window.__layoutModules.confirm.confirmAction({ title: "Confirm review" }); });
    const dialog = page.getByRole("dialog", { name: "Confirm review" });
    await dialog.waitFor();
    await hit(page, action(controls, "mute"));
    expect(await action(controls, "mute").getAttribute("aria-pressed")).toBe("true");
    await hit(page, action(controls, "stop"));
    expect(await events(page)).toEqual(["start", "stop"]);
    expect(await dialog.isVisible()).toBe(true);
  }, { width: 1280, height: 800 });
}, 40_000);

it.each([375, 1280])("uses a plain microphone while waiting to talk at %i px", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    const controls = controlsAt(page, width);
    await action(controls, "start").click();
    await update(page, { mode: "ptt", mic: "muted", muted: false });
    const mic = action(controls, width === 375 ? "mute" : "press");
    await expect.poll(() => mic.locator(".voice-mic-outline").isVisible()).toBe(true);
    expect(await mic.locator(".voice-mic-off").isVisible()).toBe(false);
    await captureLayout(page, `voice-ptt-waiting-${width}.png`);
    await update(page, { muted: true });
    await expect.poll(() => mic.locator(".voice-mic-off").isVisible()).toBe(true);
  }, { width, height: 800, hasTouch: width === 375 });
}, 40_000);

it.each([
  ["http", 1280, "TLS terminates at Cloudflare's edge"], ["http", 375, "TLS terminates at Cloudflare's edge"],
  ["webrtc", 1280, TURN_DISCLOSURE], ["webrtc", 375, TURN_DISCLOSURE],
])("runs the account voice runtime over %s with Chromium audio at %i px", async (kind, width, reader) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { kind });
    const phone = width === 375;
    const controls = controlsAt(page, width);
    await controls.getByRole("button", { name: "Start voice" }).click();
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.stats.grants)).toBe(0);
    const disclosure = page.getByRole("dialog", { name: "Start voice" });
    expect(await disclosure.textContent()).toContain(reader);
    if (kind === "webrtc") await captureLayout(page, `voice-${phone ? "phone" : "desktop"}-direct-disclosure.png`);
    await disclosure.getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.state().error || window.__voiceRuntimeEvidence.stats.pcm >= 2);
    const started = await page.evaluate(() => ({ state: window.__voiceRuntimeEvidence.state(), stats: window.__voiceRuntimeEvidence.stats }));
    expect(started, JSON.stringify(started)).toMatchObject({ state: { connection: "live", destination: { deviceId: "flow-device", model: "Fixture voice" } }, stats: { grants: 1, openings: 1 } });
    const offered = await page.evaluate(() => window.__voiceRuntimeEvidence.offered());
    expect(offered).toContain("list_devices");
    expect(offered).not.toContain("send_instruction");
    const listed = await page.evaluate(() => window.__voiceRuntimeEvidence.call("read-devices", "list_devices"));
    expect(listed).toMatchObject({ status: "looked_up", rows: [{ name: "Fixture computer" }] });
    await page.evaluate(() => window.__voiceRuntimeEvidence.forbidLookup());
    const forbidden = await page.evaluate(() => window.__voiceRuntimeEvidence.call("forged-read", "list_devices"));
    expect(forbidden).toEqual({ error: "denied" });
    await controls.getByRole("button", { name: "Mute microphone" }).click();
    const gated = await page.evaluate(() => window.__voiceRuntimeEvidence.stats.pcm);
    await page.waitForTimeout(140);
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.stats.pcm)).toBe(gated);
    await controls.getByRole("button", { name: "Unmute microphone" }).click();
    await page.waitForFunction((count) => window.__voiceRuntimeEvidence.stats.pcm > count, gated);
    await page.evaluate(async () => {
      await window.__flowNavigate({ name: "project", projectId: "p", deviceId: "other-device",
        tab: "changes", sourceId: "code" });
      window.__layoutModules.toolbar.toolbarRouteChanged();
    });
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.stats.openings)).toBe(1);
    const afterNavigation = await page.evaluate(() => window.__voiceRuntimeEvidence.state());
    expect(afterNavigation, JSON.stringify(afterNavigation)).toMatchObject({ connection: "live" });
    await page.evaluate(() => window.__voiceRuntimeEvidence.hide());
    if (!phone) {
      expect(await page.evaluate(() => window.__voiceRuntimeEvidence.state().connection)).toBe("live");
    }
    await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
    await controls.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.trackState())).toBe("ended");
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.stats)).toMatchObject({
      grants: 1, openings: 1, closed: 1, rejected: 0,
    });
  }, { width, height: 812, hasTouch: width === 375 });
}, 40_000);

it.each(["ready", "unreadable", "silent"])("waits for the first registry list before microphone access (%s)", async (outcome) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { registry: true });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.called.some(({ method }) => method === "voice.services.list"));
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.stats)).toMatchObject({ grants: 0, openings: 0 });
    if (outcome !== "silent") await page.evaluate((registrationError) =>
      window.__voiceRuntimeEvidence.finishList({ registrationError }), outcome === "unreadable");
    await page.waitForFunction(() => {
      const { connection, error } = window.__voiceRuntimeEvidence.state();
      return connection === "live" || error;
    });
    const answer = await page.evaluate(() => ({
      ...window.__voiceRuntimeEvidence.state(), stats: window.__voiceRuntimeEvidence.stats, selection: window.__voiceRuntimeEvidence.select(),
    }));
    if (outcome === "ready") {
      expect(answer).toMatchObject({ connection: "live", stats: { grants: 1, openings: 1 }, selection: { serviceId: "legacy" } });
    } else {
      expect(answer).toMatchObject({ error: outcome === "silent" ? "voice_unanswered" : "voice_settings_unreadable",
        stats: { grants: 0, openings: 0 } });
    }
  }, { width: 1280, height: 812 });
}, 30_000);

it.each([false, true])("rechecks unreadable voice settings before Start (still unreadable: %s)", async (registrationError) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { registry: true, cached: true, cachedRegistrationError: true });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    const evidence = () => page.evaluate(() => {
      const { state, stats, called, select } = window.__voiceRuntimeEvidence;
      return { state: state(), stats, listRequests: called.filter(({ method }) => method === "voice.services.list"), selection: select() };
    });
    await page.waitForFunction(() => {
      const { called, state } = window.__voiceRuntimeEvidence;
      return state().error || called.some(({ method }) => method === "voice.services.list");
    });
    expect(await evidence()).toMatchObject({ state: { error: null }, stats: { grants: 0, openings: 0 },
      listRequests: [{ method: "voice.services.list", params: { check: false } }] });
    await page.evaluate((registrationError) => window.__voiceRuntimeEvidence.finishList({ registrationError, revision: registrationError ? 2 : 3 }), registrationError);
    await page.waitForFunction(() => {
      const { connection, error } = window.__voiceRuntimeEvidence.state();
      return connection === "live" || error;
    });
    const result = await evidence();
    expect(result.listRequests).toHaveLength(1);
    if (registrationError) {
      expect(result).toMatchObject({ state: { error: "voice_settings_unreadable" }, stats: { grants: 0, openings: 0 } });
    } else {
      expect(result).toMatchObject({ state: { connection: "live" }, stats: { grants: 1, openings: 1 },
        selection: { serviceId: "legacy", binding: "00000000-0000-4000-8000-000000002043" } });
    }
  }, { width: 1280, height: 812 });
}, 30_000);

it.each(["service_gone", "destination_changed"])("explains newly unreadable registrations after %s", async (refusal) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { registry: true, cached: true, refusal });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => {
      const fixture = window.__voiceRuntimeEvidence;
      return fixture.state().error || fixture.called.some(({ method }) => method === "voice.services.list");
    });
    const waiting = await page.evaluate(() => ({ state: window.__voiceRuntimeEvidence.state(),
      track: window.__voiceRuntimeEvidence.trackState() }));
    expect(waiting).toMatchObject({ track: "ended", state: { error: null } });
    await page.evaluate(() => window.__voiceRuntimeEvidence.finishList({ registrationError: true }));
    await expect.poll(() => page.evaluate(() => window.__voiceRuntimeEvidence.state().error)).toBe("voice_settings_unreadable");
  }, { width: 1280, height: 812 });
}, 30_000);

it("starts the legacy service from an older desktop Opening without asking for a list", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { registry: true, desktopLegacy: true });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.state().connection === "live");
    const evidence = await page.evaluate(() => ({ ...window.__voiceRuntimeEvidence.stats,
      selection: window.__voiceRuntimeEvidence.select(), called: window.__voiceRuntimeEvidence.called }));
    expect(evidence).toMatchObject({ grants: 1, openings: 1, selection: null });
    expect(evidence.called).not.toContainEqual(expect.objectContaining({ method: "voice.services.list" }));
  }, { width: 1280, height: 812 });
}, 30_000);

it.each(["updates", "permissions", "sharing"])("checks permissions during Start without waiting on spoken updates (%s)", async (edit) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { holdMic: true, shareAcrossDevices: true });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.grants === 1);
    if (edit !== "updates") {
      const change = edit === "permissions" ? { permissions: { lookup: "never" } } : { shareAcrossDevices: false };
      await page.evaluate((change) => window.__voiceRuntimeEvidence.saveDuringStart(change), change);
    } else {
      await page.evaluate(() => { void window.__voiceRuntimeEvidence.saveDuringStart({ announcements: { review: "off" } }, true); });
      await page.waitForFunction(() => window.__voiceRuntimeEvidence.finishSave);
    }
    await page.evaluate(() => window.__voiceRuntimeEvidence.releaseMic());
    await page.waitForFunction(() => {
      const { connection, error } = window.__voiceRuntimeEvidence.state();
      return connection === "live" || error;
    });
    const answer = await page.evaluate(() => ({ ...window.__voiceRuntimeEvidence.state(), stats: window.__voiceRuntimeEvidence.stats }));
    if (edit !== "updates") expect(answer).toMatchObject({ error: "destination_changed", stats: { openings: 0 } });
    else {
      expect(answer).toMatchObject({ connection: "live", stats: { openings: 1 } });
      expect(await page.evaluate(() => window.__voiceRuntimeEvidence.offered())).toContain("list_devices");
      await page.evaluate(() => window.__voiceRuntimeEvidence.finishSave());
    }
  }, { width: 1280, height: 812 });
}, 30_000);

it("keeps the Start dialog through a reconnect that still offers voice, and closes it when none is offered", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { hello: epochGreeting.result });
    const controls = page.locator("#voice-desktop");
    await controls.getByRole("button", { name: "Start voice" }).click();
    const dialog = page.getByRole("dialog", { name: "Start voice" });
    await dialog.waitFor();
    const opened = await dialog.elementHandle();
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.reconnect({ voice: true }))).toBe(true);
    await redrawToolbar(page);
    await page.waitForTimeout(500);
    expect(await opened.evaluate(element => element.isConnected)).toBe(true);
    expect(await page.evaluate(() => window.__voiceRuntimeEvidence.reconnect({ voice: false }))).toBe(true);
    await page.waitForFunction(() => !window.__voiceRuntimeEvidence.state().canStart);
    expect(await dialog.count()).toBe(0);
  }, { width: 1280, height: 800 });
}, 40_000);

it("keeps a spoken update clear of the phone bar, push to talk, Hold and Stop", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath);
    await update(page, { connection: "live", mode: "ptt", mic: "muted" });
    await page.evaluate(() => {
      const titles = Array.from({ length: 12 }, (_, index) => `Task ${index + 1}: Tidy the settings page`);
      window.__layoutModules.notify.notifyUpdate("12 tasks are finished.", titles.join("\n"));
    });
    const notice = page.locator(".notice.update");
    const covered = (selectors) => page.evaluate((selectors) => selectors.filter((selector) => {
      const control = document.querySelector(selector);
      const { left, top, width, height } = control.getBoundingClientRect();
      const points = [[left + width / 2, top + height / 2], [left + 3, top + height / 2], [left + width - 3, top + height / 2],
        [left + width / 2, top + 3], [left + width / 2, top + height - 3]];
      return points.some(([x, y]) => !control.contains(document.elementFromPoint(x, y)));
    }), selectors);
    const detail = "#voice-mobile [data-voice-action=more]";
    const tray = ["press-large", "hold", "stop"].map((name) => `#voice-mobile [data-voice-action="${name}"]`);

    // Touching the notice closes the tray, so open it afresh for each size of notice.
    for (const picture of ["voice-phone-update", "voice-phone-update-details"]) {
      expect(await covered([detail])).toEqual([]);
      await captureLayout(page, `${picture}-tray-closed.png`);
      await page.locator(detail).tap();
      await page.locator("#voice-tray").waitFor();
      expect(await covered(tray)).toEqual([]);
      await captureLayout(page, `${picture}-tray-open.png`);
      await notice.getByRole("button", { name: /details$/ }).tap();
    }
  }, { width: 375, height: 812, hasTouch: true });
}, 40_000);

const writeProjectTasks = (page, rows) => page.evaluate((tasks) => {
  const { cache, tasks: tracker } = window.__layoutModules;
  return cache.writeCached(tracker.tasksAddress("flow-device", "p"), tracker.tasksRecord(tasks, []));
}, rows.map(([number, title, fields]) => ({ id: `update-${number}`, number, title, status: "in_progress", state: "open",
  watched: true, unread_count: 1, ...fields })));

it.each([1280, 375])("speaks one summary after Hold and once the user stops talking at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    await writeProjectTasks(page, [[41, "Older work", { status: "done", state: "closed", done_at: "2026-01-01" }]]);
    await page.evaluate(mountRuntimeFixture);
    const phone = width === 375;
    const controls = controlsAt(page, width);
    await controls.getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.pcm >= 2);
    const announced = () => page.evaluate(() => window.__voiceRuntimeEvidence.announced);
    await page.waitForTimeout(500);

    if (phone) await action(controls, "more").tap();
    await controls.getByRole("button", { name: "Hold voice" }).click();
    const older = [41, "Older work", { status: "done", state: "closed", done_at: "2026-01-01" }];
    const changedAt = new Date().toISOString();
    const finished = [42, "Pair a phone from settings", { status: "done", state: "closed", done_at: changedAt }];
    await writeProjectTasks(page, [older, finished]);
    await writeProjectTasks(page, [older, finished,
      [17, "Roll the bridge", { dependencies: { blocked: true }, updated_at: changedAt }],
      [51, "Review the relay", { status: "in_review", updated_at: changedAt }]]);
    await page.waitForTimeout(4000);
    expect(await announced()).toEqual([]);
    expect(await page.locator(".notice.update").count()).toBe(0);

    // The synthetic microphone plays a steady tone, so the user is talking.
    await controls.getByRole("button", { name: "Hold voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.state().inputLevel > 0.045);
    await page.waitForTimeout(3000);
    expect(await announced()).toEqual([]);
    await controls.getByRole("button", { name: "Mute microphone" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.announced.length);

    const text = "Task 17 is blocked. Task 51 is ready for review. Task 42 is finished.";
    expect(await announced()).toEqual([`Read this sentence aloud exactly as written: ${text}`]);
    const notice = page.locator(".notice.update");
    expect(await notice.locator(".notice-summary").textContent()).toBe(text);
    const cut = await notice.locator(".notice-summary").evaluate((summary) => summary.scrollWidth > summary.clientWidth);
    expect(cut).toBe(false);
    await notice.getByRole("button", { name: "Show details" }).click();
    expect(await notice.locator(".notice-detail").textContent())
      .toBe("Task 17: Roll the bridge\nTask 51: Review the relay\nTask 42: Pair a phone from settings");
    await captureLayout(page, `voice-spoken-update-${width}.png`);
    await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
  }, { width, height: 812, hasTouch: width === 375 });
}, 40_000);

const verdictTask = task({ project_id: "p", number: 57, title: "Review upload changes", status: "in_review" });
const verdictSnapshot = { id: "voice-revision", number: 2 };
const verdictScope = { deviceId: "flow-device", projectId: "p", taskId: verdictTask.id, snapshot: verdictSnapshot };
const verdictReview = { task_id: verdictTask.id, version: 1, mode: "pull_request", snapshots: [verdictSnapshot],
  pull_request: { status: "open", latest_published_snapshot_id: verdictSnapshot.id } };
const voiceSummary = "The upload changes look good.";
const pendingComment = "Please keep this note for my next pass.";

const verdictCases = [["always", "draft"], ["ask", "draft"], ["always", "queued submission"]];

it.each(verdictCases)("handles a spoken verdict with %s permission and a %s", async (permission, reviewState) => {
  await session.withPage(async ({ page, basePath }) => {
    const waiting = reviewState === "queued submission";
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT });
    await clearFlowPage(page);
    const capabilities = { reviews: { comments: true, get: true, pullRequests: true } };
    await page.evaluate(mountRuntimeFixture, { permissions: { verdict: permission }, capabilities, greeting: epochGreeting.result,
      replies: { "tasks.get": { task: verdictTask, timeline: [] }, "tasks.review.get": { review: verdictReview },
        "tasks.comment": { comment: { id: "posted-voice-comment" } } },
    });
    const draftBefore = await page.evaluate(async ({ task, scope, capabilities, pendingComment, waiting }) => {
      const { cache, tasks, reviewBatch, reviewSupport } = window.__layoutModules;
      await cache.writeCached(tasks.tasksAddress(scope.deviceId, scope.projectId), tasks.tasksRecord([task], []));
      await reviewSupport.rememberReviewSupport(scope.deviceId, capabilities);
      const writeOperations = waiting ? {
        enqueueBatch: async () => {}, readOperations: () => [], subscribe: () => () => {}, supports: () => true, canEnqueue: () => true,
      } : undefined;
      const batch = reviewBatch.createTaskReviewBatch({ ...scope, writeOperations });
      await batch.add({ body: pendingComment });
      if (waiting) await batch.submit("approve");
      batch.dispose();
      return reviewBatch.readTaskReviewDraft(scope);
    }, { task: verdictTask, scope: verdictScope, capabilities, pendingComment, waiting });

    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.pcm >= 2);
    await page.evaluate((args) => window.__voiceRuntimeEvidence.receive({
      kind: "response.function_call_arguments.done", response_id: "verdict-response", call_id: "verdict-call",
      name: "submit_verdict", arguments: args, remaining_ms: 12_000,
    }, ({ item }) => { window.__voiceVerdictResult = JSON.parse(item.output); }),
    { task: `#${verdictTask.number}`, revision: verdictSnapshot.number, verdict: waiting ? "reject" : "approve",
      summary: waiting ? "The upload changes break retries." : voiceSummary });

    await page.waitForFunction(() => window.__voiceVerdictResult || document.querySelector("#confirm-scrim"));
    const dialog = page.getByRole("dialog", { name: "Approve" });
    const writes = () => page.evaluate(() => window.__voiceRuntimeEvidence.called
      .filter(({ method }) => method === "tasks.comment").map(({ params }) => params));
    const readDraft = () => page.evaluate((scope) => window.__layoutModules.reviewBatch.readTaskReviewDraft(scope), verdictScope);
    if (waiting) {
      expect(draftBefore.submission).toMatchObject({ verdict: "approve" });
      expect(await page.locator("#confirm-scrim").count()).toBe(0);
      expect(await page.evaluate(() => window.__voiceVerdictResult)).toEqual({ error: "review_submission_pending",
        hint: expect.stringMatching(/earlier review submission.*no verdict was sent/u) });
      expect(await writes()).toEqual([]);
      expect(await readDraft()).toEqual(draftBefore);
      await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
      return;
    }
    if (permission === "ask") {
      expect(await dialog.isVisible()).toBe(true);
      expect(await dialog.textContent()).toContain(`Pending comment: ${pendingComment}`);
      await page.evaluate((args) => window.__voiceRuntimeEvidence.receive({
        kind: "response.function_call_arguments.done", response_id: "verdict-response", call_id: "forged-confirmation",
        name: "submit_verdict", arguments: { ...args, confirmed: true }, remaining_ms: 12_000,
      }, ({ item }) => { window.__forgedVerdictResult = JSON.parse(item.output); }),
      { task: `#${verdictTask.number}`, revision: verdictSnapshot.number, verdict: "approve", summary: voiceSummary });
      await page.waitForFunction(() => Boolean(window.__forgedVerdictResult));
      expect(await page.evaluate(() => window.__forgedVerdictResult)).toMatchObject({ error: "invalid_arguments" });
      expect(await dialog.isVisible()).toBe(true);
      expect(await writes()).toEqual([]);
      await dialog.getByRole("button", { name: "Approve" }).click();
      await page.waitForFunction(() => Boolean(window.__voiceVerdictResult));
    } else {
      expect(await dialog.count()).toBe(0);
    }
    expect(await page.evaluate(() => window.__voiceVerdictResult)).toEqual({ status: "verdict_sent", revision: 2 });
    const opinion = { task_id: verdictTask.id, body: voiceSummary, opinion: { snapshot_id: verdictSnapshot.id, verdict: "approve" } };
    expect(await writes()).toEqual(permission === "ask"
      ? [{ task_id: verdictTask.id, body: pendingComment }, opinion] : [opinion]);
    const draft = await readDraft();
    if (permission === "always") expect(draft).toEqual(draftBefore);
    else expect(draft.drafts).toEqual([]);
    await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
  }, { width: 1280, height: 812 });
}, 40_000);

const WRITES = ["tasks.file", "thread.post"];
/** What a bridge offers for these writes. Its two-step confirmation covers
 * creation only, never `thread.post` (`ACK_CONFIRM_METHODS` in the bridge). */
const writable = {
  capabilities: { tasks: { file: true }, threads: { postOperations: true } },
  greeting: { ...epochGreeting.result, ack_confirm_methods: ["environment.create", "environment.create_project", "workspace.create"],
    capabilities: [...epochGreeting.result.capabilities, "threads.postOperations"] },
};
const askedFor = {
  create_task: { title: "Water the plants" },
  send_instruction: { agent: "Build coordinator", text: "Tidy the guide" },
};
const cancellations = [
  ["create_task", "the user speaks", "Build heard you speak", "spoke", (page) => page.evaluate(() =>
    window.__voiceRuntimeEvidence.receive({ kind: "build.call_retired", call_id: "first", reason: "cancelled" }))],
  ["send_instruction", "another page opens", "the page changed", "moved", (page) => page.evaluate(async () => {
    await window.__flowNavigate({ name: "project", projectId: "p", deviceId: "other-device", tab: "changes", sourceId: "code" });
    window.__layoutModules.toolbar.toolbarRouteChanged();
  })],
];

it.each([1280, 375].flatMap((width) => cancellations.map((row) => [...row.slice(0, 2), width, ...row.slice(2)])))(
  "says a waiting %s was cancelled when %s at %i px", async (tool, _, width, why, picture, cancel) => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT,
        agentIdentities: { "project-pin": { thread_id: "thread-project-pin" } } });
      await clearFlowPage(page);
      await page.evaluate(mountRuntimeFixture, { permissions: { create: "ask", message: "ask" }, ...writable });
      const controls = controlsAt(page, width);
      await controls.getByRole("button", { name: "Start voice" }).click();
      await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
      await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.pcm >= 2);
      const ask = (id) => page.evaluate(([id, name, args]) => window.__voiceRuntimeEvidence.receive({
        kind: "response.function_call_arguments.done", response_id: "response", call_id: id, name, arguments: args, remaining_ms: 12_000,
      }), [id, tool, askedFor[tool]]);
      const dialog = page.locator("#voice-action-scrim");
      const written = () => page.evaluate((writes) =>
        window.__voiceRuntimeEvidence.called.filter(({ method }) => writes.includes(method)).length, WRITES);

      await ask("first");
      await dialog.waitFor();
      const name = tool === "create_task" ? "Create task" : "Send message";
      const late = await dialog.getByRole("button", { name }).elementHandle();
      await cancel(page);
      const notice = page.locator(".notice.update");
      await notice.waitFor();
      await dialog.waitFor({ state: "detached" });
      await late.evaluate((button) => button.click());
      await page.waitForTimeout(500);
      expect(await written()).toBe(0);
      const summary = notice.locator(".notice-summary");
      expect(await summary.allTextContents())
        .toEqual([`Cancelled because ${why}. Nothing was done, so ask again if you still want it.`]);
      expect(await summary.evaluate((text) => text.scrollWidth > text.clientWidth)).toBe(false);
      await captureLayout(page, `voice-confirmation-${picture}-${width}.png`);

      // Asking again works, which also proves this test would see a write.
      await ask("second");
      await dialog.getByRole("button", { name }).click();
      await expect.poll(written, { timeout: 7000 }).toBeGreaterThan(0);
      await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
    }, { width, height: 812, hasTouch: width === 375 });
  }, 40_000);

it("lets the keyboard scroll the whole text that voice asks about", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false, accountId: ACCOUNT,
      agentIdentities: { "project-pin": { thread_id: "thread-project-pin" } } });
    await clearFlowPage(page);
    await page.evaluate(mountRuntimeFixture, { permissions: { create: "ask" }, ...writable });
    await page.locator("#voice-desktop").getByRole("button", { name: "Start voice" }).click();
    await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
    await page.waitForFunction(() => window.__voiceRuntimeEvidence.stats.pcm >= 2);
    await page.evaluate((body) => window.__voiceRuntimeEvidence.receive({
      kind: "response.function_call_arguments.done", response_id: "response", call_id: "long", name: "create_task",
      arguments: { title: "Water the plants", body }, remaining_ms: 12_000,
    }), "Give every plant half a litre of water.\n".repeat(60));
    const text = page.locator("#voice-action-scrim .confirm-preview-body");
    await text.waitFor();
    await page.waitForSelector("[data-voice-cancel]:focus");
    await page.keyboard.press("Shift+Tab");
    expect(await text.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("End");
    await expect.poll(() => text.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.__voiceRuntimeEvidence.disable());
  }, { width: 1280, height: 812 });
}, 40_000);
