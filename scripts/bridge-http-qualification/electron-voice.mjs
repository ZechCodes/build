// Electron entry for the voice qualification. It runs the shipped main,
// policies, preload and SPA, and drives them with real input events.
import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { app, BrowserWindow, session } from "electron";
import { fixtureSource } from "../../desktop/test/helpers/electron-sources.mjs";

const fixture = JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
const { hostedOrigin, bridgeOrigin, deviceId, runDir } = fixture;
const appUrl = hostedOrigin + "/app/desktop";
const main = new URL("../../desktop/src/main.mjs", import.meta.url).href;
const pageRequests = [];
const bridgeRequests = [];

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const original = Buffer.from(loaded.source || "").toString();
    const source = fixtureSource(original, { url, main, hostedOrigin });
    return source === original ? loaded : { ...loaded, source };
  },
});
globalThis.qualificationAccessToken = fixture.accessToken;
const { fetch } = globalThis;
globalThis.fetch = async (input, options) => {
  const { origin, pathname } = new URL(input);
  assert.ok([hostedOrigin, bridgeOrigin].includes(origin), "qualification main requires a loopback fixture URL");
  const response = await fetch(input, { ...options, redirect: "error" });
  if (origin === bridgeOrigin) bridgeRequests.push({ method: options?.method ?? "GET", pathname, status: response.status });
  return response;
};
app.setPath("userData", runDir + "/electron-profile");

app.whenReady().then(qualify).then(() => report(true), async (error) => {
  console.error(error);
  console.error("Page: " + await pageState().catch(() => "unavailable"));
  console.error("Bridge requests: " + JSON.stringify(bridgeRequests.slice(-12)));
  await report(false);
});

async function qualify() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, ({ url }, callback) => {
    const { origin } = new URL(url);
    pageRequests.push(origin);
    callback({ cancel: origin !== hostedOrigin && !/^(blob|data|devtools|file):/u.test(url) });
  });
  await import(main);
  await wait(() => BrowserWindow.getAllWindows().length > 0, "the main window");
  const contents = window().webContents;
  contents.setAudioMuted(true);
  await loaded();
  await connectDevice();
  await enableVoice();

  await startVoice();
  await wait(async () => (await provider(0))?.heardBlocks > 20, "synthetic speech at the provider");
  console.log("PASS the provider heard the page's microphone through the main process");
  await wait(async () => (await provider(0)).playedMs.some((played) => played > 0), "the page to play the reply");
  console.log("PASS the page played the provider's reply and reported how much it played");
  await assertSubframeRefused();
  await assertLeaseRenewalKeepsAudio();
  await assertUpdateIsSpoken();
  await stopVoice();

  await startVoice();
  await wait(async () => (await provider(1))?.heardBlocks > 5, "speech on a second voice session");
  await killRenderer();
  await wait(async () => (await provider(1)).open === false, "voice to end with its page");
  console.log("PASS killing the page ended voice");
  await window().loadURL(appUrl);
  await loaded();
  await wait(() => evaluate("Boolean(document.querySelector('[data-voice-action=start]:not([hidden]):not([disabled])'))"),
    "voice to be offered again");
  console.log("PASS the reloaded page reached the same bridge and offered voice again");
  assert.equal(pageRequests.includes(bridgeOrigin), false);
  assert.equal(pageRequests.includes(bridgeOrigin.replace("https:", "wss:")), false);
  console.log("PASS the page itself never contacted the bridge");
  console.log("Voice qualification passed on Electron " + process.versions.electron);
}

async function connectDevice() {
  // The second document paints the device list that the first one cached.
  await wait(() => evaluate("Boolean(document.querySelector('#app, main'))"), "the app");
  await wait(() => bodyIncludes("REST qualification"), "the paired device");
  await openRoute(`#/device/${deviceId}/settings/connection`);
  await fill("#device-bridge-url", bridgeOrigin);
  await click("form[data-http-address] button[type=submit]");
  await wait(() => bodyIncludes("Connected to 1 device"), "the device to connect over HTTPS");
  console.log("PASS the device connects over HTTPS");
}

async function enableVoice() {
  await openRoute("#/account/settings/voice-agent");
  await wait(() => evaluate("document.querySelector('[data-browser-unsupported]')?.hidden === true"), "the voice settings");
  await click("#voice-agent-enabled");
  await wait(() => evaluate("document.querySelector('#voice-agent-enabled').checked"), "voice to be turned on");
  await wait(() => evaluate(`Boolean(document.querySelector("#voice-agent-device option[value='${deviceId}']"))`), "the voice device");
  await choose("#voice-agent-device", deviceId);
  await wait(() => evaluate("Boolean(document.querySelector('#voice-agent-model').value)"), "the voice model");
  await wait(() => evaluate("Boolean(document.querySelector('[data-voice-action=start]:not([disabled])'))"), "the Start voice button");
}

async function startVoice() {
  await click("[data-voice-action=start]");
  await click(".voice-popup .btn.primary");
  await wait(() => evaluate("document.querySelector('.voice-active')?.dataset.connection === 'live'"), "voice to go live");
}

async function stopVoice() {
  const sessions = () => bridgeRequests.filter(({ method, pathname }) => method === "POST" && pathname === "/v1/sessions").length;
  const before = sessions();
  await click("[data-voice-action=stop]");
  await wait(async () => (await provider(0)).open === false, "Stop to end voice");
  await sleep(1000);
  assert.equal(sessions(), before, "the device connection must survive Stop");
  console.log("PASS Stop ended voice and left the device connection alone");
}

async function assertSubframeRefused() {
  const outcome = await evaluate(`new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.allow = "microphone";
    frame.srcdoc = "<p>Qualification subframe</p>";
    frame.onload = async () => {
      const child = frame.contentWindow;
      const mic = await child.navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "granted", (error) => error.name);
      resolve({ mic, bridge: typeof child.buildBridgeHttp });
      frame.remove();
    };
    document.body.append(frame);
  })`);
  assert.deepEqual(outcome, { mic: "NotAllowedError", bridge: "undefined" });
  console.log("PASS a subframe gets neither the microphone nor the voice connection");
}

async function assertLeaseRenewalKeepsAudio() {
  const renewals = () => bridgeRequests.filter(({ method, pathname, status }) =>
    method === "PATCH" && pathname.startsWith("/v1/sessions/") && status === 200).length;
  const before = renewals();
  await wait(() => renewals() > before, "a session renewal", 45_000);
  const { heardBlocks } = await provider(0);
  await wait(async () => (await provider(0)).heardBlocks > heardBlocks + 40, "speech after the renewal");
  assert.equal((await provider(0)).open, true);
  console.log("PASS audio kept flowing on one connection through a session renewal");
}

// Muting leaves a quiet moment, which the looping speech never does. The words
// come from here because the fixture has no agent whose work could prompt them.
async function assertUpdateIsSpoken() {
  const update = "Synthetic task 7 is finished.";
  await click("[data-voice-action=mute]");
  await sleep(500);
  await wait(async () => (await provider(0)).replying === false, "the reply to end");
  const { playedMs } = await provider(0);
  assert.equal(await announce(update), true, "the page must offer to speak updates");
  await wait(async () => (await provider(0)).playedMs.length > playedMs.length, "the update to be spoken");
  await wait(async () => (await provider(0)).toolOutputs.length > 0, "an answer to the call after the update");
  const spoken = await provider(0);
  assert.deepEqual(spoken.updates, [update]);
  assert.ok(spoken.playedMs.at(-1) > 0, "the page must play the update");
  assert.deepEqual(spoken.toolOutputs.map((output) => JSON.parse(output)), [{ error: "user_must_ask" }]);
  console.log("PASS the provider spoke an update, and the page refused the change it then tried to make");

  await click("[data-voice-action=mute]");
  await wait(async () => (await provider(0)).toolOutputs.length > 1, "an answer to a call after speech");
  assert.deepEqual(JSON.parse((await provider(0)).toolOutputs[1]), { error: "invalid_arguments" });
  console.log("PASS the page considered changes again once it heard speech");
}

// The app exports its one voice controller under a name the build picks.
function announce(text) {
  return evaluate(`(async () => {
    const chunk = performance.getEntriesByType("resource").find(({ name }) => /\\/assets\\/app-[^/]+\\.js$/u.test(name));
    const controller = Object.values(await import(chunk.name)).find((value) => typeof value?.canAnnounce === "function");
    return controller.announce(${JSON.stringify(text)});
  })()`);
}

async function killRenderer() {
  const { webContents } = window();
  const renderer = webContents.getOSProcessId();
  assert.ok(renderer > 0 && renderer !== process.pid);
  const gone = new Promise((resolve) => webContents.once("render-process-gone", resolve));
  // Kill only this fixture's renderer. SIGKILL leaves no core dump.
  process.kill(renderer, "SIGKILL");
  await gone;
}

function window() {
  return BrowserWindow.getAllWindows()[0];
}

async function loaded() {
  const contents = window().webContents;
  await wait(() => contents.getURL().startsWith(appUrl) && !contents.isLoadingMainFrame(), "the page to load");
}

async function openRoute(hash) {
  await evaluate(`location.hash = ${JSON.stringify(hash)}; void 0`);
  window().webContents.reload();
  await sleep(100);
  await loaded();
}

function evaluate(code) {
  return window().webContents.executeJavaScript(code);
}

const bodyIncludes = (text) => evaluate(`document.body.textContent.includes(${JSON.stringify(text)})`);
const pageState = () => evaluate(`JSON.stringify({ url: location.href, sheet: document.querySelector("#sheet")?.innerText,
  enabled: document.querySelector("#voice-agent-enabled")?.checked,
  voice: document.querySelector("[data-voice-toolbar]")?.outerHTML.replace(/<svg.*?<\\/svg>/gsu, ""),
  text: document.body.innerText.slice(0, 1500) })`);

async function click(selector) {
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

async function provider(index) {
  try {
    return JSON.parse(await readFile(runDir + "/voice-provider.json", "utf8"))[index];
  } catch (error) {
    // The other process may be part way through rewriting the file.
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return { heardBlocks: 0, playedMs: [] };
  }
}

async function wait(check, description, limit = 15_000) {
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
