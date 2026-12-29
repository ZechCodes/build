// The production app and its HTTPS voice carrier, with a fresh browser account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBridgeHttp } from "../../desktop/src/bridge-http.mjs";
import { turnOnVoice } from "./voice-service.mjs";

const { chromium } = createRequire(resolve(process.cwd(), "spa/package.json"))("playwright-core");
const run = process.env.VOICE_DEBUG_RUN;
const fixture = JSON.parse(await readFile(resolve(run, "runtime.json"), "utf8"));
const { hostedOrigin, bridgeOrigin, deviceId, email, caFile } = fixture;
const appUrl = `${hostedOrigin}/app/`;
const logDir = resolve(run, "home/.local/state/build-dev/voice-logs");
const logPath = resolve(logDir, "voice.jsonl");
const projectName = "Disposable voice board";
const echo = "Juniper ledger echomarker";
const dictated = "Orchid hummingbird";
const secret = "X-API-Key: authcanaryibis";
const muted = "Muted lantern mutemarker";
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
  const seeded = await writer.request(owner, handle, "tasks_create", { project_id, title: echo });
  assert.equal(seeded.ok, true, "synthetic echo source was seeded");
  return {
    async titles() {
      const result = await writer.request(owner, handle, "tasks_list", { project_id });
      assert.equal(result.ok, true);
      return result.result.tasks.map(({ title }) => title).sort();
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
  return until(`${service} ${number} ${event}`, async () => {
    const { events } = await jsonLines(resolve(run, `${service}.jsonl`));
    assert.ok(!events.some((entry) => entry.event === "fixture_failed"), "the synthetic service completed its wire checks");
    return events.find((entry) => entry.event === event && entry.number === number);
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
  console.log("PASS a supported service forwarded microphone input with logging off and created no local log");
}

async function optedIn(page, project) {
  await page.locator(debug).check();
  await start(page);
  const { debug_id: debugId } = await providerEvent("debuggable", 2, "negotiated");
  assert.ok(debugId);
  await logEvent("provider_ready", (entry) => entry.session_id === debugId && entry.service_debug === true);
  await logEvent("client", (entry) => entry.session_id === debugId && typeof entry.app_version === "string" && entry.mode === "open");
  await providerEvent("debuggable", 2, "echo_source_returned");
  const preview = page.locator(".voice-action-preview");
  await preview.getByText(dictated, { exact: true }).waitFor();
  await preview.getByRole("button", { name: "Create task", exact: true }).click();
  await providerEvent("debuggable", 2, "filed");
  await preview.getByText(secret, { exact: true }).waitFor();
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await providerEvent("debuggable", 2, "declined");
  const words = await logEvent("tool_arguments", (entry) => entry.session_id === debugId && entry.arguments?.title === dictated);
  await logEvent("tool_call", (entry) => entry.session_id === debugId && entry.call === words.call && entry.name === "create_task");
  await logEvent("tool_result", (entry) => entry.session_id === debugId && entry.outcome === "filed" && Number.isFinite(entry.duration_ms));
  const credentialCall = (entry) => entry.session_id === debugId && entry.call === words.call + 1;
  await logEvent("tool_call", (entry) => credentialCall(entry) && entry.name === "create_task");
  await logEvent("tool_result", credentialCall);
  assert.ok(!(await jsonLines(logPath)).events.some((entry) => entry.event === "tool_arguments" && credentialCall(entry)));
  console.log("PASS an API-key header was excluded while the microphone gate was still open");
  for (const decision of ["asked", "approved", "declined"]) {
    await logEvent("permission", (entry) => entry.session_id === debugId && entry.decision === decision);
  }
  await page.locator(controls).getByRole("button", { name: "Mute microphone", exact: true }).click();
  await providerEvent("debuggable", 2, "gate_closed");
  const closedGate = await logEvent("gate", (entry) => entry.session_id === debugId && entry.open === false);
  await providerEvent("debuggable", 2, "muted_proposal_sent");
  await assertClosedGateCall(page, closedGate, words.call + 2);
  await providerEvent("debuggable", 2, "muted_result_received");
  console.log("PASS the late call settled after Chromium Mute with no persisted arguments while logging stayed on");
  await page.locator(debug).uncheck();
  await page.locator(live).waitFor({ state: "detached" });
  await providerEvent("debuggable", 2, "closed");
  await logEvent("session_end", (entry) => entry.session_id === debugId && entry.reason === "revoked");
  await optedOutAgain(page, debugId);
  assert.deepEqual(await project.titles(), [echo, dictated]);
  console.log("PASS the real Ask only filed the clicked task, the log retained its dictated title, and turning off stopped the session");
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
  const before = await readFile(logPath);
  assertRevokedBoundary((await jsonLines(logPath)).events, debugId);
  assert.equal(await page.locator(debug).isChecked(), false);
  await start(page);
  assert.equal((await providerEvent("debuggable", 3, "negotiated")).debug_id, null);
  await providerEvent("debuggable", 3, "heard_speech");
  await stop(page);
  await providerEvent("debuggable", 3, "closed");
  assert.ok((await readFile(logPath)).equals(before), "the log stayed byte-for-byte stable through an opted-out Start");
  console.log("PASS revocation was the session's final record, and the next opted-out Start left the log unchanged");
}

async function assertClosedGateCall(page, gate, call) {
  const sameCall = (entry) => entry.session_id === gate.session_id && entry.call === call;
  await logEvent("tool_call", (entry) => sameCall(entry) && entry.name === "create_task");
  // The exact call's result passes through the same writer queue. Check the
  // persisted argument exclusion before a gate change or Stop can discard it.
  await logEvent("tool_result", sameCall);
  const { events } = await jsonLines(logPath);
  const closedAt = events.findIndex((entry) => entry.event === "gate" && entry.session_id === gate.session_id && entry.at === gate.at);
  const calledAt = events.findIndex((entry) => entry.event === "tool_call" && sameCall(entry));
  const settledAt = events.findIndex((entry) => entry.event === "tool_result" && sameCall(entry));
  assert.ok(closedAt >= 0 && calledAt > closedAt && settledAt > calledAt, "the late call crossed the writer after the closed gate");
  assert.equal(events.some((entry) => entry.event === "tool_arguments" && sameCall(entry)), false);
  assert.equal(await page.locator(debug).isChecked(), true, "logging stayed on while the late call settled");
}

async function unsupported(page, debugId) {
  await turnOnVoice(page, deviceId, timeout, "speech-only");
  assert.equal(await page.locator(debug).isChecked(), false, "a new binding starts with no consent");
  await page.locator("#voice-agent-debug-service").filter({ hasText: "unavailable" }).waitFor();
  assert.equal(await page.locator("#voice-agent-debug-service-path").textContent(), "Unavailable");
  await ensureLocation(page);
  await page.locator(debug).check();
  await start(page);
  assert.equal((await providerEvent("speech-only", 1, "negotiated")).debug_id, null);
  await providerEvent("speech-only", 1, "heard_speech");
  const started = await logEvent("session_start", (entry) => entry.session_id !== debugId);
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
    await unsupported(page, debugId);
    await turnOnVoice(page, deviceId, timeout, "debuggable");
    assert.equal(await page.locator(debug).isChecked(), false, "the original grant remains revoked on returning to the service");
    const { raw, events } = await jsonLines(logPath);
    assertRevokedBoundary(events, debugId);
    for (const marker of ["echomarker", "authcanaryibis", "mutemarker"]) assert.ok(!raw.includes(marker), "an excluded marker did not reach disk");
    assert.equal((await stat(logDir)).mode & 0o777, 0o700);
    assert.equal((await stat(logPath)).mode & 0o777, 0o600);
    assert.deepEqual(errors, []);
    console.log("PASS owner-only records exclude tool-result, credential and muted markers");
  } finally {
    await project.close();
  }
} finally {
  await browser.close();
}
