import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const modules = {
  inbox: "src/core/inboxCreate.js",
  contexts: "src/core/deviceContexts.js", app: "src/appState.js", cache: "src/core/localCache.js", support: "src/core/environmentSupport.js",
  runtime: "src/core/writeOperationRuntime.js", wizard: "src/core/createWorkspaceWizard.js", theme: "src/core/theme.js",
};
const layout = await useLayoutSession([navigationAppShim], [Object.values(modules)]);

// Only the device is simulated. Drive the wizard, durable write cache,
// progress frames, and Open action the same way as an actual creation.
async function startProject(theme) {
  const { app, cache, support, runtime, wizard, theme: appearance } = window.__layoutModules;
  appearance.applyTheme(theme);
  const deviceId = "laptop";
  document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="9c5061cc-0adc-45d5-8277-931d89531c01">');
  app.App.devices = [{ id: deviceId, name: "Laptop" }];
  const seed = (kind, value) => cache.writeCached({ kind, entityId: "", deviceId }, value);
  await support.rememberEnvironmentSupport(deviceId, {
    environments: { list: true, create: true, createProject: true, projectOnly: true, addedSources: true },
  });
  const names = ["Web app", "Design system", "Mobile app", "Build", "Docs", "Payments", "Storefront", "Analytics",
    "Account", "Notifications", "Search", "Inventory", "Marketing", "Desktop", "Dev tools", "Support", "Settings"];
  const now = Date.now();
  await seed("environments", names.map((name, index) => ({
    name, last_activity_ms: now - index, environment_id: "env-" + index, sources: [{ path: "/code/" + name.toLowerCase().replace(" ", "-") }],
    project_ids: index ? [] : ["release"],
  })));
  const provider = "codex_app_server";
  const efforts = ["low", "medium", "high"];
  await seed("models", { default_provider: provider, providers: [
    { id: provider, installed: true, efforts, models: ["Astra", "Sol", "Terra", "Luna", ...Array.from({ length: 25 }, (_, i) => "Model " + (i + 1))].map(name => ({
      id: "gpt-6-" + name.toLowerCase(), label: "GPT-6 " + name, supports_effort: true, efforts,
    })) },
    { id: "claude_adk", installed: true, models: [{ id: "sonnet", label: "Sonnet" }] },
    { id: "pi", installed: true, models: [] },
  ] });
  await seed("settings", { project_agent: { provider, model: "gpt-6-astra", effort: "high" } });
  const greeting = { bridge_epoch: "epoch", journal_incarnation: "journal",
    capabilities: ["bridge.epoch", "environments", "project_only_creation"], ack_confirm_methods: ["environment.create_project"] };
  const service = runtime.deviceWriteOperations(deviceId);
  const callRaw = async (method, params, options) => {
    if (method.startsWith("writes.")) return { journal_incarnation: "journal", operations: [] };
    const operation_id = options.write.operation_id;
    window.creationRequest = { method, params, operation_id };
    return { ok: true, bridge_epoch: "epoch", write: { phase: "ack", revision: 1, state: "accepted", operation_id } };
  };
  await service.bind({ session: { callRaw }, greeting, active: () => true });
  window.publishCreation = frame => service.handleFrame({ bridge_epoch: "epoch", operation_id: window.creationRequest.operation_id, ...frame });
  window.__layoutModules.contexts.adoptDeviceSession({
    deviceId, close() {}, peer() {}, onCarrier() {}, onPush() {},
    async call(method) {
      if (method !== "fs.list") throw new Error(method);
      return { path: "/code", parent: "/", entries: [{ path: "/code/design-system", name: "design-system", is_git: true }] };
    },
  });
  await wizard.openCreateWorkspaceWizard({ projectOnly: true, navigate: route => { window.opened = route; } }).ready;
}

for (const width of [1280, 390, 320]) for (const theme of ["light", "dark"]) {
  it(`creates and opens a project with a silent coordinator at ${width}px in ${theme}`, async () => {
    await layout.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountLayout(page, '<main id="root"></main>', { basePath });
      await loadBrowserModules(page, modules, basePath);
      await page.evaluate(startProject, theme);
      expect(await page.locator("#create-project-environment").inputValue()).toBe("laptop/env-0");
      await checkProjectForm(page, width, theme);
      await page.locator("#create-work-input").fill("Spring release");
      const trigger = page.locator("[data-project-agent-picker] [aria-expanded]");
      expect(await trigger.textContent()).toContain("GPT-6 Astra · high");
      expect(await page.getByRole("dialog").textContent()).not.toMatch(/workspace|Creates a new task board/i);
      await trigger.focus();
      await captureLayout(page, `project-form-${width}-${theme}.png`);
      await trigger.click();
      const rows = page.locator("[data-agent-picker-model], [data-agent-picker-provider]");
      await rows.first().waitFor();
      await captureLayout(page, `project-picker-${width}-${theme}.png`);
      if (width === 390) {
        const effort = page.locator(".project-agent-picker-effort select");
        await effort.click();
        await page.keyboard.press("Escape");
        expect(await trigger.getAttribute("aria-expanded")).toBe("true");
        expect(await effort.evaluate(row => row.matches(":open"))).toBe(false);
      }
      expect(await rows.evaluateAll(buttons => buttons.flatMap(button => {
        const r = button.getBoundingClientRect();
        return r.height >= 44 && r.width >= 44 && r.left >= 0 && r.right <= innerWidth
          ? [] : [{ name: button.textContent, width: r.width, height: r.height, left: r.left, right: r.right }];
      }))).toEqual([]);
      await page.keyboard.press("Escape");
      expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      await checkLongList(page, trigger);
      await page.getByRole("button", { name: "Create project", exact: true }).click();
      await page.locator('[data-progress-step="agent"]').waitFor();
      await page.waitForFunction(() => window.creationRequest);
      expect(await page.evaluate(() => window.creationRequest.params)).toEqual({
        environment_id: "env-0", name: "Spring release",
        project_agent: { provider: "codex_app_server", model: "gpt-6-astra", effort: "high" },
      });
      await page.evaluate(() => window.publishCreation({ type: "writes.progress", progress: [
        { step: "project", state: "done" }, { step: "agent", state: "running" },
      ] }));
      await page.locator('[data-progress-step="agent"][data-state="running"]').waitFor();
      expect(await page.getByRole("dialog").textContent()).not.toMatch(/workspace|Creates a new task board/i);
      await captureLayout(page, `project-progress-${width}-${theme}.png`);
      await page.evaluate(() => window.publishCreation({ type: "writes.confirmed", revision: 2, state: "succeeded",
        result: { project: { project_id: "spring", name: "Spring release", environment_id: "env-0" },
          conversation: { project_id: "spring", entity_id: "owner", run_id: "owner", pinned_agent_id: "pin",
            agents: [{ id: "pin", conversation_id: "chat", project_role: "coordinator", provider: "codex_app_server" }] } },
      }));
      await page.waitForFunction(() => window.opened);
      expect(await page.evaluate(() => window.opened)).toEqual({ name: "project", projectId: "spring", deviceId: "laptop", agent: "pin" });
      await page.evaluate(() => window.__layoutModules.runtime.resetWriteOperationRuntime());
    }, { width, height: width === 320 ? 680 : 800, hasTouch: width <= 390 });
  }, 30000);
}

async function checkPickerSelection(page) {
  for (const column of ["provider", "model"]) {
    const selected = page.locator(`[data-agent-picker-${column}][aria-pressed="true"]`);
    const style = await selected.evaluate(button => {
      const { boxShadow, backgroundColor, fontWeight } = getComputedStyle(button);
      return { boxShadow, backgroundColor, fontWeight };
    });
    expect.soft(style.boxShadow, column).toBe("none");
    expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(style.fontWeight).toBe("600");
  }
  expect(await page.locator(".project-agent-picker button:focus-visible").evaluate(button =>
    parseFloat(getComputedStyle(button).outlineWidth))).toBeGreaterThan(0);
}

async function checkLongList(page, trigger) {
  await trigger.press("Enter");
  await checkPickerSelection(page);
  const models = page.locator("[data-agent-picker-model]");
  const provider = page.locator("[data-agent-picker-provider]").first();
  const effort = page.locator(".project-agent-picker-effort");
  const target = await effort.locator("select").boundingBox();
  expect(target.height).toBeGreaterThanOrEqual(44);
  expect(target.width).toBeGreaterThanOrEqual(44);
  const positions = async () => [await provider.boundingBox(), await effort.boundingBox()];
  const initial = await positions();
  await models.last().scrollIntoViewIfNeeded();
  expect(await positions()).toEqual(initial);
  await models.last().click();
  expect(await trigger.getAttribute("aria-expanded")).toBe("true");
  await page.keyboard.press("Escape");
  expect(await trigger.textContent()).toContain("Model 25");
  await trigger.click();
  expect(await models.last().evaluate(button => {
    const row = button.getBoundingClientRect();
    const column = button.parentElement.getBoundingClientRect();
    return row.top >= column.top - 1 && row.bottom <= column.bottom + 1;
  })).toBe(true);
  await page.locator('[data-agent-picker-model="gpt-6-astra"]').click();
  await effort.locator("select").selectOption("high");
  // On short screens the picker opens upward, over the name field.
  const popup = await page.locator(".project-agent-picker-popup").boundingBox();
  if (popup.y < (await trigger.boundingBox()).y) await trigger.click();
  else await page.locator("#create-work-input").click();
  expect(await trigger.getAttribute("aria-expanded")).toBe("false");
  expect(await trigger.textContent()).toContain("GPT-6 Astra · high");
}

async function checkProjectForm(page, width, theme) {
  const menu = page.locator("#create-project-environment");
  await captureLayout(page, `project-open-${width}-${theme}.png`);
  expect(await menu.locator("option").count()).toBe(18);
  await menu.click();
  const create = menu.locator('option[value="new"]');
  expect(await create.evaluate(option => {
    const rect = option.getBoundingClientRect();
    return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight && getComputedStyle(option).position === "sticky";
  })).toBe(true);
  await captureLayout(page, `project-menu-${width}-${theme}.png`);
  await page.keyboard.press("Escape");
  const add = page.getByRole("button", { name: "Add folder", exact: true });
  await add.click();
  await page.locator(".wizard-folder-browser #bcancel").click();
  await page.locator(".wizard-folder-browser").waitFor({ state: "detached" });
  expect(await page.locator("[data-folder-remove]").count()).toBe(0);
  expect(await add.evaluate(button => button === document.activeElement)).toBe(true);
  await add.click();
  await page.locator(".wizard-folder-browser .use").first().click();
  await page.locator(".wizard-folder-browser").waitFor({ state: "detached" });
  expect(await page.locator("[data-folder-name]").inputValue()).toBe("design-system");
  expect(await page.getByRole("dialog").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await checkMatchingFields(page);
  await captureLayout(page, `project-folder-${width}-${theme}.png`);
  await page.locator("[data-folder-remove]").click();
}

async function checkMatchingFields(page) {
  const { environment, agent, name, folder, branch } = await page.evaluate(() => {
    const field = (selector, pseudo) => {
      const element = document.querySelector(selector);
      const { fontSize, height } = getComputedStyle(element);
      const { backgroundImage } = getComputedStyle(element, pseudo);
      return { fontSize, height, backgroundImage };
    };
    const label = selector => {
      const element = document.querySelector(selector);
      const { fontSize, fontWeight, color } = getComputedStyle(element);
      const optional = element.querySelector(".sub");
      return { fontSize, fontWeight, color, optional: optional && getComputedStyle(optional).color };
    };
    return {
      environment: field("#create-project-environment", "::picker-icon"),
      agent: field(".project-agent-picker-trigger"),
      name: label('label[for="create-work-input"]'),
      folder: label('label[for="create-folder-label-0"]'),
      branch: label('label[for="create-folder-branch-0"]'),
    };
  });
  expect.soft(agent).toEqual(environment);
  expect.soft(folder).toEqual({ ...name, optional: null });
  expect.soft(branch).toEqual(name);
  const card = page.locator("[data-folder-drafts] > :first-child");
  const title = card.getByText("Folder 1 · shared with Design system", { exact: true });
  const path = card.getByText("/code/design-system", { exact: true });
  const center = async locator => {
    const { y, height } = await locator.boundingBox();
    return y + height / 2;
  };
  expect((await title.boundingBox()).y).toBeGreaterThan((await card.boundingBox()).y);
  expect(Math.abs(await center(title) - await center(card.locator("[data-folder-remove]")))).toBeLessThan(2);
  expect(Math.abs(await center(path) - await center(card.locator("[data-folder-choose]")))).toBeLessThan(2);
}

for (const width of [320, 390, 820, 1440]) for (const theme of ["light", "dark"]) {
  it(`fits New project to its fields and keeps actions visible at ${width}px in ${theme}`, async () => {
    const phone = width <= 520;
    await layout.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      // A visible phone bar reserves space for both the controls and the keyboard.
      const bar = phone ? '<div id="phone-bottom-bar"></div>' : "";
      await mountLayout(page, `<main id="root" style="flex:1"></main>${bar}`, { basePath });
      await loadBrowserModules(page, modules, basePath);
      await page.evaluate(startProject, theme);
      const dialog = page.getByRole("dialog");
      const folder = page.getByRole("button", { name: "Add folder", exact: true });
      const repo = page.getByRole("button", { name: "Add repository", exact: true });
      const initial = await dialog.boundingBox();
      await checkPinnedActions(page, false);
      const left = await folder.boundingBox();
      const right = await repo.boundingBox();
      expect(left.y).toBe(right.y);
      expect(left.x + left.width).toBeLessThan(right.x);
      expect(right.x + right.width).toBeLessThanOrEqual(initial.x + initial.width);
      await repo.click();
      expect((await dialog.boundingBox()).height).toBeGreaterThan(initial.height);
      await repo.click();
      await repo.click();
      if (phone) {
        await page.evaluate(() => document.body.style.setProperty("--phone-keyboard-inset", "440px"));
        // Even with reduced motion, the keyboard inset takes a frame to settle.
        await page.waitForFunction(() => document.querySelector("#create-scrim").getBoundingClientRect().bottom <= innerHeight - 440);
      } else await page.setViewportSize({ width, height: 360 });
      await checkPinnedActions(page, true);
    }, { width, height: 844, hasTouch: phone });
  }, 30000);
}

async function checkPinnedActions(page, shouldScroll) {
  const fields = page.locator("[data-create-scroll]");
  const actions = page.locator("[data-create-cancel], [data-create-go]");
  const positions = () => actions.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().bottom));
  const { bottom, limit, padding } = await page.getByRole("dialog").evaluate(dialog => ({
    bottom: dialog.getBoundingClientRect().bottom,
    limit: document.querySelector("#phone-bottom-bar")?.getBoundingClientRect().top ?? innerHeight,
    padding: parseFloat(getComputedStyle(dialog).paddingRight),
  }));
  expect(bottom).toBeLessThanOrEqual(limit);
  await fields.evaluate(el => { el.scrollTop = 0; });
  const before = await positions();
  expect(before).toHaveLength(2);
  for (const y of before) expect(Math.abs(bottom - padding - y)).toBeLessThan(2);
  await fields.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await fields.evaluate(el => el.scrollTop > 0)).toBe(shouldScroll);
  expect(await positions()).toEqual(before);
}

async function openCreateWindow(page, basePath, kind, phone) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (phone) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
  }
  const bar = phone ? '<div id="phone-bottom-bar"></div>' : "";
  await mountLayout(page, `<main id="root" style="flex:1"></main>${bar}`, { basePath });
  await loadBrowserModules(page, modules, basePath);
  if (kind === "project") await page.evaluate(startProject, "light");
  else await page.evaluate(async kind => {
    await window.__layoutModules.inbox.openInboxCreate(kind, {
      projects: [{ id: "build", name: "Build", deviceId: "laptop", projectKey: "laptop/build" }],
      projectKey: "laptop/build", devices: [{ id: "laptop", name: "Laptop" }], workspaces: [], items: [],
    }).ready;
  }, kind);
  await page.locator(".inbox-create-row, .task-compose-row, .create-workspace-bottom .create-row").waitFor();
  // Mounting the action row removes the dialog's bottom padding over a frame, even with reduced motion.
  await page.waitForFunction(() => !document.querySelector(".modal").getAnimations()
    .some(animation => animation.transitionProperty === "padding-bottom"));
}

function measureFooter(dialog) {
  const row = dialog.querySelector(".inbox-create-row, .task-compose-row, .create-workspace-bottom .create-row");
  const box = dialog.getBoundingClientRect();
  const [cancel, create] = [...row.querySelectorAll("button")].map(button => button.getBoundingClientRect());
  return {
    below: [cancel, create].map(rect => Math.round(box.bottom - rect.bottom)),
    side: Math.round(box.right - create.right),
    top: box.top, bottom: box.bottom,
    limit: document.querySelector("#phone-bottom-bar")?.getBoundingClientRect().top ?? visualViewport.height,
  };
}

async function showKeyboard(page, phone) {
  if (phone) {
    await page.evaluate(() => document.body.style.setProperty("--phone-keyboard-inset", "430px"));
  } else {
    // On a tablet the keyboard can leave the layout viewport unchanged.
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, "height", { value: 390 });
      visualViewport.dispatchEvent(new Event("resize"));
    });
  }
  // Even reduced motion leaves a frame between the resize and the new inset.
  await page.waitForFunction(() => {
    const limit = document.querySelector("#phone-bottom-bar")?.getBoundingClientRect().top ?? visualViewport.height;
    return document.querySelector(".modal-scrim").getBoundingClientRect().bottom <= limit && limit <= 390;
  });
}

for (const width of [1280, 1024, 768, 390, 320]) {
  it(`aligns New agent, task and project footers at ${width}px`, async () => {
    const phone = width <= 520;
    const gaps = [];
    for (const kind of ["agent", "task", "project"]) {
      await layout.withPage(async ({ page, basePath }) => {
        page.setDefaultTimeout(5000);
        await openCreateWindow(page, basePath, kind, phone);
        const dialog = page.getByRole("dialog");
        for (const theme of ["light", "dark"]) {
          await page.evaluate(theme => window.__layoutModules.theme.applyTheme(theme), theme);
          await captureLayout(page, `create-${kind}-${width}-${theme}.png`);
        }
        const gap = await dialog.evaluate(measureFooter);
        if (phone) expect(gap.limit).toBe(844 - 45 - 34);
        expect(gap.top).toBeGreaterThan(0);
        expect(gap.bottom).toBeLessThan(gap.limit);
        gaps.push([...gap.below, gap.side]);
        if (width <= 1024) {
          await showKeyboard(page, phone);
          const raised = await dialog.evaluate(measureFooter);
          expect(raised.top).toBeGreaterThanOrEqual(0);
          expect(raised.bottom).toBeLessThanOrEqual(raised.limit);
          expect(raised.below).toEqual(gap.below);
          await captureLayout(page, `keyboard-${kind}-${width}.png`);
        }
      }, { width, height: 844, hasTouch: width <= 1024 });
    }
    const edge = phone ? 17 : 21; // Side padding plus the dialog border.
    expect(gaps).toEqual(Array(3).fill([edge, edge, edge]));
  }, 30000);
}
