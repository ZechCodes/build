// Where the desktop voice controls stand (#674): in the bottom bar, just left of
// the connection indicator, with the console's own controls keeping clear of them.
import { expect, it } from "vitest";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { sidePanelAtRest } from "./hostedChatShell.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { flowTerminalShim } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { action, coveredControls, update, voiceFixture, voiceModules } from "./voiceControlsFixture.mjs";

const modules = { ...voiceModules, ring: "src/connectionStatus.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim], chatOverviewModuleGroups(modules).map(Object.values));

const LIVE = { connection: "live", mic: "ready" };
const LONG = "A terminal with quite a long name for the work it is doing";
const at = (width, height = 800) => ({ width, height });

async function onBar(viewport, check, { tabs = [], panel } = {}) {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath, modules);
    await page.evaluate(() => window.__layoutModules.ring.mountConnectionStatus());
    await showTerminals(page, tabs);
    if (panel !== undefined) await setPanel(page, panel);
    await check(page);
  }, viewport);
}

async function showTerminals(page, names) {
  await page.evaluate(async (names) => {
    const { cache } = window.__layoutModules;
    const { sources } = window.__flowDevices["flow-device"].record;
    const source = sources.find(({ id }) => id === "code");
    const tabs = names.map((name, index) => ({ term_id: `term-${index}`, name }));
    window.__flowDevices["flow-device"].terminals.set("code", tabs);
    const entityId = window.__layoutModules.directory.directoryCacheId({ project_id: "p", source_id: source.id, source_path: source.path });
    await cache.writeCached({ deviceId: "flow-device", entityId, kind: "terminals" }, { tabs });
  }, names);
  await expect.poll(() => page.locator(".console-tab").count()).toBe(names.length);
}

async function setPanel(page, open) {
  await page.evaluate((open) => {
    const { layout } = window.__layoutModules;
    layout.setLayoutPreference(open ? "one" : "workspace");
    layout.setPanelOpen(open);
  }, open);
  await page.evaluate(sidePanelAtRest);
}

async function setConsole(page, size) {
  const shown = () => page.locator("#console-region").getAttribute("data-size");
  if (size !== "collapsed" && await shown() === "collapsed") await page.locator("#console-toggle").click();
  if (size === "full") await page.locator(".console-grow").click();
  await expect.poll(shown).toBe(size);
  await page.evaluate(() => Promise.all(document.querySelector("#console-region").getAnimations().map((moving) => moving.finished.catch(() => {}))));
}

/** The bar's parts left to right, and what of it can't be pressed. */
const bar = (page) => page.evaluate(() => {
  const box = (selector) => {
    const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect();
    return { left, right, top, bottom };
  };
  const pressable = (control) => {
    const { left, top, width, height } = control.getBoundingClientRect();
    return width > 0 && control.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  };
  const shown = (selector) => [...document.querySelectorAll(selector)].filter((control) => control.checkVisibility());
  const tab = document.querySelector(".console-tab:last-of-type [data-close]");
  tab?.scrollIntoView({ block: "nearest", inline: "center" });
  const covered = shown("#console-toggle, .console-new, .console-controls :is(button, select), #voice-desktop button, .connection-status")
    .concat(tab ?? []).filter((control) => !pressable(control)).map((control) => control.title || control.ariaLabel || control.className);
  const voice = box("#voice-desktop");
  const status = box("#connection-status");
  const head = box(".console-head");
  const controls = shown(".console-controls > *").map((part) => part.getBoundingClientRect().right);
  return { covered, gap: status.left - voice.right, inBar: voice.top >= head.top && voice.bottom <= head.bottom,
    clear: Math.max(box(".console-tabs").right, ...controls) <= voice.left,
    pageFits: document.documentElement.scrollWidth <= innerWidth };
});

const IN_PLACE = { covered: [], gap: 4, inBar: true, clear: true, pageFits: true };

const many = [LONG, ...Array.from({ length: 14 }, (_, index) => `shell ${index + 1}`)];
const PLACES = [[521], [760], [901, true], [901, false], [1280, true], [1280, false], [1440, true], [1440, false]];

it.each(PLACES)("stands left of the connection indicator in every console size at %i px (panel open: %s)", async (width, panel) => {
  await onBar(at(width), async (page) => {
    for (const size of ["collapsed", "half", "full"]) {
      await setConsole(page, size);
      for (const [name, state] of Object.entries({
        stopped: { connection: "off", ignored: false }, live: { ...LIVE, mode: "open" }, asking: { ...LIVE, ignored: true },
        ptt: { ...LIVE, ignored: false, mode: "ptt" }, failed: { connection: "failed", error: "busy" },
      })) {
        await update(page, { error: null, mode: "open", ...state });
        expect.soft(await bar(page), `${size} ${name}`).toEqual(IN_PLACE);
      }
    }
  }, { tabs: many, panel });
}, 60_000);

it.each([[[]], [[LONG]]])("keeps New terminal and Close clear of voice with tabs %j", async (tabs) => {
  await onBar(at(521), async (page) => {
    await update(page, { ...LIVE, ignored: true });
    expect(await bar(page)).toEqual(IN_PLACE);
    await captureLayout(page, `voice-bar-tabs-${tabs.length}-521.png`);
    await page.getByRole("button", { name: "New terminal", exact: true }).click({ trial: true });
  }, { tabs });
}, 40_000);

it("keeps Stop where it is and its words whole while it asks", async () => {
  await onBar(at(1280), async (page) => {
    for (const width of [1280, 901, 521]) {
      await page.setViewportSize(at(width));
      await update(page, { ...LIVE, ignored: false });
      const stop = await action(page.locator("#voice-desktop"), "stop").boundingBox();
      await update(page, { ignored: true });
      expect(await action(page.locator("#voice-desktop"), "stop").boundingBox(), `${width}px`).toEqual(stop);
      const cut = await page.locator("#voice-desktop .voice-ignored-text").evaluate((text) => text.scrollWidth - text.clientWidth);
      expect(cut, `${width}px`).toBeLessThanOrEqual(0);
      await captureLayout(page, `voice-bar-asking-${width}.png`);
    }
  }, { tabs: many });
}, 40_000);

it("takes no room while voice is off, and as little as it needs while stopped", async () => {
  await onBar(at(1280), async (page) => {
    const room = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".console-head")).paddingRight));
    const stopped = await room();
    await update(page, LIVE);
    expect(await room()).toBeGreaterThan(stopped);
    await update(page, { enabled: false });
    expect(await page.locator("#voice-desktop").isVisible()).toBe(false);
    expect(await room()).toBe(54);
    expect(await page.locator("#status-tools").evaluate((tools) => tools.getBoundingClientRect().width)).toBe(30);
    expect(stopped).toBeLessThanOrEqual(54 + 40);
    await captureLayout(page, "voice-bar-off.png");
  });
}, 40_000);

const headerBoxes = (page) => page.evaluate(() => [...document.querySelectorAll("#view-head, #view-head *")].map((part) => {
  const { x, y, width, height } = part.getBoundingClientRect();
  return [part.tagName, x, y, width, height];
}));

it.each([521, 760, 901, 1280, 1440])("leaves the page header as it is without voice at %i px", (width) => onBar(at(width), async (page) => {
  await update(page, { enabled: false });
  await page.locator("#voice-desktop").waitFor({ state: "hidden" });
  const without = await headerBoxes(page);
  expect(without.length).toBeGreaterThan(10);
  for (const state of [{ enabled: true }, LIVE]) {
    await update(page, state);
    await action(page.locator("#voice-desktop"), state === LIVE ? "stop" : "start").waitFor();
    expect(await headerBoxes(page)).toEqual(without);
  }
}));

it.each(["collapsed", "half", "full"])("opens its menus inside the window from a %s console, upwards wherever there is room", async (size) => {
  await onBar(at(1280), async (page) => {
    await setConsole(page, size);
    await update(page, LIVE);
    const settings = action(page.locator("#voice-desktop"), "settings");
    await settings.click();
    const menu = await page.getByRole("dialog", { name: "Voice input settings" }).boundingBox();
    const button = await settings.boundingBox();
    if (size === "full") expect(menu.y).toBeGreaterThanOrEqual(button.y + button.height);
    else expect(menu.y + menu.height).toBeLessThanOrEqual(button.y);
    expect(menu.y).toBeGreaterThanOrEqual(0);
    expect(menu.y + menu.height).toBeLessThanOrEqual(800);
    await captureLayout(page, `voice-bar-menu-${size}.png`);
  });
}, 40_000);

it("is reached by Tab after the console and before the connection indicator, whose menu still opens", async () => {
  await onBar(at(1280), async (page) => {
    await update(page, LIVE);
    await page.locator(".console-source").focus();
    const walked = [];
    for (let step = 0; step < 5; step += 1) {
      await page.keyboard.press("Tab");
      walked.push(await page.evaluate(() => document.activeElement.dataset.voiceAction || document.activeElement.className.split(" ")[0]));
    }
    expect(walked).toEqual(["mute", "settings", "hold", "stop", "connection-status"]);
    expect(await page.locator("#voice-desktop").getByRole("group", { name: "Voice agent" }).count()).toBe(1);
    await page.keyboard.press("Enter");
    await page.locator(".connection-menu").waitFor();
    const menu = await page.locator(".connection-menu").boundingBox();
    expect(menu.y + menu.height).toBeLessThanOrEqual((await page.locator("#voice-desktop").boundingBox()).y + 4);
  });
}, 40_000);

it.each([521, 1280])("keeps notices off voice's controls at %i px", async (width) => {
  await onBar(at(width), async (page) => {
    await update(page, LIVE);
    await page.evaluate(() => window.__layoutModules.notify.notifyUpdate("12 tasks are finished.", "Task 1\nTask 2"));
    await page.locator(".notice.update").waitFor();
    for (const size of ["collapsed", "half", "full"]) {
      await setConsole(page, size);
      expect(await page.locator("#status-tools").evaluate(coveredControls,
        ["mute", "settings", "hold", "stop"].map((name) => `[data-voice-action="${name}"]`)), size).toEqual([]);
    }
  });
}, 40_000);
