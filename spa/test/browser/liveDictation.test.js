// A real recorder and a tone, with just the device's recognition scripted.
// No microphone permission, device, bridge or external service is needed.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { task as wireTask } from "../trackerWireFixture.js";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";
import { asked, DEVICE, MACHINE_MODULES, overflow, SETTINGS, settledStyles, standUp } from "./transcribingMachine.mjs";

const MODULES = {
  ...MACHINE_MODULES, composer: "src/core/composer.js", thread: "src/core/thread.js",
  tracker: "src/core/trackerCache.js", form: "src/core/taskComposer.js",
  chat: "src/core/taskChat.js", page: "src/core/trackerTaskPage.js",
};
const browser = await useLayoutSession([], [Object.values(MODULES)]);

const first = { settled: "It fails on mobile.", partial: "Try a smaller window", done: false };
const final = { settled: "It fails on mobile. Try a narrower window.", partial: "", done: true };
const hear = (page, words) => page.evaluate((next) => { window.__machine.words = next; }, words);

async function mount(page, basePath, surface) {
  page.setDefaultTimeout(8_000);
  await mountLayout(page, '<div id="tabbody"><main id="host"></main></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/chat.css");
      body { display:block; } #tabbody { height:100vh; display:flex; align-items:flex-end; }
      #host { width:100%; min-width:0; max-width:760px; margin:0 auto; padding:12px; box-sizing:border-box; }
      #host.task-surface { height:100%; overflow:auto; }`,
  });
  await loadBrowserModules(page, MODULES, basePath);
  await page.evaluate(useToneForMicrophone);
  await standUp(page, { ...SETTINGS, mode: "always", transcriber: "built_in" }, { live: true });
  await hear(page, first);
  await page.evaluate(async ({ surface, deviceId, task }) => {
    const { composer, thread, tracker, form, chat, page } = window.__layoutModules;
    const host = document.querySelector("#host");
    window.__sent = [];
    const scope = {
      deviceId, projectId: task.project_id, taskId: task.id, projectKey: `${deviceId}|${task.project_id}`,
      callRpc(method) {
        if (["tasks.comment", "tasks.create", "tasks.attach"].includes(method)) window.__sent.push(method);
        return new Promise(() => {});
      },
      feed: () => ({ projects: [], workspaces: [], items: [] }),
    };
    const catalog = { providers: [] };
    if (surface === "agent") {
      host.classList.add("rail-composer");
      const ids = { input: "message", send: "send", hint: "hint" };
      host.innerHTML = composer.composerHtml({
        inputId: ids.input, sendId: ids.send, hintId: ids.hint, placeholder: "Message",
        attachable: true, voice: true, glassy: true, modelMenu: true,
      });
      const modelMenu = composer.mountComposerModelMenu(host, { ids });
      modelMenu.set({ providers: [{ id: "claude", models: [{ id: "opus", label: "Opus" }] }] }, "claude", { model: "opus" });
      thread.wireThreadComposer(host, {
        ids,
        readDraft: () => "", writeDraft: (value) => { window.__draft = value; },
        onSubmit: () => window.__sent.push("submit"),
        upload: () => window.__sent.push("upload"),
        voice: { key: "agent-chat", deviceId, availability: () => ({ enabled: true }) },
      });
    } else if (surface === "form") {
      form.openTaskComposer(host, { ...scope, projectName: "Build", catalog, options: [], columns: null });
    } else {
      host.classList.add("task-surface");
      await tracker.writeTasksRecord(deviceId, task.project_id, { tasks: [task], columns: [] });
      await tracker.writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
      if (surface === "chat") chat.mountTaskChat(host, { ...scope, header: "single", backLabel: "Inbox" });
      else page.mountTaskPage(host, { ...scope, catalog: () => catalog, refreshCatalog: async () => catalog, navigate() {} });
    }
    await window.__greet();
  }, { surface, deviceId: DEVICE, task: wireTask({ status: "in_progress" }) });
  await page.locator('.composer-mic[title^="Dictate"]').waitFor();
}

async function capture(page, state) {
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
    await settledStyles(page);
    await page.locator("#host").screenshot({ path: join(directory, `dictation-${page.viewportSize().width}-${theme}-${state}.png`) });
  }
}

const at = (width) => ({ width, height: width < 500 ? 640 : 820, hasTouch: width < 1000 });
it.each([320, 1280])("hears speech after the draft without submitting it at %i px", async width => {
  await browser.withPage(async ({ page, basePath }) => {
    const reducedMotion = width === 320;
    await page.emulateMedia({ reducedMotion: reducedMotion ? "reduce" : "no-preference" });
    await mount(page, basePath, "agent");
    const field = page.locator("#message");
    const mic = page.locator(".composer-mic");
    const preview = page.locator(".dictation-preview");
    await field.fill("Please review this.");
    await capture(page, "idle");
    await mic.click();
    await preview.getByText(first.partial).waitFor();
    expect(await mic.getAttribute("aria-label")).toBe("Stop dictation");
    expect(await page.locator(".composer-voice").isVisible()).toBe(false);
    expect(await page.locator("#send").isDisabled()).toBe(true);
    expect(await overflow(page, ".composer")).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => window.__draft)).toBe("Please review this.");
    expect(await preview.textContent()).toBe(`Please review this. ${first.settled} ${first.partial}`);
    await capture(page, "listening");
    // Only one copy of the draft should be visible as editing takes over.
    await field.blur();
    const transparent = "rgba(0, 0, 0, 0)";
    expect(await field.evaluate(input => getComputedStyle(input).color)).toBe(transparent);
    expect(await field.evaluate(input => getComputedStyle(input, "::placeholder").color)).toBe(transparent);
    expect(await preview.locator("span").first().isVisible()).toBe(true);
    await field.focus();
    await settledStyles(page);
    expect(await field.evaluate(input => getComputedStyle(input).color)).not.toBe(transparent);
    expect(await preview.locator("span").first().isVisible()).toBe(false);
    await field.evaluate((input) => input.setSelectionRange(7, 13));
    await page.keyboard.insertText("check");
    await page.keyboard.press("Control+Enter");
    await field.evaluate((input) => input.setSelectionRange(1, 3, "backward"));
    await hear(page, { ...first, partial: "Try a narrower window" });
    await preview.getByText("Try a narrower window").waitFor();
    expect(await field.inputValue()).toBe("Please check this.");
    await mic.click();
    await page.locator('.composer-mic[aria-label="Finishing dictation"]').waitFor();
    expect(await mic.evaluate(button => getComputedStyle(button).opacity)).toBe("1");
    expect(await page.locator("#send").isDisabled()).toBe(true);
    await capture(page, "settling");
    await hear(page, final);
    await page.waitForFunction(() => document.querySelector("#message").value.endsWith("window."));
    expect(await field.inputValue()).toBe(`Please check this. ${final.settled}`);
    expect(await field.evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual([1, 3]);
    expect(await preview.count()).toBe(0);
    expect(await page.locator("#send").isEnabled()).toBe(true);
    expect(await asked(page, "transcription.start")).toEqual([]);
    expect(await page.evaluate(() => window.__sent)).toEqual([]);
    await capture(page, "stopped");
  }, at(width));
}, 60_000);

it.each([["chat", 390], ["page", 768], ["form", 320]])("dictates in the %s and keeps long speech in view", async (surface, width) => {
  await browser.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, surface);
    const field = page.locator(".composer > textarea");
    await field.fill("Draft");
    await page.locator(".composer-mic").click();
    await hear(page, { ...first, settled: first.settled.repeat(70), partial: "last line" });
    const preview = page.locator(".dictation-preview");
    await preview.getByText("last line").waitFor();
    await settledStyles(page);
    const bottom = await preview.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
    expect(bottom).toBeLessThanOrEqual(1);
    expect(await overflow(page, ".composer")).toBeLessThanOrEqual(0);
    await page.locator(".composer-mic").click();
    await hear(page, final);
    await page.waitForFunction(() => document.querySelector(".composer > textarea").value.endsWith("window."));
    expect(await field.inputValue()).toBe(`Draft ${final.settled}`);
    expect(await page.evaluate(() => window.__sent)).toEqual([]);
  }, at(width));
}, 60_000);

it("recovers the complete WAV after a lost live chunk and adds the text once", async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, "agent");
    const field = page.locator("#message");
    await field.fill("Typed.");
    await page.locator(".composer-mic").click();
    await page.locator(".dictation-partial").waitFor();
    await page.evaluate(() => { window.__machine.interrupted = true; });
    const called = method => page.waitForFunction(name => window.__machine.calls.some(([call]) => call === name), method);
    await called("transcription.live_cancel");
    await page.locator('[role="status"]', { hasText: "Still recording" }).waitFor({ state: "attached" });
    await field.fill("Still mine.");
    // Continue speaking after the connection drops. That sound must
    // be in the WAV too, beyond what the live calls already received.
    await page.waitForTimeout(600);
    await page.locator(".composer-mic").click();
    await called("transcription.start");
    const [{ audio_b64: audio }] = await asked(page, "transcription.start");
    const wav = atob(audio);
    expect(wav.slice(0, 4)).toBe("RIFF");
    const streamed = await asked(page, "transcription.live_append");
    expect(wav.length).toBeGreaterThan(streamed.reduce((sum, chunk) => sum + atob(chunk.audio_b64).length, 44));
    expect(await field.inputValue()).toBe("Still mine.");
    await page.evaluate(text => { window.__machine.job = { state: "done", text }; }, final.settled);
    await page.waitForFunction(() => document.querySelector("#message").value.endsWith("window."));
    expect(await field.inputValue()).toBe(`Still mine. ${final.settled}`);
    expect(await page.evaluate(() => window.__sent)).toEqual([]);
  }, at(390));
}, 60_000);
