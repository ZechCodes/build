// The agent name's limits (core/agentNameField.js) in a real browser, on each
// form that takes one: the inbox's New agent, the rail's new conversation and
// the project worker in the assignee picker. jsdom proves the rules; this
// proves the note stays on one line inside its form, the field keeps focus and
// caret while the note changes, and a paste is never cut.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  ...hostedLayoutModule, rail: "src/core/agentRail.js", inbox: "src/core/inboxCreate.js",
  picker: "src/core/trackerAssigneePicker.js", assignee: "src/core/trackerAssignee.js", theme: "src/core/theme.js",
};
const MODELS = { default_provider: "codex", providers: [{ id: "codex", label: "Codex", models: [], efforts: [] }] };
const TOO_LONG = "Prompt and tools polishing";
const PASTED = "a".repeat(25);

/** Each runs in the page and records every RPC in `window.__nameCalls`. */
const surfaces = {
  inbox: {
    open() {
      window.__layoutModules.inbox.openInboxCreate("agent", {
        projects: [{ id: "build", name: "Build", deviceId: "laptop", projectKey: "laptop/build" }],
        workspaces: [], devices: [{ id: "laptop", name: "Laptop" }], items: [], projectKey: "laptop/build",
      });
    },
    input: "[name=agent-label]",
  },
  rail: {
    open(models) {
      window.__layoutModules.rail.mountAgentRail(document.querySelector("#agent-rail"), {
        kind: "workspace", deviceId: "laptop", projectId: "build", workspaceId: "wire", entityId: "run-wire",
        projectAgent: { projectId: "build" }, addingAgent: true, hosted: true,
        call: async (method) => {
          window.__nameCalls.push(method);
          return method === "models.list" ? models : { items: [] };
        },
      });
    },
    input: "[data-new-agent-name]",
  },
  worker: {
    open() {
      const { assignableAgents, assigneeOptions } = window.__layoutModules.assignee;
      const projects = [{ id: "build", projectKey: "laptop/build", name: "Build", assignProjectAgent: true,
        projectRoster: { entity_id: "owner", agents: [] } }];
      window.__layoutModules.picker.openAssigneePicker({
        task: { id: "t1", number: 1, project_id: "build", title: "Fix the counter" }, current: "new_project_agent",
        options: assigneeOptions(assignableAgents({ projects, workspaces: [], items: [] }, "laptop/build")),
        callRpc: async (method) => { window.__nameCalls.push(method); return { task: {} }; },
      });
    },
    input: "#task-assign-worker",
  },
};

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(() => session?.close());

async function open(page, basePath, surface, theme) {
  await mountLayout(page, hostedShellHtml(), { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate((chosen) => {
    window.__nameCalls = [];
    window.__layoutModules.theme.applyTheme(chosen);
  }, theme);
  await page.evaluate(standHostedLayout);
  await page.evaluate(surface.open, MODELS);
  const input = page.locator(surface.input);
  await input.waitFor({ timeout: 5000 });
  await input.evaluate(atRest);
  return input;
}

/** Runs in the page: resolves once nothing around the field is still opening. */
const atRest = async (input) => {
  for (let node = input; node; node = node.parentElement) {
    await Promise.all(node.getAnimations().map((moving) => moving.finished.catch(() => {})));
  }
};

/** The name field's box and its note's, with whether anything spills. */
const measure = (input) => input.evaluate((node) => {
  const note = node.nextElementSibling;
  const box = (el) => { const { left, right, top, height } = el.getBoundingClientRect(); return { left, right, top, height }; };
  const [verdict, count] = [...note.children].map(box);
  return {
    field: box(node), note: box(note), verdict, count, text: note.innerText.replace(/\s+/g, " ").trim(),
    border: getComputedStyle(node).borderColor, ink: getComputedStyle(note).color,
    spills: note.scrollWidth > note.clientWidth, viewport: document.documentElement.clientWidth,
    pageSpills: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
});

function expectTidy({ field, note, verdict, count, spills, viewport, pageSpills }) {
  expect(spills || pageSpills).toBe(false);
  expect(note.top).toBeGreaterThanOrEqual(field.top + field.height);
  expect(note.left).toBeGreaterThanOrEqual(0);
  expect(note.right).toBeLessThanOrEqual(viewport);
  expect(Math.abs(note.left - field.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(note.right - field.right)).toBeLessThanOrEqual(1);
  expect(verdict.right).toBeLessThan(count.left);
  expect(verdict.top).toBeCloseTo(count.top, 0);
}

const isFocused = (input) => input.evaluate((node) => node === document.activeElement);

describe.each(Object.keys(surfaces))("the %s name field", (name) => {
  const surface = surfaces[name];

  it.each([[1280, "light"], [390, "dark"], [320, "light"]])("keeps its limits on one steady line at %ipx", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const input = await open(page, basePath, surface, theme);
      const empty = await measure(input);
      expect(empty.text).toBe("2–24 characters 0 of 24");
      expectTidy(empty);
      await captureLayout(page, `agent-name-${name}-${width}-empty.png`);

      await input.click();
      await page.keyboard.type(TOO_LONG);
      expect(await input.inputValue()).toBe(TOO_LONG);
      const refused = await measure(input);
      expect(refused.text).toBe("Too long. Use 2–24 characters. 26 of 24");
      expectTidy(refused);
      expect(refused.note.height).toBe(empty.note.height);
      expect(refused.field).toEqual(empty.field);
      expect(refused.ink).not.toBe(empty.ink);
      await expect.poll(async () => (await measure(input)).border).toBe(refused.ink);
      await captureLayout(page, `agent-name-${name}-${width}-refused.png`);
    }, { width, height: 800, hasTouch: width < 900 });
  }, 30_000);

  it("keeps focus and caret through an edit in the middle, and a paste whole", async () => {
    await session.withPage(async ({ page, basePath }) => {
      const input = await open(page, basePath, surface, "light");
      await input.focus();
      await page.keyboard.type("Prompt tool");
      for (let step = 0; step < 4; step += 1) await page.keyboard.press("ArrowLeft");
      await page.keyboard.type("& ");
      expect(await input.inputValue()).toBe("Prompt & tool");
      expect(await input.evaluate((node) => node.selectionStart)).toBe("Prompt & ".length);
      expect(await isFocused(input)).toBe(true);

      await input.fill(PASTED);
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Control+x");
      expect((await measure(input)).text).toBe("2–24 characters 0 of 24");
      await page.keyboard.press("Control+v");
      expect(await input.inputValue()).toBe(PASTED);
      expect((await measure(input)).text).toContain("25 of 24");
      await page.keyboard.press("Backspace");
      expect((await measure(input)).text).toBe("2–24 characters 24 of 24");
      expect(await isFocused(input)).toBe(true);
    });
  }, 30_000);
});

it("refuses Enter in the inbox form with focus still in the name", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const input = await open(page, basePath, surfaces.inbox, "light");
    await input.focus();
    await page.keyboard.type("a");
    await page.keyboard.press("Enter");
    expect(await isFocused(input)).toBe(true);
    expect((await measure(input)).text).toBe("Too short. Use 2–24 characters. 1 of 24");
    // A form that had gone on to create would be busy, and then say why it failed.
    expect(await page.locator(".inbox-create-agent").getAttribute("aria-busy")).toBe("false");
    expect(await page.locator(".inbox-create-error").isVisible()).toBe(false);
  });
}, 30_000);

it("returns from the assign button to a refused worker name without an RPC", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const input = await open(page, basePath, surfaces.worker, "light");
    await input.fill(PASTED);
    await page.locator("[data-assign-go]").focus();
    await page.keyboard.press("Enter");
    expect(await isFocused(input)).toBe(true);
    expect(await page.evaluate(() => window.__nameCalls)).toEqual([]);
  });
}, 30_000);

it("returns from the composer to a refused new-agent name, its message kept", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const input = await open(page, basePath, surfaces.rail, "light");
    await input.fill(PASTED);
    const message = page.locator(".thread-composer textarea");
    await message.fill("Check the base commit");
    await message.press("Control+Enter");
    await page.waitForFunction((selector) => document.querySelector(selector) === document.activeElement, surfaces.rail.input, { timeout: 5000 });
    expect(await message.inputValue()).toBe("Check the base commit");
    const calls = await page.evaluate(() => window.__nameCalls);
    expect(calls.filter((method) => /^(agent\.|thread\.post)/.test(method) && !/list|get/.test(method))).toEqual([]);
  });
}, 30_000);
