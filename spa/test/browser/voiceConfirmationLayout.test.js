import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  dialogs: "src/core/voiceAgent/toolPreview.js", preferences: "src/core/voiceAgent/settings.js",
  reviews: "src/core/taskReviewVerdictConfirm.js", theme: "src/core/theme.js",
  voiceStyles: "src/styles/voice-agent.css",
};
const session = await useLayoutSession([], [Object.values(modules)]);
const recipient = {
  kind: "agent", name: "Project agent", qualified: "Project agent · Build · the-beast",
  target: { isProjectAgent: true, provider: "claude_adk", projectBadge: { key: "desktop:build", name: "Build" } },
};
const message = (text) => ({
  title: "Message an agent", target: recipient.qualified, recipient, message: text, confirmLabel: "Send message",
  warning: "The agent may start work right away.",
});

async function setup(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<button id="origin" class="sr-only">Voice</button>', { basePath });
  for (const weight of [400, 500, 600, 700]) {
    await page.addStyleTag({ url: basePath + "node_modules/@fontsource/inter/" + weight + ".css" });
  }
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async () => {
    const { preferences, dialogs } = window.__layoutModules;
    const account = { id: "voice-confirm", current: () => true };
    await preferences.saveVoiceSettings(account, { enabled: true });
    const { revision } = await preferences.readVoiceSettings(account);
    const life = { signal: new AbortController().signal, current: () => true, policyRevision: revision, waitForUser: (ask) => ask() };
    const { preview } = dialogs.createVoiceConfirmations(account);
    window.showPreview = (plan) => { window.answer = preview(plan, life); };
  });
}

const viewports = [[1280, 800], [768, 900], [320, 568]];
it("shows the recipient and exact message, with Cancel focused and Send message on the right", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await setup(page, basePath);
    await page.focus("#origin");
    await page.evaluate(plan => window.showPreview(plan), message("It's working."));
    await page.waitForSelector("[data-voice-cancel]:focus", { timeout: 3000 });
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(theme => window.__layoutModules.theme.applyTheme(theme), theme);
        await page.evaluate(() => document.fonts.ready);
        const cancel = await page.locator("[data-voice-cancel]").boundingBox();
        const send = await page.locator("[data-voice-choice]").boundingBox();
        const footer = await page.locator(".voice-action-preview .row").boundingBox();
        expect(send.x).toBeGreaterThan(cancel.x + cancel.width);
        expect(send.x + send.width).toBeCloseTo(footer.x + footer.width);
        expect(send.y).toBe(cancel.y);
        await captureLayout(page, `message-${width}-${theme}.png`);
      }
    }
    const dialog = page.getByRole("dialog");
    expect(await dialog.locator("[data-voice-choice]").innerText()).toBe("Send message");
    expect(await dialog.locator("[data-harness-icon=project]").count()).toBe(1);
    expect(await dialog.locator(".voice-action-text").textContent()).toBe("It's working.");
    expect(await dialog.innerText()).not.toContain("Model");
    await page.keyboard.press("Tab");
    expect(await page.locator("[data-voice-choice]:focus").count()).toBe(1);
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => window.answer)).toBe(false);
    expect(await page.locator("#origin:focus").count()).toBe(1);
  }, { deviceScaleFactor: 2 });
}, 30000);

async function checkScroll(page) {
  const dialog = page.getByRole("dialog");
  const body = dialog.locator(".confirm-preview-body");
  const footer = dialog.locator(".row");
  expect(await body.count()).toBe(1);
  const rect = await footer.boundingBox();
  const { width, height } = page.viewportSize();
  expect(rect.x).toBeGreaterThan(0);
  expect(rect.x + rect.width).toBeLessThan(width);
  expect(rect.y + rect.height).toBeLessThan(height);
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
  expect(await body.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight > node.clientHeight)).toBe(true);
  await body.focus();
  await page.keyboard.press("End");
  await expect.poll(() => body.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
  expect(await footer.boundingBox()).toEqual(rect);
}

it("keeps the buttons visible while reading to the end of a long message or verdict", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await setup(page, basePath);
    const text = "  Check <files> & retain spacing.\n".repeat(54) + "x".repeat(400) + "\nLast line";
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(theme => window.__layoutModules.theme.applyTheme(theme), theme);
        await page.evaluate(plan => window.showPreview(plan), message(text));
        await page.waitForSelector("[data-voice-cancel]:focus");
        expect(await page.locator(".voice-action-text").textContent()).toBe(text);
        if (width === 320) await captureLayout(page, `long-${theme}.png`);
        await checkScroll(page);
        await page.keyboard.press("Escape");
        expect(await page.evaluate(() => window.answer)).toBe(false);
      }
    }
    await page.evaluate(summary => {
      window.answer = window.__layoutModules.reviews.confirmReviewVerdict({
        verdict: "request_changes", revision: 2, target: "#12 Layout · Build · the-beast", summary, count: 1,
        pending: ["Keep the tabs."], signal: new AbortController().signal,
      });
    }, text);
    await page.waitForSelector("[data-confirm-cancel]:focus");
    await captureLayout(page, "verdict-320.png");
    await checkScroll(page);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => window.answer)).toEqual({ confirmed: false });
  });
}, 30000);

it("distinguishes same-named agents and returns the selected destination at 320px", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await setup(page, basePath);
    const choices = Array.from({ length: 8 }, (_, i) => ({
      kind: "agent", name: "Agent · A", qualified: "Agent · A · Build · Studio · " + "work".repeat(16) + i,
      target: { provider: "codex" },
    }));
    await page.evaluate(choices => window.showPreview({ title: "Choose what to open", choices }), choices);
    await page.waitForSelector("[data-voice-cancel]:focus");
    await checkScroll(page);
    await captureLayout(page, "agents-320.png");
    const last = page.locator("[data-voice-choice]").last();
    expect(await last.locator("[data-harness-icon=codex]").count()).toBe(1);
    expect(await last.innerText()).toContain(choices[7].qualified.slice(choices[7].name.length + 3));
    await last.click();
    expect(await page.evaluate(() => window.answer)).toEqual(choices[7]);
  }, { width: 320, height: 480 });
}, 30000);

it("separates the text to send from its context on a narrow phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await setup(page, basePath);
    for (const plan of [
      { title: "Create a task", target: "Build · the-beast", confirmLabel: "Create task",
        taskTitle: "Retry uploads", message: "Show progress during each retry." },
      { title: "Answer a request", target: "#12 Retry uploads · Build · the-beast", confirmLabel: "Send answer",
        question: "How many times should I retry?", answerLabel: "Selected · Three", message: "Retry up to three times." },
    ]) {
      await page.evaluate(plan => window.showPreview(plan), plan);
      await page.waitForSelector("[data-voice-cancel]:focus");
      const dialog = page.getByRole("dialog");
      expect(await dialog.locator(".voice-action-text").textContent()).toBe(plan.message);
      expect(await dialog.locator(".sub").first().textContent()).toBe(plan.target);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await captureLayout(page, plan.taskTitle ? "task-320.png" : "answer-320.png");
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => window.answer)).toBe(false);
    }
  }, { width: 320, height: 480 });
}, 30000);
