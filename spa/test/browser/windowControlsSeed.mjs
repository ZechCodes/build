import { loadBrowserModules } from "./layoutHarness.mjs";
import { standHeaderChat } from "./agentHeaderSeed.mjs";
import { mountNavigationBreadcrumbs } from "./navigationBreadcrumbSeed.mjs";

export const windowControlsModules = { chrome: "src/core/windowControlsOverlay.js" };

// A standard WCO geometry signal, never an Electron preload or real account.
// Native traffic lights cannot be painted by headless Chromium: this optional
// review probe shows an illustrative footprint over the production shell.
// The 84px reservation and 12px circles are synthetic, not measured AppKit sizes.
// `layout` is the saved layout preference: One column docks the side panel from
// 901px up, Workspace floats it under the toolbar's opener at every width.
// `chat` stands the page's agent chat in the conversation pane, which turns a
// single panel to it. Sessions that ask for one load `agentHeaderModuleGroups`.
export async function mountWindowControls(page, basePath, { install = true, layout = "one", chat = false, lights = false, theme = "dark", visible = true } = {}) {
  await page.evaluate(() => { window.__stopWindowControls?.(); });
  await page.evaluate(({ visible }) => {
    const overlay = new EventTarget();
    overlay.visible = visible;
    overlay.getTitlebarAreaRect = () => new DOMRect(84, 0, innerWidth - 84, 44);
    Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay });
  }, { visible });
  await mountNavigationBreadcrumbs(page, basePath, { theme, kind: "project", inboxHeader: true, layout });
  if (chat) await standHeaderChat(page, basePath, "project");
  await installWindowControls(page, basePath, { active: install });
  if (lights) await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.id = "simulated-native-controls";
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "position:fixed;z-index:10000;left:12px;top:16px;display:flex;gap:8px;pointer-events:none";
    for (const color of ["#ff5f57", "#febc2e", "#28c840"]) {
      const light = document.createElement("i");
      light.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color};box-shadow:inset 0 0 0 1px #0002`;
      probe.append(light);
    }
    document.body.append(probe);
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

export async function installWindowControls(page, basePath, { active = true } = {}) {
  await page.evaluate(() => { window.__navigationModules = window.__layoutModules; });
  await loadBrowserModules(page, windowControlsModules, basePath);
  await page.evaluate((active) => {
    if (active) window.__stopWindowControls = window.__layoutModules.chrome.installWindowControlsOverlay();
    window.__layoutModules = window.__navigationModules;
  }, active);
}

// Choose a layout from the inbox head's own menu, as a reader does. The head
// is inside the floating panel, so a shut one is opened first.
export async function chooseLayout(page, label) {
  const shut = await page.evaluate(() => document.body.dataset.layout === "workspace" && !document.body.classList.contains("panel-open"));
  if (shut) await page.locator("#inbox-open").click();
  await page.locator("#inbox-rail .inbox-head:not([hidden]) [data-layout-menu]").click();
  await page.getByRole("menuitemradio").filter({ has: page.getByText(label, { exact: true }) }).click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

export async function changeWindowControls(page, { visible = true, x = 84, height = 44 } = {}) {
  await page.evaluate(({ visible, x, height }) => {
    const overlay = navigator.windowControlsOverlay;
    overlay.visible = visible;
    overlay.getTitlebarAreaRect = () => new DOMRect(x, 0, innerWidth - x, height);
    overlay.dispatchEvent(new Event("geometrychange"));
  }, { visible, x, height });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

export async function windowControlsGeometry(page) {
  return page.evaluate(() => {
    const box = (selector) => {
      const node = document.querySelector(selector);
      const { x, y, right, bottom, width, height } = node.getBoundingClientRect();
      return { x, y, right, bottom, width, height, drag: getComputedStyle(node).webkitAppRegion };
    };
    // The head the list pane is wearing, and the first thing in it.
    return { toolbar: box(".toolbar"), head: box("#inbox-rail .inbox-head:not([hidden])"), toggle: box("#inbox-open"),
      firstInbox: box("#inbox-rail .inbox-head:not([hidden]) > :first-child"), firstToolbar: box("[data-project-return]"),
      scrollWidth: document.documentElement.scrollWidth };
  });
}
