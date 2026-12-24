// Drives the built app's voice agent in real Chromium against a real bridge.
// voice.py runs the issuer, the bridge and the scripted provider around it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { chromium } = createRequire(resolve(process.cwd(), "spa/package.json"))("playwright-core");
const fixture = JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
const { hostedOrigin, bridgeOrigin, deviceId, email, runDir, caFile } = fixture;
const model = process.env.VOICE_MODEL;

const browser = await launchChromium();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["microphone"], serviceWorkers: "block" });
const page = await context.newPage();
const pageErrors = [];
const requests = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("response", (response) => requests.push({
  at: Date.now(), method: response.request().method(), path: new URL(response.url()).pathname, status: response.status(),
}));
await context.route("**/*", (route) =>
  [hostedOrigin, bridgeOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
await context.addInitScript(measureSpeakers);

try {
  await signIn();
  await addDeviceByUrl();
  await offerAppearsByItself();
  await chooseDevice();
  await conversation();
  await staysLiveThroughRenewal();
  await stopFreesTheSession(1);
  await secondConversation();
  assert.deepEqual(pageErrors, [], "no uncaught page errors");
} catch (error) {
  await page.screenshot({ path: resolve(runDir, "voice-failure.png") }).catch(() => {});
  console.error(await page.locator("#toolbar").innerText().catch(() => ""));
  console.error("page errors:", JSON.stringify(pageErrors));
  throw error;
} finally {
  const speakers = await speakerChanges().catch(() => []);
  await writeFile(resolve(runDir, "voice-evidence.json"),
    JSON.stringify({ requests, speakers, pageErrors, provider: await providerEvents() }, null, 2));
  await browser.close();
}

async function launchChromium() {
  const home = resolve(runDir, "chromium-trust");
  // Chromium reads its trust store from one of these, depending on version.
  for (const directory of [".local/share/pki/nssdb", ".pki/nssdb"]) {
    const path = resolve(home, directory);
    await mkdir(path, { recursive: true, mode: 0o700 });
    execFileSync("certutil", ["-N", "--empty-password", "-d", `sql:${path}`]);
    execFileSync("certutil", ["-A", "-d", `sql:${path}`, "-t", "C,,", "-n", "Build qualification CA", "-i", caFile]);
  }
  return chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true,
    env: { ...process.env, HOME: home, XDG_DATA_HOME: resolve(home, ".local/share") },
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${process.env.VOICE_RECORDING}`],
  });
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

async function signIn() {
  await page.goto(`${hostedOrigin}/auth/dummy/login`);
  await page.fill("#email", email);
  await page.fill("#name", "Voice qualification");
  await page.click("button[type=submit]");
  const devices = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/devices" && response.ok());
  await page.goto(`${hostedOrigin}/app/`);
  await devices;
}

async function addDeviceByUrl() {
  // The second document renders the device list the first one cached.
  await page.goto(`${hostedOrigin}/app/#/device/${deviceId}/settings/connection`);
  await page.reload();
  await page.fill("#device-bridge-url", bridgeOrigin, { timeout: 20_000 });
  const greeting = page.waitForResponse(`${bridgeOrigin}/v1/session-greetings`, { timeout: 20_000 });
  await page.click("[data-http-address] button[type=submit]");
  assert.equal((await greeting).status(), 200);
  console.log("PASS the app connected to the bridge over HTTPS");
}

async function offerAppearsByItself() {
  await page.goto(`${hostedOrigin}/app/#/account/settings/voice-agent`);
  await waitForDeviceOption({ offered: false });
  console.log("PASS a bridge without voice is saved and shown as having none");
  await writeFile(process.env.VOICE_ENABLE_MARKER, "");
  await waitForDeviceOption({ offered: true });
  console.log("PASS the saved refusal cleared on the next connection, with nothing clicked");
}

function waitForDeviceOption({ offered }) {
  return page.waitForFunction(({ deviceId, offered }) => {
    const option = document.querySelector(`#voice-agent-device option[value="${deviceId}"]`);
    return option && option.disabled !== offered && option.textContent.includes("voice unavailable") !== offered;
  }, { deviceId, offered }, { timeout: 45_000 });
}

async function chooseDevice() {
  if (!await page.isChecked("#voice-agent-enabled")) await page.check("#voice-agent-enabled");
  await page.selectOption("#voice-agent-device", deviceId);
  await page.waitForFunction((name) => document.querySelector("#voice-agent-model")?.value === name, model);
  await page.screenshot({ path: resolve(runDir, "voice-settings.png") });
  console.log(`PASS the device can be chosen, with ${model}`);
}

async function startVoice() {
  await page.click('#toolbar [data-voice-action="start"]');
  const dialog = page.getByRole("dialog", { name: "Start voice" });
  assert.equal(await dialog.getByRole("button", { name: "End the other session and start here" }).count(), 0);
  await dialog.getByRole("button", { name: "Start voice" }).click();
  await page.locator('#toolbar .voice-active[data-connection="live"]').waitFor({ timeout: 15_000 });
}

async function conversation() {
  await startVoice();
  await providerEvent("opened", { session: 1 });
  await providerEvent("heard_speech", { session: 1 });
  console.log("PASS Start voice connected and the provider heard the microphone");

  const talkedOver = await providerEvent("speaking", { session: 1, turn: 1 });
  await speakersBecome(true, talkedOver.at);
  await page.locator('#toolbar .voice-active[data-playing="true"]').waitFor();
  await page.screenshot({ path: resolve(runDir, "voice-live.png") });
  const truncated = await providerEvent("truncated", { session: 1, item: "item-1" });
  await assertCut("talking over the reply", truncated.at, 2);
  assert.ok(truncated.audio_end_ms > 0, "the provider was told how much had been played");

  const cut = await providerEvent("cut", { session: 1, turn: 2 });
  await assertCut("the provider's own stop", cut.at, 3);
  assert.ok((await providerEvent("truncated", { session: 1, item: "item-2" })).audio_end_ms > 0);

  const last = await providerEvent("done", { session: 1, turn: 3, status: "completed" });
  await speakersBecome(true, last.at - 1_200);
  await speakersBecome(false, last.at);
  console.log("PASS a reply after both interruptions played to its end");
}

// Playback has to go quiet well before the reply would have run out: the app
// alone holds 440 ms, and the provider's lead adds as much in the bridge.
async function assertCut(cause, at, nextTurn) {
  const quiet = await speakersBecome(false, at - 500);
  assert.ok(quiet.at - at < 300, `${cause}: the speakers went quiet ${Math.round(quiet.at - at)} ms later`);
  const next = await providerEvent("speaking", { session: 1, turn: nextTurn });
  const leaked = (await speakerChanges()).filter((change) => change.audible && change.at > quiet.at && change.at < next.at);
  assert.deepEqual(leaked, [], `${cause}: nothing of the cut reply played afterwards`);
  console.log(`PASS ${cause} cut playback (${Math.round(quiet.at - at)} ms from the provider's event)`);
}

async function staysLiveThroughRenewal() {
  const { at } = await providerEvent("opened", { session: 1 });
  await until("a session renewal while voice was live", () => requests.find((request) =>
    request.at > at && request.method === "PATCH" && request.path.startsWith("/v1/sessions/") && request.status === 200), 45_000);
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#toolbar .voice-active[data-connection="live"]').count(), 1);
  assert.equal((await providerEvents()).some(({ event }) => event === "closed"), false);
  console.log("PASS voice stayed live through a session renewal");
}

async function stopFreesTheSession(session) {
  await page.click('#toolbar [data-voice-action="stop"]');
  const { frames } = await providerEvent("closed", { session });
  assert.ok(frames > 0);
  await page.locator('#toolbar [data-voice-action="start"]:not([disabled])').waitFor();
  assert.equal((await providerEvents()).some(({ event }) => event === "script_failed"), false);
  console.log(`PASS Stop freed voice session ${session}`);
}

async function secondConversation() {
  await startVoice();
  const speaking = await providerEvent("speaking", { session: 2, turn: 1 });
  await speakersBecome(true, speaking.at);
  await providerEvent("done", { session: 2, turn: 1, status: "completed" });
  await stopFreesTheSession(2);
}

async function providerEvents() {
  const text = await readFile(process.env.VOICE_EVIDENCE, "utf8").catch(() => "");
  return text.split("\n").slice(0, -1).map((line) => JSON.parse(line));
}

function providerEvent(event, fields) {
  const wanted = Object.entries({ event, ...fields });
  return until(`provider ${event} ${JSON.stringify(fields)}`, async () => {
    const events = await providerEvents();
    const failed = events.find((candidate) => candidate.event === "script_failed");
    assert.equal(failed, undefined, failed?.error);
    return events.find((candidate) => wanted.every(([key, value]) => candidate[key] === value));
  }, 30_000);
}

function speakerChanges() {
  return page.evaluate(() => window.__speakers);
}

function speakersBecome(audible, after) {
  return until(audible ? "sound at the speakers" : "quiet speakers", () => page.evaluate(({ audible, after }) =>
    window.__speakers.find((change) => change.audible === audible && change.at >= after), { audible, after }), 5_000);
}

async function until(description, probe, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found) return found;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
