// Drives the built app's voice agent in real Chromium, or in the real desktop
// app, against a real bridge.
// voice.py runs the issuer, the bridge and the scripted provider around it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium, _electron: electron } = createRequire(resolve(process.cwd(), "spa/package.json"))("playwright-core");
const fixture = JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
const { hostedOrigin, bridgeOrigin, deviceId, email, runDir, caFile } = fixture;
const model = process.env.VOICE_MODEL;

// What each connection has to show beyond the conversation they share.
const transport = {
  https: { connect: addDeviceByUrl, staysLive: staysLiveThroughRenewal, carriedVoice: async () => {} },
  webrtc: { connect: connectsPeerToPeer, staysLive: staysLivePastTheLease, carriedVoice: onlyTheVoiceChannelCarriedAudio },
}[process.env.VOICE_TRANSPORT];

const microphone = ["--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${process.env.VOICE_RECORDING}`];
const openClient = process.env.VOICE_ELECTRON ? openDesktopApp : openBrowserTab;
const { client, context, page, appUrl, signIn } = await openClient();
const pageErrors = [];
const requests = [];
const sockets = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("response", (response) => requests.push({
  at: Date.now(), method: response.request().method(), origin: new URL(response.url()).origin,
  path: new URL(response.url()).pathname, status: response.status(),
}));
await context.route("**/*", (route) =>
  [hostedOrigin, bridgeOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
await context.addInitScript(measureSpeakers);
await context.addInitScript(measureChannels);
page.on("websocket", (socket) => {
  const seen = { origin: new URL(socket.url()).origin, bytes: 0 };
  sockets.push(seen);
  for (const event of ["framesent", "framereceived"]) socket.on(event, ({ payload }) => { seen.bytes += payload.length; });
});

try {
  await signIn();
  await transport.connect();
  await offerAppearsByItself();
  await chooseDevice();
  await conversation();
  await transport.staysLive();
  await stopFreesTheSession(1);
  await secondConversation();
  await transport.carriedVoice();
  assert.deepEqual(pageErrors, [], "no uncaught page errors");
} catch (error) {
  await page.screenshot({ path: resolve(runDir, "voice-failure.png") }).catch(() => {});
  console.error(await page.locator("#voice-desktop").innerText().catch(() => ""));
  console.error("page errors:", JSON.stringify(pageErrors));
  throw error;
} finally {
  const speakers = await speakerChanges().catch(() => []);
  const peers = await peerConnections().catch(() => []);
  await writeFile(resolve(runDir, "voice-evidence.json"),
    JSON.stringify({ requests, sockets, peers, speakers, pageErrors, provider: await providerEvents() }, null, 2));
  await client.close();
}

async function openBrowserTab() {
  const client = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true,
    env: await trustingEnvironment(), args: ["--use-fake-ui-for-media-stream", ...microphone],
  });
  const context = await client.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["microphone"], serviceWorkers: "block" });
  return { client, context, page: await context.newPage(), appUrl: `${hostedOrigin}/app/`, signIn: signInOnThePage };
}

// Nothing here grants the microphone: the app's own permission policy has to.
async function openDesktopApp() {
  const client = await electron.launch({
    executablePath: process.env.VOICE_ELECTRON, env: await trustingEnvironment(),
    args: ["--ozone-platform=x11", ...microphone, fileURLToPath(new URL("electron-launch.mjs", import.meta.url))],
  });
  return { client, context: client.context(), page: await client.firstWindow(), appUrl: `${hostedOrigin}/app/desktop`,
    signIn: loadSignedIn };
}

async function trustingEnvironment() {
  const home = resolve(runDir, "chromium-trust");
  // Chromium reads its trust store from one of these, depending on version.
  for (const directory of [".local/share/pki/nssdb", ".pki/nssdb"]) {
    const path = resolve(home, directory);
    await mkdir(path, { recursive: true, mode: 0o700 });
    execFileSync("certutil", ["-N", "--empty-password", "-d", `sql:${path}`]);
    execFileSync("certutil", ["-A", "-d", `sql:${path}`, "-t", "C,,", "-n", "Build qualification CA", "-i", caFile]);
  }
  return { ...process.env, HOME: home, XDG_DATA_HOME: resolve(home, ".local/share") };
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

// Runs in the page: counts what each data channel of each peer connection carried.
function measureChannels() {
  window.__peers = [];
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(...options) {
      super(...options);
      this.seen = { openedAt: Date.now(), state: "new", channels: {} };
      window.__peers.push(this.seen);
      this.addEventListener("connectionstatechange", () => { this.seen.state = this.connectionState; });
    }

    // Closing a peer from this side fires no event.
    close() {
      super.close();
      this.seen.state = "closed";
    }

    createDataChannel(label, options) {
      const channel = super.createDataChannel(label, options);
      const seen = this.seen.channels[label] ??= { sent: 0, received: 0 };
      const size = (data) => data.byteLength ?? data.length;
      const send = channel.send;
      channel.send = (data) => { send.call(channel, data); seen.sent += size(data); };
      channel.addEventListener("message", ({ data }) => { seen.received += size(data); });
      return channel;
    }
  };
}

async function signInOnThePage() {
  await page.goto(`${hostedOrigin}/auth/dummy/login`);
  await page.fill("#email", email);
  await page.fill("#name", "Voice qualification");
  await page.click("button[type=submit]");
  await loadSignedIn();
}

async function loadSignedIn() {
  const devices = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/devices" && response.ok());
  await page.goto(appUrl);
  await devices;
}

async function addDeviceByUrl() {
  // The second document renders the device list the first one cached.
  await page.goto(`${appUrl}#/device/${deviceId}/settings/connection`);
  await page.reload();
  await page.fill("#device-bridge-url", bridgeOrigin, { timeout: 20_000 });
  const greeting = page.waitForResponse(`${bridgeOrigin}/v1/session-greetings`, { timeout: 20_000 });
  await page.click("[data-http-address] button[type=submit]");
  assert.equal((await greeting).status(), 200);
  console.log("PASS the app connected to the bridge over HTTPS");
}

async function connectsPeerToPeer() {
  await until("an open peer connection", async () => (await peerConnections()).some(({ state }) => state === "connected"), 30_000);
  assert.equal(requests.some(({ origin }) => origin === bridgeOrigin), false);
  console.log("PASS the app connected to the bridge over WebRTC");
}

async function offerAppearsByItself() {
  await page.goto(`${appUrl}#/account/settings/voice-agent`);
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
  await page.click('#voice-desktop [data-voice-action="start"]');
  const dialog = page.getByRole("dialog", { name: "Start voice" });
  assert.equal(await dialog.getByRole("button", { name: "End the other session and start here" }).count(), 0);
  await dialog.getByRole("button", { name: "Start voice" }).click();
  await page.locator('#voice-desktop .voice-active[data-connection="live"]').waitFor({ timeout: 15_000 });
}

async function conversation() {
  await startVoice();
  await providerEvent("opened", { session: 1 });
  await providerEvent("heard_speech", { session: 1 });
  console.log("PASS Start voice connected and the provider heard the microphone");

  const talkedOver = await providerEvent("speaking", { session: 1, turn: 1 });
  await speakersBecome(true, talkedOver.at);
  await page.locator('#voice-desktop .voice-active[data-playing="true"]').waitFor();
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
  const next = await providerEvent("speaking", { session: 1, turn: nextTurn });
  // A gap inside the reply is not its end: that is the last silence before the next reply.
  const last = (await speakerChanges()).filter((change) => change.at < next.at).at(-1);
  assert.equal(last.audible, false, `${cause}: the cut reply was still playing when the next one began`);
  const quietAfter = Math.round(last.at - at);
  assert.ok(quietAfter > -500 && quietAfter < 300, `${cause}: the speakers went quiet ${quietAfter} ms later`);
  console.log(`PASS ${cause} cut playback (${quietAfter} ms from the provider's event)`);
}

async function staysLiveThroughRenewal() {
  const { at } = await providerEvent("opened", { session: 1 });
  await until("a session renewal while voice was live", () => requests.find((request) =>
    request.at > at && request.method === "PATCH" && request.path.startsWith("/v1/sessions/") && request.status === 200), 45_000);
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#voice-desktop .voice-active[data-connection="live"]').count(), 1);
  assert.equal((await providerEvents()).some(({ event }) => event === "closed"), false);
  console.log("PASS voice stayed live through a session renewal");
}

// The bridge drops a voice session that goes ten seconds without a sign of life.
async function staysLivePastTheLease() {
  const { at } = await providerEvent("opened", { session: 1 });
  await until("three leases of live voice", () => Date.now() - at > 30_000, 32_000);
  assert.equal(await page.locator('#voice-desktop .voice-active[data-connection="live"]').count(), 1);
  assert.equal((await providerEvents()).some(({ event }) => event === "closed"), false);
  console.log("PASS voice stayed live well past the bridge's lease");
}

async function onlyTheVoiceChannelCarriedAudio() {
  const live = (await peerConnections()).filter(({ state }) => state === "connected");
  assert.equal(live.length, 1, "Stop left the app on its own connection");
  const { voice } = live[0].channels;
  assert.ok(voice.sent > 100_000 && voice.received > 100_000, `voice carried ${JSON.stringify(voice)}`);
  assert.deepEqual([...new Set(sockets.map(({ origin }) => origin))], ["ws://localhost:18090"], "no socket but the relay's");
  const relayed = sockets.reduce((sum, { bytes }) => sum + bytes, 0);
  assert.ok(relayed < voice.received / 4, `the relay carried ${relayed} bytes`);
  assert.equal(requests.some(({ origin }) => origin === bridgeOrigin), false, "nothing used the bridge's HTTPS address");
  console.log(`PASS audio stayed on the voice channel (${voice.sent} bytes up, ${voice.received} down; relay ${relayed})`);
}

async function stopFreesTheSession(session) {
  await page.click('#voice-desktop [data-voice-action="stop"]');
  const { frames } = await providerEvent("closed", { session });
  assert.ok(frames > 0);
  await page.locator('#voice-desktop [data-voice-action="start"]:not([disabled])').waitFor();
  assert.equal((await providerEvents()).some(({ event }) => event === "script_failed"), false);
  console.log(`PASS Stop freed voice session ${session}`);
}

async function secondConversation() {
  await startVoice();
  const speaking = await providerEvent("speaking", { session: 2, turn: 1 });
  await speakersBecome(true, speaking.at);
  const { at } = await providerEvent("done", { session: 2, turn: 1, status: "completed" });
  await speaksAnUpdateNobodyCanActOn(at);
  await stopFreesTheSession(2);
}

async function speaksAnUpdateNobodyCanActOn(after) {
  // The update waits for a pause, so one that lands as the person starts to
  // speak has the whole pause after them to be read out in.
  await until("the person to speak again", async () => (await providerEvents()).some((event) =>
    event.event === "heard_speech" && event.at > after), 30_000);
  await page.evaluate(cacheFinishedAgent, deviceId);
  const { text, at } = await providerEvent("announced", { session: 2 });
  assert.equal(text, "Read this sentence aloud exactly as written: An agent is finished.");
  await speakersBecome(true, at);
  const unasked = await providerEvent("answered", { session: 2, call: "call-2" });
  assert.deepEqual(unasked.output, { error: "user_must_ask" });
  console.log("PASS an update was spoken, and the change the model tried after it was refused");

  const asked = await providerEvent("answered", { session: 2, call: "call-3" });
  assert.ok(["no_exact_match", "incomplete"].includes(asked.output.error),
    `the app looked for the project named, which is not listed: ${JSON.stringify(asked.output)}`);
  console.log(`PASS the same change is considered once the person has spoken (${asked.output.error})`);
}

/** Runs in the page. Scripting a real agent to finish needs a model, so this
 *  writes the row a finished agent leaves in the app's cache, the way another
 *  tab would. Everything from there to the provider is the real path. */
async function cacheFinishedAgent(deviceId) {
  const at = Date.now();
  const entityId = "voice-qualification";
  const finishedAt = new Date(at).toISOString();
  const value = { id: entityId, entity_id: entityId, name: "Voice qualification", agents: [{
    id: "finished-agent", name: "Finished agent", watched: true, working: false,
    unread_reason: "done", unread_count: 1, ended_at: finishedAt, last_message_at: finishedAt }] };
  const key = [deviceId, entityId, "row", ""].map(encodeURIComponent).join("|");
  const database = await new Promise((done, fail) => {
    const opening = indexedDB.open("build-cache");
    opening.onsuccess = () => done(opening.result);
    opening.onerror = () => fail(opening.error);
  });
  await new Promise((done, fail) => {
    const writing = database.transaction("records", "readwrite");
    writing.objectStore("records").put({ at, order: at, write: `qualification:${at}`, value }, key);
    writing.oncomplete = done;
    writing.onerror = () => fail(writing.error);
  });
  database.close();
  const otherTab = new BroadcastChannel("build-cache");
  otherTab.postMessage({ key });
  otherTab.close();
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

function peerConnections() {
  return page.evaluate(() => window.__peers);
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
