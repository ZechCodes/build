import { useWebKitButtonFocus } from "./webkitButtonFocus.mjs";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { settled } from "./chatMenuSeed.mjs";

import { browserSinkContains } from "./secretBrowserSinks.mjs";

async function mountSecretComposer(page, basePath) {
  await mountLayout(page, '<main id="secret-fixture"></main>', {
    basePath,
    styles: "body{display:grid;place-items:center;min-height:100vh}#secret-fixture{width:min(620px,calc(100vw - 24px))}",
  });
  await loadBrowserModules(page, {
    composer: "src/core/composer.js",
    secretUi: "src/core/secretComposer.js",
    thread: "src/core/thread.js",
  }, basePath);
  await page.evaluate(() => {
    const { composer, secretUi, thread } = window.__layoutModules;
    const host = document.querySelector("#secret-fixture");
    host.innerHTML = `${composer.composerHtml({ inputId: "secret-chat", sendId: "secret-send", hintId: "secret-hint",
      placeholder: "Send a message", attachable: true, secretAttachable: false })}<div id="sent-secret"></div>`;
    let body = "";
    let entries = [];
    const cache = [];
    const service = {
      entries: () => entries,
      stage: async ({ name, scope, ttlSeconds }) => {
        const descriptor = { secret_id: `sec_${cache.length + 1}`, name, ttl_seconds: ttlSeconds,
          grant: scope === "environment" ? { scope, environment_id: "env1" } : scope === "project" ? { scope, project_id: "p1" } : { scope, agent_id: "a1", conversation_id: "c1", generation: "g1" } };
        entries = [...entries, descriptor];
        cache.push(descriptor);
        return descriptor;
      },
      remove: async (id) => { entries = entries.filter((entry) => entry.secret_id !== id); },
    };
    let control;
    const secrets = secretUi.createSecretComposer({ service, environmentAvailable: () => true, onChange: () => control?.refreshSecrets() });
    control = thread.wireThreadComposer(host, {
      ids: { input: "secret-chat", send: "secret-send", hint: "secret-hint" },
      readDraft: () => body,
      writeDraft: (next) => { body = next; },
      readAttachments: () => [],
      writeAttachments: () => {},
      upload: async () => ({}),
      secretComposer: secrets,
      secretAttachable: false,
      onSubmit: async (message) => {
        const ids = entries.map((entry) => entry.secret_id);
        entries = [];
        host.querySelector("#sent-secret").innerHTML = thread.threadHtml({ id: "c1", items: [
          { type: "message", data: { id: "m1", role: "user", body: message, secret_ids: ids } },
        ] }, { secretMetadata: cache });
      },
    });
    window.__secretComposer = { control, cache, service };
  });
}

it("opens the capability-gated attach menu and sends cache-rendered secret metadata", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountSecretComposer(page, basePath);
    expect(await page.locator('[data-action="secret"]').count()).toBe(0);
    await page.evaluate(() => window.__secretComposer.control.setSecretAttachable(true));

    const opener = page.locator(".composer-attach .caret");
    await opener.focus();
    await page.keyboard.press("ArrowDown");
    await settled(page);
    expect(await page.evaluate(() => document.activeElement?.dataset.action)).toBe("files");
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement?.dataset.action)).toBe("secret");
    await page.keyboard.press("Enter");

    const modal = page.locator(".modal-secret");
    await modal.waitFor({ state: "visible" });
    await settled(page);
    expect(await modal.getAttribute("aria-labelledby")).toBe("secret-modal-title");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("secret-key");
    const value = modal.locator("#secret-value");
    expect(await value.getAttribute("type")).toBe("password");
    expect(await value.getAttribute("autocomplete")).toBe("off");
    await modal.locator("#secret-key").fill("DEPLOY_TOKEN");
    await value.fill("synthetic-browser-value");
    await modal.locator("[data-secret-reveal]").click();
    expect(await value.getAttribute("type")).toBe("text");
    await modal.locator('[name="secret-scope"][value="project"]').check();
    await modal.locator("[data-expiry-clock]").click();
    await modal.getByRole("button", { name: "1 hour", exact: true }).click();
    await modal.locator("[data-secret-submit]").click();
    await page.locator(".modal-secret").waitFor({ state: "detached" });

    expect((await page.locator(".secret-chip-label").textContent()).trim())
      .toBe("DEPLOY_TOKEN · Project · 1 hour after sending");
    expect(await page.evaluate(() => JSON.stringify(window.__secretComposer.cache))).not.toContain("synthetic-browser-value");
    expect(await browserSinkContains(page, "synthetic-browser-value")).toBe(false);
    await page.evaluate(() => localStorage.setItem("secret-negative-control", "synthetic-browser-value"));
    expect(await browserSinkContains(page, "synthetic-browser-value")).toBe(true);
    await page.evaluate(() => localStorage.removeItem("secret-negative-control"));
    expect(await browserSinkContains(page, "synthetic-browser-value")).toBe(false);
    await page.locator("#secret-chat").fill("Deploy this build");
    await page.locator("#secret-send").click();
    expect((await page.locator(".thread-secret-chip").textContent()).trim())
      .toBe("DEPLOY_TOKEN · Project · 1 hour after sending");
    await page.waitForFunction(() => !document.querySelector(".secret-chip-label"));
    expect(await page.locator(".secret-chip-label").count()).toBe(0);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  }, { width: 390, height: 760 });
});


it("stages two metadata chips under the same environment scope on mobile", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountSecretComposer(page, basePath);
    await page.evaluate(() => window.__secretComposer.control.setSecretAttachable(true));
    await page.locator(".composer-attach .caret").click();
    await page.locator('[data-action="secret"]').click();
    await page.locator('[name="secret-scope"][value="environment"]').check();
    await page.locator("#secret-key").fill("ENV_TOKEN");
    await page.locator("#secret-value").fill("synthetic environment browser value");
    if (process.env.ENV_SECRET_SCREENSHOT) await page.screenshot({ path: process.env.ENV_SECRET_SCREENSHOT });
    await page.locator("[data-secret-add]").click();
    const second = page.locator("[data-secret-row]").last();
    await second.getByLabel("Name").fill("ENV_SECOND");
    await second.locator('input[name="secret-value"]').fill("another synthetic value");
    await page.locator("[data-secret-submit]").click();
    await page.locator(".modal-secret").waitFor({ state: "detached" });
    expect((await page.locator(".secret-chip-label").allTextContents()).map(label => label.trim())).toEqual([
      "ENV_TOKEN · Environment · No expiry", "ENV_SECOND · Environment · No expiry",
    ]);
    expect(await page.evaluate(() => JSON.stringify(window.__secretComposer.cache))).not.toContain("synthetic environment browser value");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }, { width: 390, height: 760 });
});

it("opens a project-only task modal without a conversation rail", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main><button id="attach">Secret</button></main>', { basePath });
    await loadBrowserModules(page, { secretUi: "src/core/secretComposer.js" }, basePath);
    await page.evaluate(() => {
      document.querySelector("#attach").onclick = () => window.__layoutModules.secretUi.openSecretModal({
        mode: "task", environmentAvailable: true, scope: "environment",
        stage: async ({ name, scope, ttlSeconds }) => {
          window.__taskSecret = { name, scope, ttlSeconds };
          return { secret_id: "sec_task_fixture" };
        },
      });
    });
    await page.locator("#attach").click();
    const modal = page.locator(".modal-secret");
    expect(await modal.locator('[name="secret-scope"]').count()).toBe(0);
    expect(await modal.textContent()).toContain("Available to current agents in this project");
    const value = modal.locator("#secret-value");
    await modal.locator("#secret-key").fill("TASK_TOKEN");
    await value.fill("synthetic task browser input");
    await modal.locator("[data-secret-reveal]").click();
    expect(await value.getAttribute("type")).toBe("text");
    await modal.locator("[data-secret-submit]").click();
    await modal.waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.__taskSecret)).toEqual({ name: "TASK_TOKEN", scope: "project", ttlSeconds: null });
    const marker = "synthetic task browser input";
    const sealed = "synthetic browser task envelope";
    for (const needle of [marker, sealed]) {
      expect(await browserSinkContains(page, needle)).toBe(false);
      await page.evaluate(async (probe) => {
        const cache = await caches.open("qualification-control");
        await cache.put("./synthetic-control", new Response(probe));
      }, needle);
      expect(await browserSinkContains(page, needle)).toBe(true);
      await page.evaluate(() => caches.delete("qualification-control"));
      expect(await browserSinkContains(page, needle)).toBe(false);
    }
  });
});


it.each([320, 900])("keeps two masked rows and linked local expiry controls usable at %spx", async (width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main><button id="attach" class="btn">Attach secret</button></main>', { basePath });
    await loadBrowserModules(page, { secretUi: "src/core/secretComposer.js" }, basePath);
    await page.evaluate(() => {
      document.querySelector("#attach").onclick = () => window.__layoutModules.secretUi.openSecretModal({
        mode: "task", stage: async ({ name, scope, ttlSeconds }) => {
          (window.__taskStages ??= []).push({ name, scope, ttlSeconds });
          return {};
        },
      });
    });
    await page.clock.setFixedTime(new Date(2026, 11, 19, 12, 30, 15));
    await page.locator("#attach").click();
    const modal = page.locator(".modal-secret");
    await modal.locator("[data-secret-add]").click();
    const first = modal.locator("[data-secret-row]").first();
    const second = modal.locator("[data-secret-row]").last();
    for (const [row, name] of [[first, "DEMO"], [second, "HOOK"]]) {
      await row.getByLabel("Name").fill(name);
      await row.locator('input[name="secret-value"]').fill("synthetic-placeholder");
    }
    const value = first.locator('input[name="secret-value"]');
    await first.getByRole("button", { name: "Show secret" }).click();
    expect(await value.getAttribute("type")).toBe("text");
    expect(await value.evaluate(node => document.activeElement === node)).toBe(true);
    const otherValue = second.locator('input[name="secret-value"]');
    expect(await otherValue.getAttribute("type")).toBe("password");
    await second.getByRole("button", { name: "Show secret" }).click();
    expect(await value.getAttribute("type")).toBe("password");
    expect(await otherValue.getAttribute("type")).toBe("text");
    const clock = first.locator("[data-expiry-clock]");
    const presets = first.locator("[data-expiry-options]");
    const editor = first.locator("[data-expiry-custom]");
    await clock.focus();
    expect(await otherValue.getAttribute("type")).toBe("password");
    await page.keyboard.press("Enter");
    expect(await presets.isVisible()).toBe(true);
    expect(await editor.isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    expect(await presets.isVisible()).toBe(false);
    expect(await clock.evaluate(node => document.activeElement === node)).toBe(true);
    await clock.click();
    await second.getByLabel("Name").click();
    expect(await presets.isVisible()).toBe(false);
    await clock.click();
    await first.getByRole("button", { name: "Custom", exact: true }).click();
    expect(await presets.isVisible()).toBe(false);
    expect(await editor.isVisible()).toBe(true);
    const date = first.locator("[data-expiry-date]");
    const time = first.locator("[data-expiry-time]");
    const duration = first.locator("[data-expiry-duration]");
    const unit = first.locator("[data-expiry-unit]");
    await duration.fill("24");
    expect(await date.inputValue()).toBe("2026-12-20");
    expect(await time.inputValue()).toBe("12:30:15");
    await time.fill("12:31:16");
    expect(await duration.inputValue()).toBe("24.016944444444");
    await unit.selectOption("86400");
    expect(await time.inputValue()).toBe("12:31:16");
    await unit.selectOption("60");
    expect(await time.inputValue()).toBe("12:31:16");
    expect(await duration.inputValue()).toBe("1441.016666666667");
    await duration.fill("0.5");
    expect(await date.inputValue()).toBe("");
    expect(await first.locator("[data-expiry-preview]").textContent()).toMatch(/1 minute to 30 days/);
    await duration.fill("1");
    expect(await date.inputValue()).toBe("2026-12-19");
    expect(await time.inputValue()).toBe("12:31:15");
    await duration.fill("43200");
    expect(await date.inputValue()).toBe("2027-01-18");
    await duration.fill("43200.016666666667");
    expect(await date.inputValue()).toBe("");
    await duration.fill("1440");
    await date.fill("2026-12-21");
    expect(await duration.inputValue()).toBe("2880");
    await date.fill("2026-12-20");
    await page.keyboard.press("Escape");
    expect(await editor.isVisible()).toBe(false);
    expect(await presets.isVisible()).toBe(false);
    expect(await clock.evaluate(node => document.activeElement === node)).toBe(true);
    const summary = first.locator("[data-expiry-summary]");
    expect(await summary.textContent()).toMatch(/\b1 day\b/i);
    await clock.click();
    expect(await editor.isVisible()).toBe(true);
    expect(await presets.isVisible()).toBe(false);
    expect(await unit.inputValue()).toBe("60");
    expect(await duration.inputValue()).toBe("1440");
    expect(await date.inputValue()).toBe("2026-12-20");
    expect(await time.inputValue()).toBe("12:30:15");
    await clock.click();
    expect(await editor.isVisible()).toBe(false);
    expect(await presets.isVisible()).toBe(false);
    expect(await summary.textContent()).toMatch(/\b1 day\b/i);
    await clock.click();
    await first.getByRole("button", { name: "Presets" }).click();
    expect(await presets.isVisible()).toBe(true);
    expect(await editor.isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    expect(await presets.isVisible()).toBe(false);
    expect(await editor.isVisible()).toBe(false);
    await second.locator("[data-expiry-clock]").click();
    await second.getByRole("button", { name: "7 days", exact: true }).click();
    expect(await second.locator("[data-expiry-summary]").textContent()).toBe("7 days");
    await second.locator("[data-expiry-clock]").click();
    expect(await second.getByRole("button", { name: "7 days", pressed: true }).count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await second.locator("[data-expiry-options]").isVisible()).toBe(false);
    if (process.env.SECRET_ROW_SCREENSHOTS) {
      if (width === 320) await page.setViewportSize({ width, height: 740 });
      await settled(page);
      await page.screenshot({ path: `${process.env.SECRET_ROW_SCREENSHOTS}/secret-rows-${width}-collapsed.png` });
      if (width === 320) await page.setViewportSize({ width, height: 640 });
    }
    await clock.click();
    expect(await editor.isVisible()).toBe(true);
    expect(await presets.isVisible()).toBe(false);
    expect(await modal.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    // The shared field type keeps its full size here, so each control must be
    // given room for its whole value rather than shrinking or clipping it.
    for (const field of [date, time]) {
      expect(await field.evaluate(node => {
        const given = node.getBoundingClientRect().width;
        node.style.cssText = "width:max-content;max-width:none";
        const needed = node.getBoundingClientRect().width;
        node.style.cssText = "";
        return given - needed;
      })).toBeGreaterThanOrEqual(0);
    }
    // A revealed value never runs under its Show button.
    expect(await value.evaluate(node => {
      const textEnd = node.getBoundingClientRect().right - parseFloat(getComputedStyle(node).paddingInlineEnd);
      return node.parentElement.querySelector("[data-secret-reveal]").getBoundingClientRect().left - textEnd;
    })).toBeGreaterThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    expect(await modal.locator('input[type="password"]').count()).toBe(2);
    if (process.env.SECRET_ROW_SCREENSHOTS) {
      if (width === 320) await page.setViewportSize({ width, height: 740 });
      await settled(page);
      await page.screenshot({ path: `${process.env.SECRET_ROW_SCREENSHOTS}/secret-rows-${width}.png` });
    }
    await second.getByLabel("Name").fill("2HOOK");
    await modal.locator("[data-secret-submit]").click();
    const error = await modal.locator("[data-secret-error]").textContent();
    expect(error).toMatch(/secret 2/i);
    expect(error).toMatch(/re-enter.*values/i);
    expect(await page.evaluate(() => window.__taskStages)).toBeUndefined();
    expect(await first.getByLabel("Name").inputValue()).toBe("DEMO");
    expect(await second.getByLabel("Name").inputValue()).toBe("2HOOK");
    expect(await summary.textContent()).toMatch(/\b1 day\b/i);
    expect(await second.locator("[data-expiry-summary]").textContent()).toBe("7 days");
    expect(await modal.locator('input[type="password"]').evaluateAll(fields => fields.map(field => field.value)))
      .toEqual(["", ""]);
    await second.getByLabel("Name").fill("HOOK");
    await first.locator('input[name="secret-value"]').fill("synthetic-placeholder");
    await second.locator('input[name="secret-value"]').fill("synthetic-placeholder");
    await modal.locator("[data-secret-submit]").click();
    await modal.waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.__taskStages)).toEqual([
      { name: "DEMO", scope: "project", ttlSeconds: 86400 },
      { name: "HOOK", scope: "project", ttlSeconds: 604800 },
    ]);
    expect(await browserSinkContains(page, "synthetic-placeholder")).toBe(false);
  }, { width, height: width === 320 ? 640 : 760 });
});

it("keeps expiry buttons reachable with WebKit button focus in the dialog", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountSecretComposer(page, basePath);
    await page.evaluate(() => window.__secretComposer.control.setSecretAttachable(true));
    await page.locator(".composer-attach .caret").tap();
    await page.locator('[data-action="secret"]').tap();
    await useWebKitButtonFocus(page);
    const clock = page.locator("[data-expiry-clock]");
    await clock.tap();
    await page.locator('[data-expiry-choice="custom"]').tap();
    expect(await page.locator("[data-expiry-custom]").isVisible()).toBe(true);
    await page.locator("[data-expiry-preview]").tap();
    expect(await page.locator("[data-expiry-custom]").isVisible()).toBe(true);
    await page.locator(".secret-expiry-fields label").filter({ hasText: "Duration" }).tap({ position: { x: 8, y: 6 } });
    expect(await page.locator("[data-expiry-duration]:focus").count()).toBe(1);
    await page.locator("[data-expiry-back]").tap();
    await page.locator('[data-expiry-choice="3600"]').tap();
    expect(await clock.getAttribute("aria-label")).toBe("Expiry: 1 hour");
    await clock.tap();
    await clock.tap();
    expect(await clock.getAttribute("aria-expanded")).toBe("false");
  }, { width: 390, height: 760, hasTouch: true });
}, 40_000);
