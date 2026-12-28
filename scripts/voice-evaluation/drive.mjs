// The browser half of the suite: the built app in Chromium, moved by commands.
//
// evaluate.py writes one JSON object per line, `{ do, ... }`, and reads one back,
// `{ ok }` or `{ error }`. Nothing here knows about cases, so what a person would
// do on the page is all there is to read.
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { turnOnVoice } from "../bridge-http-qualification/voice-service.mjs";

const { chromium } = createRequire(resolve(process.cwd(), "spa/package.json"))("playwright-core");
const { issuer, email, caFile, runDir, bridges, silence } = JSON.parse(process.env.VOICE_EVALUATION);
const appUrl = `${issuer}/app/`;
const LOADED = 15_000;
const PRESSED = 3_000;
/** Where a page as wide as this one has its voice controls. */
const VOICE = "#voice-desktop";
const START = `${VOICE} [data-voice-action="start"]`;
const FAILED = `${VOICE} [data-voice-action="error"]:visible`;
const CHAT = '[data-body^="chat:"][data-conversation]';

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true, env: await trustingEnvironment(),
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${silence}`,
    // Chromium looks for updates and the like by itself. Nothing may leave the machine.
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["microphone"], serviceWorkers: "block" });
const origins = [issuer, ...bridges.map(({ origin }) => origin)];
await context.route("**/*", (route) => origins.includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
await context.addInitScript(speakableMicrophone);
await context.addInitScript(measureSpeakers);
const page = await context.newPage();
page.setDefaultTimeout(LOADED);

const COMMANDS = { connect, home, open, permissions, start, stop, speak, state, press, dismiss, screenshot };

for await (const line of createInterface({ input: process.stdin })) {
  const { do: name, ...command } = JSON.parse(line);
  const answer = await COMMANDS[name](command).then((ok) => ({ ok: ok ?? null }), (error) => ({ error: String(error.stack || error) }));
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
await browser.close();

async function trustingEnvironment() {
  const home = resolve(runDir, "chromium-trust");
  // Chromium reads its trust store from one of these, depending on version.
  for (const directory of [".local/share/pki/nssdb", ".pki/nssdb"]) {
    const path = resolve(home, directory);
    await mkdir(path, { recursive: true, mode: 0o700 });
    execFileSync("certutil", ["-N", "--empty-password", "-d", `sql:${path}`]);
    execFileSync("certutil", ["-A", "-d", `sql:${path}`, "-t", "C,,", "-n", "Voice evaluation CA", "-i", caFile]);
  }
  return { ...process.env, HOME: home, XDG_DATA_HOME: resolve(home, ".local/share") };
}

/** Signs in, adds each device by its address, turns voice on for the first one and waits until the app knows what each device has. */
async function connect() {
  await page.goto(`${issuer}/auth/dummy/login`);
  await page.fill("#email", email);
  await page.fill("#name", "Voice evaluation");
  await page.click("button[type=submit]");
  const devices = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/devices" && response.ok());
  await page.goto(appUrl);
  await devices;
  for (const bridge of bridges) await addDevice(bridge);
  await enableVoice(bridges[0].id);
  await devicesListed();
}

/** Until the app has saved what every device has. Asked again here, because waitForFunction takes any promise for a yes. */
async function devicesListed() {
  const givenUp = Date.now() + LOADED;
  while (!await page.evaluate(listed, bridges.map(({ id }) => id))) {
    if (Date.now() > givenUp) throw new Error("The app did not load the devices' projects.");
    await page.waitForTimeout(100);
  }
}

async function addDevice({ id, origin }) {
  // The second document renders the device list the first one cached.
  await page.goto(`${appUrl}#/device/${id}/settings/connection`);
  await page.reload();
  await page.fill("#device-bridge-url", origin, { timeout: LOADED });
  const greeting = page.waitForResponse(`${origin}/v1/session-greetings`, { timeout: LOADED });
  await page.click("[data-http-address] button[type=submit]");
  await greeting;
}

async function enableVoice(deviceId) {
  await page.goto(`${appUrl}#/account/settings/voice-agent`);
  await page.waitForFunction((id) => document.querySelector(`#voice-agent-device option[value="${id}"]`)?.disabled === false,
    deviceId, { timeout: LOADED });
  await turnOnVoice(page, deviceId, LOADED);
  await page.check("#voice-agent-share");
}

function permission(row) {
  return page.locator(`#voice-permission-${row}`);
}

/** Sets voice permissions and answers what they were. */
async function permissions({ choices }) {
  await openVoiceSettings();
  const before = {};
  for (const [row, choice] of Object.entries(choices)) {
    before[row] = await permission(row).inputValue();
    await permission(row).selectOption(choice);
  }
  await permissionsSaved(choices);
  return before;
}

/** Until the saved settings arrive the page is disabled and shows the first choice of every list. */
async function openVoiceSettings() {
  await page.evaluate(() => { location.hash = "#/account/settings/voice-agent"; });
  await page.locator(".voice-settings fieldset:enabled").waitFor({ timeout: LOADED });
}

/** A page opened again shows what was saved, not what was last chosen on it. */
async function permissionsSaved(choices) {
  const givenUp = Date.now() + LOADED;
  do {
    await page.goto(`${appUrl}#/`);
    await page.locator(".voice-settings").waitFor({ state: "detached", timeout: LOADED });
    await openVoiceSettings();
    const shown = await Promise.all(Object.keys(choices).map((row) => permission(row).inputValue()));
    if (Object.values(choices).every((choice, index) => choice === shown[index])) return;
  } while (Date.now() < givenUp);
  throw new Error("The voice permissions were not saved.");
}

/** Start is offered from the cache, but voice can't open before the page has greeted the device and subscribed to it. */
function connected({ origin }) {
  return page.waitForResponse((response) => response.url() === `${origin}/v1/change-subscriptions` && response.ok(), { timeout: LOADED });
}

/** The app as it opens, with no chat beside the page and nothing left from a voice conversation that failed. */
async function home() {
  if (await page.locator(`${CHAT}, ${FAILED}`).count()) {
    await page.goto(`${appUrl}#/`);
    await Promise.all([...bridges.map(connected), page.reload()]);
  }
  await page.goto(`${appUrl}#/`);
  await page.locator(`${START}:not([disabled])`).waitFor({ timeout: LOADED });
}

/** Turns to a page of the app and waits until it shows the words in `sees`, that `comment` and the chat with `agent`. */
async function open({ hash, sees, comment, agent }) {
  await page.evaluate((to) => { location.hash = to; }, hash);
  if (sees) await page.getByText(sees, { exact: true }).first().waitFor({ timeout: LOADED });
  if (comment) await page.locator(`[data-comment-id="${comment}"]`).waitFor({ timeout: LOADED });
  if (agent) await page.waitForFunction(([chat, id]) => document.querySelector(chat)?.dataset.conversation.includes(id), [CHAT, agent], { timeout: LOADED });
}

async function start() {
  await page.click(START);
  await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
  await page.locator(`${VOICE} .voice-active[data-connection="live"], ${FAILED}`).waitFor({ timeout: LOADED });
  if (await page.locator(FAILED).isVisible()) throw new Error(`voice did not start: ${await failure()}`);
}

/** What the app says went wrong, which it shows once its error button is pressed. */
async function failure() {
  await page.click(FAILED);
  const said = await page.getByRole("dialog").last().innerText();
  await page.keyboard.press("Escape");
  return said.replace(/\s+/g, " ");
}

/** Ends the conversation. Answers why if voice had already ended by itself. */
async function stop() {
  // Looked for and pressed in one step, because voice may end by itself in between.
  const pressed = await page.evaluate((voice) => {
    const button = document.querySelector(`${voice} .voice-active:not([hidden]) [data-voice-action="stop"]`);
    button?.click();
    return Boolean(button);
  }, VOICE);
  await page.locator(`${START}:not([disabled]):visible, ${FAILED}`).waitFor({ timeout: LOADED });
  if (pressed) return null;
  return await page.locator(FAILED).isVisible() ? failure() : "Voice was off.";
}

/** Starts playing a recording into the microphone. Answers when its first and last sounds are due. */
async function speak({ file }) {
  const recording = (await readFile(file)).toString("base64");
  return page.evaluate((base64) => window.__speak(base64), recording);
}

async function state() {
  return page.evaluate(([chat, voice]) => {
    const dialog = document.querySelector(".voice-action-preview");
    return {
      hash: location.hash,
      chat: document.querySelector(chat)?.dataset.conversation ?? null,
      live: document.querySelector(`${voice} .voice-active`)?.dataset.connection === "live",
      speakers: window.__speakers.slice(-1)[0] ?? null,
      offered: Boolean(document.querySelector(`${voice} .voice-ignored`)?.checkVisibility()),
      asking: dialog && {
        title: dialog.querySelector("#voice-action-title").innerText, target: dialog.querySelector("#voice-action-title + .sub")?.innerText ?? "",
        text: [...dialog.querySelectorAll(".voice-question, .voice-answer-label, .voice-outgoing, .voice-action-detail")].map((part) => part.innerText).join("\n\n"),
        // Only a confirmation has a main button. In a list of places, none is suggested.
        confirms: Boolean(dialog.querySelector(".btn.primary[data-voice-choice]")),
        choices: [...dialog.querySelectorAll("[data-voice-choice]")].map((button) => button.innerText),
      },
    };
  }, [CHAT, VOICE]);
}

/** Presses one of the buttons of the question voice is asking. */
async function press({ choice }) {
  await answerQuestion(`[data-voice-choice="${choice}"]`);
}

/** Closes the question voice is asking without choosing anything. */
async function dismiss() {
  await answerQuestion("[data-voice-cancel]");
}

/** The question stays on the page while it fades, so a second look at it must wait until this one has gone. */
async function answerQuestion(button) {
  const question = await page.locator(".voice-action-preview").elementHandle({ timeout: PRESSED });
  await page.click(`.voice-action-preview ${button}`, { timeout: PRESSED });
  await page.waitForFunction((shown) => !shown.isConnected, question, { timeout: PRESSED });
}

async function screenshot({ file }) {
  await page.screenshot({ path: file });
}

// Runs in the page: whether the app has saved every device's lists. The page paints from what it saved, and voice
// is told of nothing else, so a request made earlier would test a device added a moment ago.
async function listed(devices) {
  const settled = (request) => new Promise((done, failed) => {
    request.onsuccess = () => done(request.result);
    request.onerror = () => failed(request.error);
  });
  const cache = await settled(indexedDB.open("build-cache"));
  const saved = new Set(await settled(cache.transaction("records").objectStore("records").getAllKeys()));
  cache.close();
  return devices.every((id) => ["projects", "workspaces"].every((list) => saved.has(`${id}||${list}|`)));
}

// Runs in the page: the microphone is a real granted stream that recordings can be played into.
function speakableMicrophone() {
  const granted = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let microphone;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const silent = await granted(constraints);
    const sound = new AudioContext({ sampleRate: 48_000 });
    await sound.resume();
    const mixed = sound.createMediaStreamDestination();
    sound.createMediaStreamSource(silent).connect(mixed);
    microphone = { sound, mixed };
    const [track] = mixed.stream.getAudioTracks();
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); silent.getTracks().forEach((each) => each.stop()); void sound.close(); };
    return mixed.stream;
  };
  window.__speak = async (base64) => {
    const { sound, mixed } = microphone;
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const buffer = await sound.decodeAudioData(bytes.buffer);
    const playing = sound.createBufferSource();
    playing.buffer = buffer;
    playing.connect(mixed);
    playing.start();
    const audible = Array.from(buffer.getChannelData(0)).map((sample) => Math.abs(sample) > 0.01);
    const at = (index) => Date.now() + 1_000 * index / buffer.sampleRate;
    return { start: at(audible.indexOf(true)), end: at(audible.lastIndexOf(true)) };
  };
}

// Runs in the page: records when the sound reaching the speakers starts and stops.
function measureSpeakers() {
  window.__speakers = [];
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode) listen(this);
    return connect.call(this, target, ...rest);
  };
  function listen(source) {
    const analyser = source.context.createAnalyser();
    analyser.fftSize = 1024;
    connect.call(source, analyser);
    const samples = new Float32Array(analyser.fftSize);
    let audible = false;
    setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const level = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
      if (level > 0.01 === audible) return;
      audible = !audible;
      window.__speakers.push({ at: Date.now(), audible });
    }, 10);
  }
}
