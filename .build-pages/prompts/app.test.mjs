// PROMPT_APP_ROOT is the Build checkout with installed SPA dependencies.
// SESSION_BRIDGE is the built bridge/examples/session_bridge fixture binary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

const root = process.env.PROMPT_APP_ROOT || fileURLToPath(new URL("../../", import.meta.url));
const fixture = process.env.SESSION_BRIDGE || join(root, "bridge/target/debug/examples/session_bridge");
const browserFixtures = join(root, "spa/test/browser");
const { openLayoutSession } = await import(join(browserFixtures, "layoutHarness.mjs"));
const { openProjectDashboard } = await import(join(browserFixtures, "projectActivitySeed.mjs"));
const { serveHtmlPreviewShell } = await import(join(browserFixtures, "htmlPreviewShellFixture.mjs"));
const { startLineProcess } = await import(join(root, "spa/test/lineProcess.js"));
const source = fileURLToPath(new URL(".", import.meta.url));
let bridge;
const evidence = process.env.PROMPT_EVIDENCE;

let sequence = 0;
let delayedWrite;
async function ask(op, request) {
  const id = String(++sequence);
  bridge.send({ id, op, ...request });
  const line = await bridge.next(item => item.id === id || item.frame?.id === id);
  const reply = line.reply || line.frame;
  if (!reply.ok) throw Object.assign(new Error(reply.error?.message || JSON.stringify(reply.error)), { code: reply.error?.code });
  return reply.result;
}
const direct = (method, params = {}) => ask("direct", { method, params });
const rpc = (method, params) => ask("call", { session: "page", method, params });
const saveJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const diskJson = path => JSON.parse(readFileSync(path, "utf8"));
const revision = path => createHash("sha256").update(readFileSync(path)).digest("hex");

async function waitFor(read, expected) {
  for (let count = 0; count < 100; count += 1) {
    if (Object.is(await read(), expected)) return;
    await setTimeout(50);
  }
  assert.equal(await read(), expected);
}

async function publishToFixture() {
  const ready = await bridge.next(line => line.ready);
  const { workspaces } = await direct("workspace.list");
  const workspace = workspaces.find(item => item.entity_id === ready.run_id);
  const checkout = workspace.directories[0].path;
  assert.ok(checkout.startsWith(join(tmpdir(), ".tmp")), "Never publish to a real project");
  const target = join(checkout, ".build-pages/prompts");
  mkdirSync(target, { recursive: true });
  const manifest = diskJson(join(source, "page.json"));
  for (const file of ["page.json", manifest.html, ...manifest.scripts, ...manifest.styles]) {
    cpSync(join(source, file), join(target, file));
  }
  cpSync(join(source, "../../agent-prompts"), join(checkout, "agent-prompts"), { recursive: true });
  const voice = join(checkout, "agent-prompts/voice-dory");
  const other = join(checkout, "agent-prompts/voice-other");
  cpSync(voice, other, { recursive: true });
  saveJson(join(other, "agent.json"), { format: 1, name: "Voice: Other", about: "Test agent" });
  writeFileSync(join(voice, "profiles/broken.json"), "{ broken");
  const result = await ask("tool", { entity_id: ready.run_id, agent_id: ready.agent_id,
    tool: "publish_page", arguments: { path: target } });
  const published = await direct("project.page", { project_id: ready.project_id, page_id: "prompts" });
  assert.equal(published.source?.workspace_id, workspace.workspace_id,
    JSON.stringify({ publishedKeys: Object.keys(published), result }).slice(0, 1800));
  bridge.send({ op: "open", session: "page" });
  await bridge.next(line => line.session === "page" && line.opened);
  return { workspace, project: ready.project_id, voice };
}

async function attach(page, basePath, fixture, theme) {
  const { workspace, project } = fixture;
  await page.exposeFunction("promptFixtureRpc", async (method, params = {}) => {
    if (method === "fs.write" && delayedWrite && params.path.endsWith("/weekend.json")) await delayedWrite;
    if (method === "fs.write" || method === "fs.createFile") {
      assert.equal(params.workspace_id, workspace.workspace_id, "File edits belong to the publishing workspace");
    }
    const result = await rpc(method, params.project_id === "project" ? { ...params, project_id: project } : params);
    if (method === "project.library") return { ...result, project_id: "project" };
    if (method === "workspace.list") {
      return { ...result, workspaces: result.workspaces.map(item => ({ ...item, project_id: "project" })) };
    }
    return result;
  });
  await openProjectDashboard(page, basePath, {
    theme, hash: "#/device/device/project/project/page/prompts",
    added: { contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js" },
    beforeApp: async () => {
      await serveHtmlPreviewShell(page);
      await page.evaluate(async workspace => {
        const { contexts, cache, events, support } = window.__layoutModules;
        await cache.writeCached({ deviceId: "device", entityId: "", kind: "workspaces" }, [
          { ...workspace, project_id: "project", deviceId: "device" },
        ]);
        const call = (method, params) => window.promptFixtureRpc(method, params);
        const context = contexts.adoptDeviceSession({ deviceId: "device", call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
        await events.greetBridge(call, {
          deviceId: "device",
          onGreeting: greeting => support.rememberDeviceMethodSupport("device", greeting.capabilities),
          install: selection => {
            const adapter = selection.create(call);
            contexts.adoptBridgeSelection(context, selection, adapter);
            return adapter;
          },
        });
      }, workspace);
    },
  });
  return page.frameLocator(".project-page-frame").frameLocator("iframe");
}

async function clone(frame, width) {
  const clone = frame.getByRole("button", { name: "Clone to edit" });
  if (width === 390) await clone.tap();
  else await clone.press("Enter");
  const name = frame.getByRole("textbox", { name: "Profile name" });
  await name.fill("Weekend");
  await name.press("Enter");
  await waitFor(() => frame.locator("#profile").inputValue(), "weekend");
}

async function typing(page, frame, editor, path, width, theme) {
  let release;
  delayedWrite = new Promise(resolve => { release = resolve; });
  const beforeText = await editor.inputValue();
  await editor.fill("Give me the short version.");
  await frame.getByText("Saving", { exact: true }).waitFor();
  const handle = await editor.elementHandle();
  await editor.press("End");
  await setTimeout(500);
  assert.equal(diskJson(path).prompt[1].text, beforeText);
  const position = await editor.evaluate(node => [node.selectionStart, scrollY]);
  const video = evidence && width === 1280 && theme === "dark" ? await page.context().newCDPSession(page) : null;
  const shots = [];
  if (video) {
    video.on("Page.screencastFrame", ({ data, sessionId }) => {
      shots.push(data);
      void video.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });
    await video.send("Page.startScreencast", { format: "jpeg", quality: 88, maxWidth: width, maxHeight: 844 });
  }
  try {
    await editor.pressSequentially(" Lead with the answer.", { delay: 50 });
    release();
    delayedWrite = null;
    await editor.pressSequentially(" Name the next step.", { delay: 70 });
    await frame.getByText("Saved", { exact: true }).waitFor();
    assert.equal(await handle.evaluate(node => node.isConnected && document.activeElement === node), true);
    const [cursor, scroll] = await editor.evaluate(node => [node.selectionStart, scrollY]);
    assert.equal(cursor, position[0] + " Lead with the answer. Name the next step.".length);
    assert.ok(Math.abs(scroll - position[1]) <= 1);
    assert.equal(diskJson(path).prompt[1].text, await editor.inputValue());
    await setTimeout(450);
  } finally {
    delayedWrite = null;
    release();
    if (video) {
      await video.send("Page.stopScreencast");
      const directory = join(evidence, "desktop-typing-frames");
      mkdirSync(directory, { recursive: true });
      for (const [index, data] of shots.entries()) writeFileSync(join(directory, `${index}.jpg`), Buffer.from(data, "base64"));
      await video.detach();
    }
  }
}

async function checkApp({ page, basePath }, fixture, width, theme) {
  const { voice } = fixture;
  const path = join(voice, "profiles/weekend.json");
  const active = join(voice, "active.json");
  const status = join(voice, "status.json");
  rmSync(path, { force: true });
  saveJson(active, { format: 1, profile: "standard" });
  saveJson(status, { format: 1, at: "2026-12-27T05:00:00Z", in_use: "standard", loaded: "installed-copy", error: null, tokens: 1200 });
  const frame = await attach(page, basePath, fixture, theme);
  const editor = frame.getByRole("textbox", { name: "How to talk", exact: true });
  await editor.waitFor();
  await clone(frame, width);
  await typing(page, frame, editor, path, width, theme);
  assert.equal(await frame.locator("#next").isVisible(), false);
  if (evidence) {
    await editor.evaluate(node => { node.blur(); scrollTo(0, 0); });
    await page.screenshot({ path: join(evidence, `prompts-app-${width}-${theme}.png`) });
  }
  await frame.getByRole("button", { name: "Show Standard’s text" }).first().click();
  await frame.getByRole("button", { name: "Reset to Standard" }).first().click();
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.equal(diskJson(path).prompt[1].text, diskJson(join(voice, "profiles/standard.json")).prompt[1].text);

  const updated = diskJson(path);
  updated.tools[0].description = "Edited from disk.";
  saveJson(path, updated);
  await editor.fill("A local draft.");
  await frame.getByRole("button", { name: "Keep my edits" }).click();
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.equal(diskJson(path).tools[0].description, "Edited from disk.");
  assert.equal(diskJson(path).prompt[1].text, "A local draft.");

  let release;
  delayedWrite = new Promise(resolve => { release = resolve; });
  await editor.fill("Save before switching.");
  await frame.getByText("Saving", { exact: true }).waitFor();
  await frame.locator("#agent").selectOption("voice-other");
  delayedWrite = null;
  release();
  await waitFor(() => diskJson(path).prompt[1].text, "Save before switching.");
  await frame.locator("#agent").selectOption("voice-dory");
  const picker = frame.locator("#profile");
  await picker.selectOption("broken");
  await frame.getByText(/Couldn’t read broken\.json/).waitFor();
  await picker.selectOption("weekend");
  await editor.fill("longunbrokenword".repeat(1300));
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.ok(await editor.evaluate(node => node.clientHeight > 300));
  assert.ok(await frame.locator("html").evaluate(node => node.scrollWidth <= node.clientWidth));
  await editor.fill("A clean closing line.");
  await frame.getByRole("button", { name: "Use this profile" }).click();
  await waitFor(() => diskJson(active).profile, "weekend");
  await frame.locator("#next").waitFor();
  saveJson(status, { format: 1, at: "2026-12-27T05:05:00Z", in_use: "weekend", loaded: revision(path), error: null, tokens: null });
  await frame.getByText(/Voice last loaded Weekend/).waitFor();
  await frame.locator("#next").waitFor({ state: "hidden" });
  assert.equal(await frame.getByRole("button", { name: "Delete" }).isDisabled(), true);
  await frame.getByRole("button", { name: "Rename" }).click();
  const name = frame.getByRole("textbox", { name: "Profile name" });
  await name.fill("Weekend voice");
  await name.press("Enter");
  await waitFor(() => diskJson(path).name, "Weekend voice");
  await picker.selectOption("standard");
  await frame.getByRole("button", { name: "Use this profile" }).click();
  await waitFor(() => diskJson(active).profile, "standard");
  await picker.selectOption("weekend");
  assert.equal(await frame.getByRole("button", { name: "Delete" }).isDisabled(), true);
  saveJson(status, { format: 1, at: "2026-12-27T05:10:00Z", in_use: "standard", loaded: "installed-copy", error: null, tokens: null });
  await frame.getByRole("button", { name: "Delete" }).click();
  await frame.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await waitFor(() => diskJson(path).deleted, true);
  assert.equal(await picker.locator('option[value="weekend"]').count(), 0);
  console.log(`PASS real app and test bridge ${width}px ${theme}; profile and active files verified on disk`);
}

let session;
try {
  // A temporary app snapshot may use dependencies installed in a checkout.
  const dependencies = ["spa/node_modules", "transport/js/node_modules"].map(path => realpathSync(join(root, path)));
  session = await openLayoutSession({ plugins: [{
    name: "prompt-fixture-dependencies",
    config: () => ({ server: { fs: { allow: dependencies } } }),
  }] });
  for (const width of [390, 1280]) {
    for (const theme of ["light", "dark"]) {
      bridge = startLineProcess(fixture, [], { onLine: line => Boolean(line.frame?.type || line.frame?.accepted) });
      try {
        const published = await publishToFixture();
        await session.withPage(browser => checkApp(browser, published, width, theme),
          { width, height: 844, hasTouch: width === 390 });
      } finally {
        await bridge.stop();
      }
    }
  }
} finally {
  await session?.close();
}
