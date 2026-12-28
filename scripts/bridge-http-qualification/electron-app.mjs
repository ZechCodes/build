// The shipped desktop app for an Electron qualification entry, signed in to the
// local issuer. It runs the real main, policies, preload and SPA. The voice and
// renewal entries also drive them from here with real input events.
import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { app, BrowserWindow, session } from "electron";
import { fixtureSource } from "../../desktop/test/helpers/electron-sources.mjs";

export const fixture = JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
export const { hostedOrigin, bridgeOrigin, deviceId, runDir } = fixture;
export const appUrl = hostedOrigin + "/app/desktop";
const main = new URL("../../desktop/src/main.mjs", import.meta.url).href;
export const pageRequests = [];
export const bridgeRequests = [];
export const hostedRequests = [];

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const original = Buffer.from(loaded.source || "").toString();
    const source = fixtureSource(original, { url, main, hostedOrigin });
    return source === original ? loaded : { ...loaded, source };
  },
});
globalThis.qualificationTokens = fixture.tokens;
const { fetch } = globalThis;
globalThis.fetch = async (input, options = {}) => {
  const { origin, pathname } = new URL(input);
  const requests = { [hostedOrigin]: hostedRequests, [bridgeOrigin]: bridgeRequests }[origin];
  assert.ok(requests, "qualification main requires a loopback fixture URL");
  const response = await fetch(input, { ...options, redirect: "error" });
  // Never print the options: they hold the fixture's credentials.
  requests.push({ method: options.method ?? "GET", pathname, status: response.status, options });
  return response;
};
app.setPath("userData", runDir + "/electron-profile");
app.on("web-contents-created", (_event, contents) => contents.setAudioMuted(true));

export const startApp = () => import(main);

/** Reports what `qualify` found to the process that started Electron. */
export function run(qualify) {
  app.whenReady().then(qualify).then(() => report(true), async (error) => {
    console.error(error);
    console.error("Page: " + await pageState().catch(() => "unavailable"));
    for (const [name, requests] of Object.entries({ Bridge: bridgeRequests, Hosted: hostedRequests }))
      console.error(`${name} requests: ` + JSON.stringify(requests.slice(-12), ["method", "pathname", "status"]));
    await report(false);
  });
}

/** Signs in, connects the device over HTTPS and turns voice on. */
export async function openApp() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, ({ url }, callback) => {
    const { origin } = new URL(url);
    pageRequests.push(origin);
    callback({ cancel: origin !== hostedOrigin && !/^(blob|data|devtools|file):/u.test(url) });
  });
  await startApp();
  await wait(() => BrowserWindow.getAllWindows().length > 0, "the main window");
  await loaded();
  await connectDevice();
  await enableVoice();
}

async function connectDevice() {
  // The second document paints the device list that the first one cached.
  await wait(() => evaluate("Boolean(document.querySelector('#app, main'))"), "the app");
  await wait(() => bodyIncludes("REST qualification"), "the paired device");
  await openRoute(`#/device/${deviceId}/settings/connection`);
  await fill("#device-bridge-url", bridgeOrigin);
  await clickUntil("form[data-http-address] button[type=submit]", () => bodyIncludes("Connected to 1 device"),
    "the device to connect over HTTPS");
  console.log("PASS the device connects over HTTPS");
}

async function enableVoice() {
  await openRoute("#/account/settings/voice-agent");
  await wait(() => evaluate("document.querySelector('[data-browser-unsupported]')?.hidden === true"), "the voice settings");
  await wait(() => evaluate(`Boolean(document.querySelector("#voice-agent-device option[value='${deviceId}']"))`), "the voice device");
  await choose("#voice-agent-device", deviceId);
  let service;
  await wait(async () => {
    service = await evaluate("document.querySelector(`#voice-agent-model option:not([value='']):enabled`)?.value");
    return service;
  }, "an available voice service on the device");
  await choose("#voice-agent-model", service);
  await clickUntil("#voice-agent-enabled", () => evaluate("document.querySelector('#voice-agent-enabled').checked"),
    "voice to be turned on");
  await wait(() => evaluate("Boolean(document.querySelector('[data-voice-action=start]:not([disabled])'))"), "the Start voice button");
}

export async function startVoice() {
  await clickUntil("[data-voice-action=start]",
    () => evaluate("Boolean(document.querySelector('.voice-popup .btn.primary'))"), "the Start voice notice");
  await click(".voice-popup .btn.primary");
  await wait(() => evaluate("document.querySelector('.voice-active')?.dataset.connection === 'live'"), "voice to go live");
}

export function window() {
  return BrowserWindow.getAllWindows()[0];
}

export async function loaded() {
  const contents = window().webContents;
  await wait(() => contents.getURL().startsWith(appUrl) && !contents.isLoadingMainFrame(), "the page to load");
}

async function openRoute(hash) {
  await evaluate(`location.hash = ${JSON.stringify(hash)}; void 0`);
  window().webContents.reload();
  await sleep(100);
  await loaded();
}

export function evaluate(code) {
  return window().webContents.executeJavaScript(code);
}

const bodyIncludes = (text) => evaluate(`document.body.textContent.includes(${JSON.stringify(text)})`);
const pageState = () => evaluate(`JSON.stringify({ url: location.href, sheet: document.querySelector("#sheet")?.innerText,
  enabled: document.querySelector("#voice-agent-enabled")?.checked,
  voice: document.querySelector("#voice-desktop")?.outerHTML.replace(/<svg.*?<\\/svg>/gsu, ""),
  text: document.body.innerText.slice(0, 1500) })`);

export async function click(selector) {
  let point;
  await wait(async () => {
    point = await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element || element.matches(":disabled") || !element.checkVisibility()) return null;
      element.scrollIntoView({ block: "center" });
      const { x, y, width, height } = element.getBoundingClientRect();
      const at = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
      const top = document.elementFromPoint(at.x, at.y);
      return element.contains(top) || top?.contains(element) ? at : null;
    })()`);
    return point;
  }, "a clickable " + selector, 20_000);
  const { webContents } = window();
  for (const type of ["mouseDown", "mouseUp"]) webContents.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
}

// Chromium drops input sent before a reloaded page has painted.
async function clickUntil(selector, done, description) {
  await click(selector);
  await wait(done, description, 5000).catch(async () => {
    await click(selector);
    await wait(done, description);
  });
}

// A page that is still settling can repaint the field, so type until it stays.
async function fill(selector, text) {
  await wait(async () => {
    await click(selector);
    await evaluate(`document.querySelector(${JSON.stringify(selector)})?.select()`);
    await window().webContents.insertText(text);
    await sleep(200);
    return evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`);
  }, "text in " + selector);
}

function choose(selector, value) {
  return evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)});
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}

export async function provider(index) {
  try {
    return JSON.parse(await readFile(runDir + "/voice-provider.json", "utf8"))[index];
  } catch (error) {
    // The other process may be part way through rewriting the file.
    if (error instanceof SyntaxError) {
      await sleep(5);
      return provider(index);
    }
    if (error.code !== "ENOENT") throw error;
    return { heardBlocks: 0, playedMs: [] };
  }
}

export async function wait(check, description, limit = 15_000) {
  const end = Date.now() + limit;
  while (!await check()) {
    if (Date.now() >= end) assert.fail("Timed out waiting for " + description);
    await sleep(50);
  }
}

async function report(ok) {
  const path = runDir + "/electron-result.json";
  await writeFile(path + ".tmp", JSON.stringify({ ok }), { mode: 0o600 });
  await rename(path + ".tmp", path);
}
