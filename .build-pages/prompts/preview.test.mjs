// Run with PLAYWRIGHT_MODULE pointing at playwright-core and CHROMIUM_PATH
// pointing at Chromium. PROMPT_EVIDENCE optionally names an output directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const folder = fileURLToPath(new URL(".", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "prompt-preview-"));
const preview = join(scratch, "prompts.html");
const evidence = process.env.PROMPT_EVIDENCE;
const base = "agent-prompts/voice-dory";
const files = {
  [base + "/agent.json"]: { format: 1, name: "Voice: Parakeet and Dory", about: "The voice of Build." },
  [base + "/active.json"]: { format: 1, profile: "standard" },
  [base + "/profiles/standard.json"]: {
    format: 1, name: "Standard", about: "The default voice profile.",
    prompt: [{ id: "talk", title: "How to talk", text: "Answer in two short sentences." },
      { id: "tools", title: "Tool instructions", text: "Call a tool when needed." }],
    tools: [{ name: "search", arguments: "kind, status", description: "Find the requested item." }],
    examples: [{ user: "What is in progress?", agent: 'search("task", status="in progress")' }],
    notes: [{ id: "working", title: "While the user waits", text: "The user has waited {seconds} seconds." }],
  },
  [base + "/profiles/broken.json"]: "{ bad json",
};
const older = base + "/profiles/older.json";
files[older] = { ...structuredClone(files[base + "/profiles/standard.json"]), name: "Older", tools: [], notes: [] };
const other = "agent-prompts/voice-other";
files[other + "/agent.json"] = { format: 1, name: "Voice: Other", about: "" };
files[other + "/active.json"] = files[base + "/active.json"];
files[other + "/profiles/standard.json"] = files[base + "/profiles/standard.json"];

const asText = value => typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
const hash = value => createHash("sha256").update(asText(value)).digest("hex");
const seeds = Object.fromEntries(Object.entries(files).map(([path, value]) => [path, asText(value)]));
files[base + "/status.json"] = { format: 1, at: "2026-12-27T05:00:00Z",
  in_use: "standard", loaded: hash(files[base + "/profiles/standard.json"]), error: null, tokens: 85 };
seeds[base + "/status.json"] = asText(files[base + "/status.json"]);

function makePreview() {
  execFileSync("buildctl", ["--env", "dev", "pages", "preview", folder, "--out", preview]);
  const html = readFileSync(preview, "utf8")
    .replace('  save("notes/brief.md", "# Launch brief\\n");', marker => marker + `
      for (const [path, text] of Object.entries(${JSON.stringify(seeds)})) save(path, text);
      window.fixture = {
        read: path => files.get(path)?.text,
        write(path, text, notify = true) {
          save(path, text);
          if (notify) this.port.postMessage({ event: "file", value: path });
        },
        hold: false,
        theme(mode) {
          const themeTokens = mode === "dark"
            ? { bg: "#17171a", surface: "#212126", text: "#ececf0", muted: "#a0a0aa", border: "#35353c", accent: "#8fa8ff", "on-accent": "#14141a" }
            : { bg: "#ffffff", surface: "#f6f6f7", text: "#1b1b1f", muted: "#66666e", border: "#dedee3", accent: "#3355dd", "on-accent": "#ffffff" };
          this.port.postMessage({ event: "theme", value: { mode, tokens: themeTokens } });
        },
      };`)
    .replace("revision: String(++revision)", "revision: (hashes[text] ?? String(++revision))")
    .replace("  const files = new Map();", `  const files = new Map();
      const hashes = ${JSON.stringify(Object.fromEntries(Object.values(seeds).map(value => [value, hash(value)])))};`)
    .replace("    ports[0].onmessage = ({ data: { id, method, params } }) => {", `
      window.fixture.port = ports[0];
      ports[0].onmessage = async ({ data: { id, method, params } }) => {
        if (method === "files.write" && window.fixture.hold) {
          await new Promise(resolve => { window.fixture.release = resolve; });
        }`);
  assert.match(html, /window\.fixture\.port = ports/);
  writeFileSync(preview, html);
}

async function until(read, expected) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (Object.is(await read(), expected)) return;
    await setTimeout(40);
  }
  assert.deepEqual(await read(), expected);
}

const path = base + "/profiles/weekend.json";
const disk = (page, filename = path) => page.evaluate(path => JSON.parse(window.fixture.read(path)), filename);
const holdWrite = page => page.evaluate(() => { window.fixture.hold = true; });
const writing = page => page.waitForFunction(() => typeof window.fixture.release === "function");
const finishWrite = page => page.evaluate(() => {
  window.fixture.hold = false;
  window.fixture.release();
  delete window.fixture.release;
});

async function createClone(frame, { touch = false } = {}) {
  const clone = frame.getByRole("button", { name: "Clone to edit" });
  if (touch) await clone.tap();
  else await clone.press("Enter");
  await frame.getByRole("textbox", { name: "Profile name", exact: true }).fill("Weekend");
  await frame.getByRole("dialog").getByRole("button", { name: "Clone", exact: true }).click();
  try {
    await until(() => frame.getByLabel("Profile", { exact: true }).inputValue(), "weekend");
  } catch (error) {
    throw new Error(await frame.locator("#action-error").textContent() || error.message);
  }
}

async function editDuringSave(page, frame, editor) {
  await holdWrite(page);
  await editor.fill("Answer in two short sentences.");
  await editor.press("Home");
  await editor.press("a");
  await writing(page);
  const handle = await editor.elementHandle();
  const before = await editor.evaluate(node => [node.selectionStart, node.selectionEnd, scrollY]);
  await page.evaluate(() => window.fixture.theme("dark"));
  await editor.press("b");
  await finishWrite(page);
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.equal(await handle.evaluate(node => node.isConnected && node === document.activeElement), true);
  assert.deepEqual(await editor.evaluate(node => [node.selectionStart, node.selectionEnd, scrollY]),
    [before[0] + 1, before[1] + 1, before[2]]);
  assert.equal((await disk(page)).prompt[0].text, "abAnswer in two short sentences.");
}

async function switchesDuringSave(page, frame, editor) {
  const picker = frame.getByLabel("Profile", { exact: true });
  await holdWrite(page);
  await editor.fill("A sentence saved across the switch.");
  await writing(page);
  await picker.selectOption("standard");
  await finishWrite(page);
  await until(async () => (await disk(page)).prompt[0].text, "A sentence saved across the switch.");
  await picker.selectOption("weekend");
  await holdWrite(page);
  await editor.fill("Saved while viewing a different agent.");
  await writing(page);
  const agents = frame.getByLabel("Agent", { exact: true });
  await agents.selectOption("voice-other");
  await frame.getByText("Voice hasn’t loaded a profile yet.", { exact: true }).waitFor();
  await finishWrite(page);
  await until(async () => (await disk(page)).prompt[0].text, "Saved while viewing a different agent.");
  await agents.selectOption("voice-dory");
  await picker.selectOption("weekend");
}

async function conflict(page, frame, editor) {
  const external = await disk(page);
  external.prompt[0].text = "An external edit.";
  external.tools[0].description = "A second external change.";
  await page.evaluate(({ path, text }) => window.fixture.write(path, text, false), { path, text: asText(external) });
  await editor.fill("Keep my sentence.");
  await frame.getByRole("button", { name: "Keep my edits" }).waitFor();
  assert.equal(await editor.inputValue(), "Keep my sentence.");
  assert.equal((await disk(page)).prompt[0].text, "An external edit.");
  await frame.getByRole("button", { name: "Keep my edits" }).click();
  await until(async () => (await disk(page)).prompt[0].text, "Keep my sentence.");
  assert.equal((await disk(page)).tools[0].description, "A second external change.");
}

async function extendedFormat(page, frame) {
  const picker = frame.getByLabel("Profile", { exact: true });
  await picker.selectOption("older");
  const tool = frame.getByRole("textbox", { name: "search description", exact: true });
  const note = frame.getByRole("textbox", { name: "While the user waits", exact: true });
  assert.equal(await tool.inputValue(), "Find the requested item.");
  assert.equal(await note.inputValue(), "The user has waited {seconds} seconds.");
  assert.equal(await frame.getByText("From Standard", { exact: true }).count(), 3);
  await frame.getByText("No changes", { exact: true }).waitFor();
  assert.equal((await disk(page, older)).notes.length, 0);
  await note.fill("The user has waited.");
  await frame.getByText(/Missing from this note: \{seconds\}/).waitFor();
  await until(async () => (await disk(page, older)).notes[0]?.text, "The user has waited.");
  assert.equal((await disk(page, older)).tools.length, 0);
  const title = frame.getByRole("textbox", { name: "Tool instructions title", exact: true });
  await title.fill("When to use tools");
  await until(async () => (await disk(page, older)).prompt[1].title, "When to use tools");
  assert.equal((await disk(page, older)).prompt[1].id, "tools");

  const status = { ...files[base + "/status.json"], loaded: "a-different-installed-standard" };
  await page.evaluate(({ path, text }) => window.fixture.write(path, text), { path: base + "/status.json", text: asText(status) });
  await frame.getByText(/Voice last loaded Standard/).waitFor();
  assert.equal(await frame.locator("#next").isVisible(), false);
  status.error = "Missing {seconds} in the working note.";
  await page.evaluate(({ path, text }) => window.fixture.write(path, text), { path: base + "/status.json", text: asText(status) });
  await frame.getByText(/Missing \{seconds\}.*Voice is using Standard/).waitFor();
  assert.equal(await frame.locator("#next").isVisible(), false);
}

async function run(browser, width, theme) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 500,
    recordVideo: width === 390 && theme === "dark" && evidence ? { dir: scratch } : undefined });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.goto(pathToFileURL(preview).href + "#" + theme);
  const frame = page.frameLocator("iframe");
  const editor = frame.getByRole("textbox", { name: "How to talk", exact: true });
  const profile = frame.getByLabel("Profile", { exact: true });
  await editor.waitFor({ timeout: 5000 });
  await frame.locator("#examples").getByText(
    "Voice follows the style of these answers. To change how it talks, edit the example answers too.", { exact: true },
  ).waitFor();
  assert.equal(await editor.getAttribute("readonly"), "");
  await frame.getByText(/Voice last loaded Standard/).waitFor();
  await createClone(frame, { touch: width < 500 });
  assert.equal((await disk(page, base + "/active.json")).profile, "standard");
  await editDuringSave(page, frame, editor);
  assert.equal(await frame.getByText("Your changes start with the next conversation", { exact: true }).isVisible(), false);
  if (evidence && width !== 320) {
    await page.evaluate(theme => window.fixture.theme(theme), theme);
    await editor.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(evidence, `prompts-preview-${width}-${theme}.png`) });
  }
  await frame.getByRole("button", { name: "Show Standard’s text" }).first().click();
  await frame.getByText("Answer in two short sentences.", { exact: true }).last().waitFor();
  await frame.getByRole("button", { name: "Reset to Standard" }).first().click();
  await until(async () => (await disk(page)).prompt[0].text, "Answer in two short sentences.");
  await switchesDuringSave(page, frame, editor);
  await conflict(page, frame, editor);
  await profile.selectOption("broken");
  await frame.getByText(/Couldn’t read broken\.json/).waitFor();
  await profile.selectOption("weekend");
  await editor.fill("long text ".repeat(1200));
  await frame.getByText("Saved", { exact: true }).waitFor();
  assert.ok(await editor.evaluate(node => node.clientHeight > 300 && node.scrollHeight <= node.clientHeight + 2));
  assert.ok(await frame.locator("html").evaluate(node => node.scrollWidth <= node.clientWidth));
  await editor.fill("Keep my sentence.");
  await frame.getByRole("button", { name: "Use this profile" }).click();
  await until(async () => (await disk(page, base + "/active.json")).profile, "weekend");
  await frame.getByText("Your changes start with the next conversation", { exact: true }).waitFor();
  assert.equal(await frame.getByRole("button", { name: "Delete" }).isDisabled(), true);
  await profile.selectOption("standard");
  await frame.getByRole("button", { name: "Use this profile" }).click();
  await until(async () => (await disk(page, base + "/active.json")).profile, "standard");
  await profile.selectOption("weekend");
  await frame.getByRole("button", { name: "Rename" }).click();
  await frame.getByRole("textbox", { name: "Profile name", exact: true }).fill("Weekend voice");
  await frame.getByRole("dialog").getByRole("button", { name: "Rename", exact: true }).click();
  await until(async () => (await disk(page)).name, "Weekend voice");
  await frame.getByRole("button", { name: "Delete" }).click();
  await frame.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await until(async () => (await disk(page)).deleted, true);
  await until(() => profile.inputValue(), "standard");
  assert.equal(await profile.locator('option[value="weekend"]').count(), 0);
  await extendedFormat(page, frame);
  assert.deepEqual(errors, []);
  assert.equal(await frame.locator("button:visible, select:visible, input:visible").evaluateAll(nodes =>
    nodes.every(node => node.getBoundingClientRect().height >= 44)), true);
  const video = page.video();
  await page.close();
  if (video) await video.saveAs(join(evidence, "preview-sequence.webm"));
  console.log(`PASS ${width}px ${theme}`);
}

makePreview();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
  args: ["--no-sandbox"] });
try {
  for (const width of [390, 1280, 320]) {
    for (const theme of ["light", "dark"]) await run(browser, width, theme);
  }
} finally {
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
