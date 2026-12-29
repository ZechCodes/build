// The production app and its HTTPS voice carrier, with a fresh browser account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBridgeHttp } from "../../desktop/src/bridge-http.mjs";
import { turnOnVoice } from "./voice-service.mjs";

const { chromium } = createRequire(resolve(process.cwd(), "spa/package.json"))("playwright-core");
const run = process.env.VOICE_DEBUG_RUN;
const kit = process.env.VOICE_DEBUG_KIT;
const fixture = JSON.parse(await readFile(resolve(run, "runtime.json"), "utf8"));
const { hostedOrigin, bridgeOrigin, deviceId, email, caFile } = fixture;
const appUrl = `${hostedOrigin}/app/`;
const bridgeState = resolve(run, "home/.local/state/build-dev");
const logDir = resolve(bridgeState, "voice-logs");
const logPath = resolve(logDir, "voice.jsonl");
const kitRoot = resolve(run, "kit");
const kitLogDir = resolve(kitRoot, "debuggable/state/logs");
const kitLogPath = resolve(kitLogDir, "voice.jsonl");
const projectName = "Disposable voice board";
const lookupTitle = "Order the garden tools";
const lookupBody = "Check stock and delivery";
const resultOnly = "Juniper ledger resultmarker";
const dictatedTitle = "Check the garden lights";
const dictatedBody = "Open the garden gate and test each timer.";
const secret = "X-API-Key: authcanaryibis";
const heardWords = "Look up the garden tasks, then create Check the garden lights. Open the garden gate and test each timer.";
const sentWords = "The garden lights task is ready.";
const pttTitle = "Confirm the lavender planter";
const pttBody = "Check whether the rim holds water.";
const controls = "#voice-desktop";
const live = `${controls} .voice-active[data-connection="live"]`;
const debug = "#voice-agent-local-debug";
const settings = `${appUrl}#/account/settings/voice-agent`;
const timeout = 20_000;

async function trustFixtureCA() {
  const home = resolve(run, "chromium-home");
  for (const name of [".local/share/pki/nssdb", ".pki/nssdb"]) {
    const path = resolve(home, name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    execFileSync("certutil", ["-N", "--empty-password", "-d", `sql:${path}`]);
    execFileSync("certutil", ["-A", "-d", `sql:${path}`, "-t", "C,,", "-n", "Disposable fixture CA", "-i", caFile]);
  }
  return { ...process.env, HOME: home, XDG_DATA_HOME: resolve(home, ".local/share") };
}

async function seedProject() {
  const manifest = JSON.parse(await readFile(new URL("../../desktop/src/bridge-http-resources.json", import.meta.url), "utf8"));
  const owner = {};
  const writer = createBridgeHttp({ hostedOrigin, manifest, getAuth: () => ({ generation: 1, accessToken: fixture.accessToken }),
    isOwnerCurrent: (held) => owner === held, send: () => {} });
  const { handle } = await writer.discover(owner, bridgeOrigin);
  await writer.open(owner, handle, "^3.0.0");
  const project = await writer.request(owner, handle, "project_create", { name: projectName, parent: fixture.projectsDir });
  assert.equal(project.ok, true, "disposable project was created");
  const project_id = project.result.project_id;
  for (const task of [{ title: lookupTitle, body: lookupBody }, { title: resultOnly }]) {
    const seeded = await writer.request(owner, handle, "tasks_create", { project_id, ...task });
    assert.equal(seeded.ok, true, "synthetic lookup source was seeded");
  }
  return {
    async tasks() {
      const result = await writer.request(owner, handle, "tasks_list", { project_id });
      assert.equal(result.ok, true);
      return result.result.tasks;
    },
    async taskBody(task_id) {
      const result = await writer.request(owner, handle, "tasks_get", { task_id });
      assert.equal(result.ok, true);
      return result.result.task.body;
    },
    close: () => writer.close(owner, handle),
  };
}

async function connect(page) {
  await page.goto(`${hostedOrigin}/auth/dummy/login`);
  await page.fill("#email", email);
  await page.fill("#name", "Voice debug fixture");
  await page.click("button[type=submit]");
  const devices = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/devices" && response.ok());
  await page.goto(appUrl);
  await devices;
  await page.goto(`${appUrl}#/device/${deviceId}/settings/connection`);
  await page.reload();
  await page.fill("#device-bridge-url", bridgeOrigin);
  const greeted = page.waitForResponse(`${bridgeOrigin}/v1/session-greetings`);
  await page.click("[data-http-address] button[type=submit]");
  assert.equal((await greeted).status(), 200, "the real app greeted the isolated bridge");
  await page.goto(settings);
}

async function jsonLines(path) {
  const raw = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  // The writer may be appending the last line during the read.
  const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
  return { raw: complete, events: complete.split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

async function until(label, predicate) {
  const deadline = Date.now() + timeout;
  do {
    const value = await predicate();
    if (value) return value;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error(`Waited for ${label}`);
}

function providerEvent(service, number, event) {
  const kitEvents = { closed: "socket_closed", lookup_source_returned: "lookup_complete", speaking: "speech_emitted" };
  const wanted = kit && service === "debuggable" ? kitEvents[event] ?? event : event;
  return until(`${service} ${number} ${event}`, async () => {
    const { events } = await jsonLines(resolve(run, `${service}.jsonl`));
    assert.ok(!events.some((entry) => entry.event === "fixture_failed"), "the synthetic service completed its wire checks");
    const index = events.findIndex((entry) => entry.event === wanted && entry.number === number);
    if (index >= 0) return { index, ...events[index] };
  });
}

function logEvent(event, predicate = () => true) {
  return until(`persisted ${event}`, async () => (await jsonLines(logPath)).events.find(
    (entry) => entry.event === event && predicate(entry)));
}

async function start(page) {
  await page.locator(controls).getByRole("button", { name: "Start voice" }).click();
  await page.getByRole("dialog", { name: "Start voice" }).getByRole("button", { name: "Start voice" }).click();
  await page.locator(live).waitFor();
  const unmute = page.locator(controls).getByRole("button", { name: "Unmute microphone", exact: true });
  if (await unmute.isVisible()) await unmute.click();
}

async function stop(page) {
  await page.locator(`${controls} [data-voice-action="stop"]`).click();
  await page.locator(live).waitFor({ state: "detached" });
}

async function ensureLocation(page) {
  await page.waitForFunction((path) => document.querySelector("#voice-agent-debug-bridge-path")?.textContent.includes(path), logDir);
}

async function offByDefault(page) {
  await turnOnVoice(page, deviceId, timeout, "debuggable");
  await page.locator(debug).waitFor();
  assert.equal(await page.locator(debug).isChecked(), false);
  await ensureLocation(page);
  await page.locator("#voice-agent-debug-warning").filter({ hasText: "words you dictated" })
    .filter({ hasText: "Secrets in unusual formats may be saved" }).waitFor();
  await start(page);
  assert.equal((await providerEvent("debuggable", 1, "negotiated")).debug_id, null);
  await providerEvent("debuggable", 1, "heard_speech");
  await stop(page);
  await providerEvent("debuggable", 1, "closed");
  await assert.rejects(stat(logDir), { code: "ENOENT" });
  if (kit) await assertFamilyAbsent(kitLogPath);
  console.log("PASS a supported service forwarded microphone input with logging off and created no local log");
}

async function optedIn(page, project) {
  await page.locator(debug).check();
  await start(page);
  const { debug_id: debugId } = await providerEvent("debuggable", 2, "negotiated");
  assert.ok(debugId);
  await logEvent("provider_ready", (entry) => entry.session_id === debugId && entry.service_debug === true);
  await logEvent("client", (entry) => entry.session_id === debugId && typeof entry.app_version === "string" && entry.mode === "open");
  const heard = await providerEvent("debuggable", 2, "heard_speech");
  if (!kit) {
    await providerEvent("debuggable", 2, "project_context_received");
    const ready = await providerEvent("debuggable", 2, "input_ready");
    const responded = await providerEvent("debuggable", 2, "response_started_before_mute");
    assert.ok(heard.index < ready.index && ready.index < responded.index);
  }
  const lookup = await providerEvent("debuggable", 2, "lookup_source_returned");
  const mute = page.locator(controls).getByRole("button", { name: "Mute microphone", exact: true });
  await mute.click();
  const closed = await providerEvent("debuggable", 2, "gate_closed");
  assert.ok(heard.index < lookup.index && lookup.index < closed.index, "the provider completed lookup before Mute closed the gate");
  const unmute = page.locator(controls).getByRole("button", { name: "Unmute microphone", exact: true });
  await unmute.waitFor();
  const preview = page.locator(".voice-action-preview");
  await preview.getByText(dictatedTitle, { exact: true }).waitFor();
  await preview.getByText(dictatedBody, { exact: true }).waitFor();
  await preview.getByRole("button", { name: "Create task", exact: true }).click();
  await providerEvent("debuggable", 2, "filed");
  const filed = await assertClosedGateCall(page, debugId, 0, { title: dictatedTitle, body: dictatedBody }, "filed");
  console.log("PASS the active reply's clean pre-Mute request kept its complete title and body through Chromium Mute");
  await preview.locator(".voice-outgoing").getByText(projectName, { exact: true }).waitFor();
  await preview.getByText(secret, { exact: true }).waitFor();
  const renderedBeforeReply = await page.evaluate(() => window.__voiceFixtureRenderedBlocks);
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await providerEvent("debuggable", 2, "declined");
  await assertClosedGateCall(page, debugId, filed.call, { title: projectName }, "declined");
  await unmute.waitFor();
  console.log("PASS the credential-bearing body was excluded and its safe sibling from the starting map was kept");
  for (const decision of ["asked", "approved", "declined"]) {
    await logEvent("permission", (entry) => entry.session_id === debugId && entry.decision === decision);
  }
  await providerEvent("debuggable", 2, "speaking");
  await page.waitForFunction((before) => window.__voiceFixtureRenderedBlocks >= before + 2, renderedBeforeReply);
  console.log("PASS Chromium rendered at least two nonzero worklet blocks from the attributed reply after Mute");
  if (kit) {
    await until("the kit's persisted spoken reply", async () => (await jsonLines(kitLogPath)).events.some((entry) =>
      entry.session_id === debugId && entry.event === "speech_sent" && entry.text === sentWords && entry.sent_samples > 0));
  }
  await page.locator(debug).uncheck();
  await page.locator(live).waitFor({ state: "detached" });
  await providerEvent("debuggable", 2, "closed");
  await logEvent("session_end", (entry) => entry.session_id === debugId && entry.reason === "revoked");
  await optedOutAgain(page, debugId);
  if (kit) await inspectAndEraseKitLogs(debugId);
  const tasks = await project.tasks();
  assert.deepEqual(tasks.map(({ title }) => title).sort(), [dictatedTitle, resultOnly, lookupTitle]);
  assert.equal(await project.taskBody(tasks.find(({ title }) => title === dictatedTitle).id), dictatedBody);
  console.log("PASS the real Ask filed only the approved task with its original title and body");
  return debugId;
}

function assertRevokedBoundary(events, debugId) {
  const session = events.filter((entry) => entry.session_id === debugId);
  const endings = session.filter(({ event }) => event === "session_end");
  assert.equal(endings.length, 1, "the revocation produced exactly one end record");
  assert.equal(endings[0].reason, "revoked");
  assert.equal(session.at(-1), endings[0], "no record crossed the revocation boundary for that session");
}

async function optedOutAgain(page, debugId) {
  const before = await readFamily(logPath);
  const kitBefore = kit ? await readFamily(kitLogPath) : null;
  assertRevokedBoundary((await jsonLines(logPath)).events, debugId);
  assert.equal(await page.locator(debug).isChecked(), false);
  await start(page);
  assert.equal((await providerEvent("debuggable", 3, "negotiated")).debug_id, null);
  await providerEvent("debuggable", 3, "heard_speech");
  if (!kit) await setVoiceMode(page, "Push to talk");
  await stop(page);
  await providerEvent("debuggable", 3, "closed");
  await assertFamilyUnchanged(logPath, before);
  if (kit) {
    await assertFamilyUnchanged(kitLogPath, kitBefore);
  }
  console.log("PASS revocation was the session's final record, and the next opted-out Start left the logs unchanged");
}

const rotations = [".2", ".1", ""];

async function readFamily(path) {
  return Promise.all(rotations.map((suffix) => readFile(path + suffix).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  })));
}

async function assertFamilyUnchanged(path, before) {
  const after = await readFamily(path);
  for (const [index, file] of after.entries()) {
    assert.ok(file === null ? before[index] === null : before[index] !== null && file.equals(before[index]),
      `the log remained byte-for-byte stable through an opted-out Start at ${path + rotations[index]}`);
  }
}

async function joinedFamily(path) {
  return Buffer.concat((await readFamily(path)).filter((file) => file !== null));
}

async function assertFamilyAbsent(path) {
  await Promise.all(rotations.map((suffix) => assert.rejects(stat(path + suffix), { code: "ENOENT" })));
}

function assertPrivateContents(raw) {
  const markers = [lookupTitle, lookupBody, resultOnly, "authcanaryibis"];
  if (kit) markers.push("Synthetic prompt-only chickadee.");
  for (const marker of markers) {
    assert.ok(!raw.includes(marker), "an excluded marker did not reach disk");
  }
}

function assertKitToolArguments(events) {
  const opened = events.findIndex((entry) => entry.event === "gate" && entry.open === true);
  const closed = events.findIndex((entry, index) => index > opened && entry.event === "gate" && entry.open === false);
  assert.ok(opened >= 0 && closed > opened, "the kit recorded Mute closing the open gate");
  const proposals = events.filter((entry) => entry.event === "tool_call" && entry.name === "create_task");
  const calls = proposals.map((proposal) => {
    assert.equal(typeof proposal.call_id, "string");
    assert.ok(events.indexOf(proposal) > closed, "the kit recorded the proposal after Mute");
    const result = events.find((entry) => entry.event === "tool_result" && entry.name === proposal.name
      && entry.turn === proposal.turn && entry.call_id === proposal.call_id);
    assert.ok(result && events.indexOf(result) > events.indexOf(proposal), "the kit recorded an outcome for the exact proposal");
    return { arguments: proposal.arguments, outcome: result.outcome };
  });
  assert.deepEqual(calls, [
    { arguments: { title: dictatedTitle, body: dictatedBody }, outcome: "filed" },
    { arguments: { title: projectName }, outcome: "declined" },
  ], "the kit kept the exact safe arguments for each completed post-Mute call");
}

async function inspectAndEraseKitLogs(debugId) {
  const bridge = await joinedFamily(logPath);
  const provider = await joinedFamily(kitLogPath);
  const events = provider.toString("utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(events.length > 0 && events.every((entry) => entry.session_id === debugId),
    "the kit stored only the granted session with the bridge's negotiated ID");
  assert.deepEqual(events.filter((entry) => entry.event === "heard").map(({ text }) => text), [heardWords],
    "the kit stored exactly one recognized request from before Mute");
  assert.ok(events.some((entry) => entry.event === "speech_sent" && entry.text === sentWords && entry.sent_samples > 0));
  assertKitToolArguments(events);
  assertPrivateContents(bridge);
  assertPrivateContents(provider);
  for (const directory of [logDir, kitLogDir]) assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const file of [logPath, kitLogPath]) assert.equal((await stat(file)).mode & 0o777, 0o600);
  console.log("PASS the kit saved the exact safe arguments, heard text and sent text under the bridge's negotiated debug ID");

  const cli = (action, ...extras) => execFileSync(process.env.VOICE_DEBUG_PYTHON, ["-B", resolve(kit, "voice-kit"),
    "logs", action, "debuggable", "--folder", kitRoot, "--bridge-folder", bridgeState, ...extras], { timeout });
  // Populate both rotations with synthetic metadata so deletion must actually remove each path.
  for (const file of [logPath, kitLogPath]) {
    for (const suffix of [".2", ".1"]) {
      const row = JSON.stringify({ v: 1, session_id: debugId, event: "fixture_rotation", suffix });
      await writeFile(file + suffix, `${row}\n`, { mode: 0o600, flag: "wx" });
    }
  }
  const wanted = Buffer.concat(await Promise.all([joinedFamily(logPath), joinedFamily(kitLogPath)]));
  assert.ok(cli("show").equals(wanted), "the kit CLI showed both complete log families");
  const output = resolve(run, "exports/voice.jsonl");
  await mkdir(resolve(run, "exports"), { mode: 0o700 });
  cli("export", "--output", output);
  assert.ok((await readFile(output)).equals(wanted), "the kit CLI exported both complete log families");
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  cli("delete");
  await Promise.all([assertFamilyAbsent(logPath), assertFamilyAbsent(kitLogPath)]);
  assert.equal(cli("show").length, 0);
  console.log("PASS the real kit CLI showed, exported and erased both owner-only log families and their rotations");
}

async function setVoiceMode(page, name) {
  await page.locator(controls).getByRole("button", { name: "Voice input settings" }).click();
  await page.getByRole("button", { name, exact: true }).click();
  if (name === "Open mic") await page.getByRole("button", { name: "Switch to open mic", exact: true }).click();
}

async function assertClosedGateCall(page, debugId, previousCall, expectedArguments, outcome) {
  const call = await logEvent("tool_call", (entry) => entry.session_id === debugId
    && entry.call > previousCall && entry.name === "create_task");
  const sameCall = (entry) => entry.session_id === debugId && entry.call === call.call;
  // The exact call's result passes through the same writer queue. Check the
  // persisted fields before revocation can discard queued text.
  await logEvent("tool_result", (entry) => sameCall(entry) && entry.outcome === outcome && Number.isFinite(entry.duration_ms));
  const { events } = await jsonLines(logPath);
  const calledAt = events.findIndex((entry) => entry.event === "tool_call" && sameCall(entry));
  const gate = events.slice(0, calledAt).findLast((entry) => entry.event === "gate" && entry.session_id === debugId);
  const settledAt = events.findIndex((entry) => entry.event === "tool_result" && sameCall(entry));
  assert.equal(gate?.open, false, "the most recent gate was closed when the call arrived");
  assert.ok(settledAt > calledAt, "the call settled after it arrived");
  assert.deepEqual(events.filter((entry) => entry.event === "tool_arguments" && sameCall(entry)).map((entry) => entry.arguments),
    [expectedArguments], "the writer retained the expected argument fields for the exact post-Mute call");
  assert.equal(await page.locator(debug).isChecked(), true, "logging stayed on while the post-Mute call settled");
  return call;
}

async function pushToTalk(page) {
  await page.locator(debug).check();
  await start(page);
  const { debug_id: debugId } = await providerEvent("debuggable", 4, "negotiated");
  await logEvent("client", (entry) => entry.session_id === debugId && entry.mode === "ptt");
  const press = page.locator(controls).getByRole("button", { name: "Hold to talk", exact: true });
  await press.focus();
  await page.keyboard.down("Space");
  try {
    await providerEvent("debuggable", 4, "heard_speech");
  } finally {
    await page.keyboard.up("Space");
  }
  const closed = await providerEvent("debuggable", 4, "gate_closed");
  const responded = await providerEvent("debuggable", 4, "response_started_after_release");
  assert.ok(closed.samples > 0 && closed.at <= responded.at);
  const preview = page.locator(".voice-action-preview");
  await preview.getByText(pttTitle, { exact: true }).waitFor();
  await preview.getByText(pttBody, { exact: true }).waitFor();
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await providerEvent("debuggable", 4, "declined");
  await assertClosedGateCall(page, debugId, 0, { title: pttTitle, body: pttBody }, "declined");
  await page.locator(debug).uncheck();
  await page.locator(live).waitFor({ state: "detached" });
  await providerEvent("debuggable", 4, "closed");
  await logEvent("session_end", (entry) => entry.session_id === debugId && entry.reason === "revoked");
  console.log("PASS push-to-talk release preceded response start and kept the separate clean title and body");
  return debugId;
}

async function unsupported(page, debugId) {
  await turnOnVoice(page, deviceId, timeout, "speech-only");
  assert.equal(await page.locator(debug).isChecked(), false, "a new binding starts with no consent");
  await page.locator("#voice-agent-debug-service").filter({ hasText: "unavailable" }).waitFor();
  assert.equal(await page.locator("#voice-agent-debug-service-path").textContent(), "Unavailable");
  await ensureLocation(page);
  await page.locator(debug).check();
  await start(page);
  if (!kit) await setVoiceMode(page, "Open mic");
  assert.equal((await providerEvent("speech-only", 1, "negotiated")).debug_id, null);
  await providerEvent("speech-only", 1, "heard_speech");
  const started = await logEvent("provider_ready", (entry) => entry.session_id !== debugId && entry.service_debug === false);
  await logEvent("provider_ready", (entry) => entry.session_id === started.session_id && entry.service_debug === false);
  const renderedBeforeMute = await page.evaluate(() => window.__voiceFixtureRenderedBlocks);
  await page.locator(controls).getByRole("button", { name: "Mute microphone", exact: true }).click();
  await providerEvent("speech-only", 1, "gate_closed");
  await providerEvent("speech-only", 1, "speaking");
  await page.waitForFunction((before) => window.__voiceFixtureRenderedBlocks >= before + 2, renderedBeforeMute);
  await stop(page);
  await providerEvent("speech-only", 1, "closed");
  await logEvent("session_end", (entry) => entry.session_id === started.session_id && entry.reason === "stopped");
  console.log("PASS microphone and playback worked with bridge logging on and provider logging unavailable, and explicit Stop was recorded");
}

// Observe rendered provider blocks from the real playback worklet. Mute
// chimes use buffer sources and never pass through this port.
function observeVoicePlayback() {
  window.__voiceFixtureRenderedBlocks = 0;
  const NativeWorklet = globalThis.AudioWorkletNode;
  if (typeof NativeWorklet !== "function") return;
  globalThis.AudioWorkletNode = class extends NativeWorklet {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "build-voice-playback") return;
      this.port.addEventListener("message", ({ data }) => {
        if (data.kind === "rendered" && data.level > 0) {
          window.__voiceFixtureRenderedBlocks += data.spans.filter(({ complete }) => complete).length;
        }
      });
    }
  };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, env: await trustFixtureCA(),
  args: ["--disable-gpu", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${resolve(run, "microphone.wav")}`] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["microphone"], serviceWorkers: "block" });
  context.setDefaultTimeout(timeout);
  await context.route("**/*", (route) => [hostedOrigin, bridgeOrigin].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const localVoice = new URL(bridgeOrigin.replace("https:", "wss:"));
  await context.routeWebSocket((url) => url.origin !== localVoice.origin, (socket) => socket.close());
  await context.addInitScript(observeVoicePlayback);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const project = await seedProject();
  try {
    await connect(page);
    await offByDefault(page);
    const debugId = await optedIn(page, project);
    const pttId = kit ? null : await pushToTalk(page);
    await unsupported(page, debugId);
    await turnOnVoice(page, deviceId, timeout, "debuggable");
    assert.equal(await page.locator(debug).isChecked(), false, "the original grant remains revoked on returning to the service");
    const { raw, events } = await jsonLines(logPath);
    if (pttId) {
      assertRevokedBoundary(events, debugId);
      assertRevokedBoundary(events, pttId);
    }
    assertPrivateContents(raw);
    assert.equal((await stat(logDir)).mode & 0o777, 0o700);
    assert.equal((await stat(logPath)).mode & 0o777, 0o600);
    assert.deepEqual(errors, []);
    console.log("PASS owner-only records exclude raw lookup results and the credential marker");
  } finally {
    await project.close();
  }
} finally {
  await browser.close();
}
