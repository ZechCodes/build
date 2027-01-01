import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

for (const scope of ["device", "project", "workspace"]) {
  it(`keeps the ${scope} editor usable at phone width with cached data and keyboard input`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountLayout(page, '<main id="editor" style="padding:16px"></main>', { basePath });
      await loadBrowserModules(page, { editor: "src/core/scopedCompactionEditor.js", cache: "src/core/localCache.js" }, basePath);
      await page.evaluate(async (scope) => {
        const { editor, cache } = window.__layoutModules;
        const kinds = { device: "settings", project: "project-settings", workspace: "workspace-settings" };
        const parent = { device: "default", project: "device", workspace: "project" }[scope];
        const providers = ["claude", "claude_adk", "codex", "codex_app_server", "pi"];
        window.__scopeAddress = { deviceId: "device", entityId: scope === "device" ? "" : "owner", kind: kinds[scope] };
        window.__settings = {
          compaction_thresholds: { claude_adk: 200000, codex_app_server: 150000 },
          compaction: {
            inherited: Object.fromEntries(providers.map((id) => [id, { tokens: 150000, source: { kind: parent } }])),
            effective: Object.fromEntries(providers.map((id) => [id, { tokens: id === "claude_adk" ? 200000 : 150000, source: { kind: parent } }])),
          },
        };
        await cache.writeCached(window.__scopeAddress, window.__settings);
        await cache.writeCached({ deviceId: "device", entityId: "", kind: "compaction-support" }, { harnessThresholds: true });
        document.querySelector("#editor").innerHTML = editor.scopedCompactionEditorHtml({ scope });
        window.__calls = [];
        window.__editor = editor.mountScopedCompactionEditor(document.querySelector("#editor"), {
          scope, ownerId: "owner", deviceId: "device", callRpc: (...args) => {
            window.__calls.push(args);
            return new Promise(() => {});
          },
        });
        await window.__editor.read();
      }, scope);
      const input = page.locator('[data-compaction-harness="claude_adk"] input');
      await input.fill("175000");
      await page.evaluate(async () => {
        const input = document.activeElement;
        window.__focusedInput = input;
        input.setSelectionRange(1, 4);
        const { cache } = window.__layoutModules;
        await cache.writeCached(window.__scopeAddress, { ...window.__settings, compaction_thresholds: { claude_adk: 250000 } });
        await cache.writeCached({ deviceId: "device", entityId: "", kind: "compaction-support" }, { harnessThresholds: true });
        await window.__editor.read();
      });
      expect(await input.inputValue()).toBe("175000");
      expect(await page.evaluate(() => document.activeElement === window.__focusedInput)).toBe(true);
      expect(await page.evaluate(() => [document.activeElement.selectionStart, document.activeElement.selectionEnd])).toEqual([1, 4]);
      expect(await page.locator('[data-compaction-harness="claude_adk"] [data-compaction-inherit]').innerText()).toContain("150k tokens");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await captureLayout(page, `compaction-${scope}-narrow.png`);
      await input.press("Enter");
      await page.waitForFunction(() => window.__calls.length === 1);
      expect(await page.evaluate(() => window.__calls[0][1].compaction_thresholds)).toEqual({ claude_adk: 175000 });
      await page.evaluate(() => window.__editor.dispose());
    }, { width: 360, height: 1100 });
  });
}

it("renders the older-bridge explanation and prevents new writes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="editor" style="padding:20px;max-width:650px"></main>', { basePath });
    await loadBrowserModules(page, { editor: "src/core/scopedCompactionEditor.js", cache: "src/core/localCache.js" }, basePath);
    await page.evaluate(async () => {
      const { editor, cache } = window.__layoutModules;
      await cache.writeCached({ deviceId: "device", entityId: "", kind: "settings" }, { compact_above_tokens: 200000 });
      await cache.writeCached({ deviceId: "device", entityId: "", kind: "compaction-support" }, { harnessThresholds: false });
      document.querySelector("#editor").innerHTML = editor.scopedCompactionEditorHtml({ scope: "device" });
      window.__editor = editor.mountScopedCompactionEditor(document.querySelector("#editor"), {
        scope: "device", deviceId: "device", callRpc: () => { throw new Error("Old bridge must not receive new fields"); },
      });
      await window.__editor.read();
    });
    expect(await page.locator("[data-compaction-support]").innerText()).toBe("Update the bridge to set compaction defaults by harness.");
    expect(await page.locator("[data-compaction-save]:disabled").count()).toBe(2);
    await captureLayout(page, "compaction-older-bridge.png");
    await page.evaluate(() => window.__editor.dispose());
  }, { width: 720, height: 1100 });
});

// The bridge resolves; the fixture answers as it would, so the cache and not
// the press is what repaints.
async function mountHarnessDefaultEditor(page, basePath, scope) {
  await mountLayout(page, '<main id="editor" style="padding:16px;max-width:650px"></main>', { basePath });
  await loadBrowserModules(page, { editor: "src/core/scopedCompactionEditor.js", cache: "src/core/localCache.js" }, basePath);
  await page.evaluate(async (scope) => {
    const { editor, cache } = window.__layoutModules;
    const kinds = { device: "settings", project: "project-settings", workspace: "workspace-settings" };
    const parent = { device: "default", project: "device", workspace: "project" }[scope];
    const providers = ["claude", "claude_adk", "codex", "codex_app_server", "pi"];
    const inheritedValue = scope === "device" ? { tokens: null, harness_default: true } : { tokens: 150000 };
    const observed = (choice) => choice === "harness_default" ? { tokens: null, harness_default: true } : { tokens: choice };
    const settingsOf = (choices) => ({
      ...(scope === "device" ? {} : { [`${scope}_id`]: "owner" }),
      compaction_thresholds: choices,
      compaction: {
        inherited: Object.fromEntries(providers.map((id) => [id, { ...inheritedValue, source: { kind: parent } }])),
        effective: Object.fromEntries(providers.map((id) => [id, id in choices
          ? { ...observed(choices[id]), source: { kind: scope } } : { ...inheritedValue, source: { kind: parent } }])),
      },
    });
    const address = { deviceId: "device", entityId: scope === "device" ? "" : "owner", kind: kinds[scope] };
    await cache.writeCached(address, settingsOf({ codex_app_server: 200000 }));
    await cache.writeCached({ deviceId: "device", entityId: "", kind: "compaction-support" }, { harnessThresholds: true, harnessDefault: true });
    window.__writes = [];
    window.__standEditor = async () => {
      window.__editor?.dispose();
      document.querySelector("#editor").innerHTML = editor.scopedCompactionEditorHtml({ scope });
      window.__editor = editor.mountScopedCompactionEditor(document.querySelector("#editor"), {
        scope, ownerId: "owner", deviceId: "device", callRpc: async (_method, params) => {
          window.__writes.push(params.compaction_thresholds);
          const held = (await cache.readCached(address)).value.compaction_thresholds;
          const next = Object.entries({ ...held, ...params.compaction_thresholds }).filter(([, choice]) => choice !== null);
          return settingsOf(Object.fromEntries(next));
        },
      });
      await window.__editor.read();
    };
    await window.__standEditor();
  }, scope);
}

const harnessRow = (page, provider) => {
  const row = page.locator(`[data-compaction-harness="${provider}"]`);
  return { input: row.locator("input"), effective: row.locator("[data-compaction-effective]"),
    harness: row.locator("[data-compaction-harness-default]"), inherit: row.locator("[data-compaction-inherit]"),
    save: row.locator("[data-compaction-save]") };
};

for (const scope of ["device", "project", "workspace"]) {
  for (const [size, width] of [["phone", 360], ["desktop", 1180]]) {
    it(`switches the ${scope} between a number, Harness default and inheritance at ${size} width, across a remount`, async () => {
      await session.withPage(async ({ page, basePath }) => {
        await mountHarnessDefaultEditor(page, basePath, scope);
        const codex = harnessRow(page, "codex_app_server");
        const saved = async (writes) => {
          await page.waitForFunction((count) => window.__writes.length === count, writes);
          await page.waitForFunction(() => {
            const row = document.querySelector('[data-compaction-harness="codex_app_server"]');
            return row.querySelector('[role="status"]').textContent.startsWith("Saved") && !row.querySelector("[data-compaction-save]").disabled;
          });
        };
        expect(await codex.input.inputValue()).toBe("200000");
        expect(await codex.harness.getAttribute("aria-pressed")).toBe("false");

        await codex.harness.click();
        await saved(1);
        expect(await codex.harness.getAttribute("aria-pressed")).toBe("true");
        expect(await codex.input.inputValue()).toBe("");
        expect(await codex.effective.innerText()).toMatch(/Harness default/);
        expect(await codex.effective.innerText()).not.toMatch(/\d/);
        if (scope !== "device") expect(await codex.inherit.innerText()).toContain("150k tokens");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const outline = (row) => row.harness.evaluate((button) => getComputedStyle(button).boxShadow);
        await page.mouse.move(0, 0);
        await page.waitForFunction(() => document.getAnimations().length === 0);
        expect(await outline(codex)).not.toBe(await outline(harnessRow(page, "claude_adk")));
        await captureLayout(page, `harness-default-${scope}-${size}.png`);

        await page.evaluate(() => window.__standEditor());
        expect(await codex.harness.getAttribute("aria-pressed")).toBe("true");
        expect(await codex.input.inputValue()).toBe("");

        await codex.input.fill("175000");
        await codex.save.click();
        await saved(2);
        expect(await codex.harness.getAttribute("aria-pressed")).toBe("false");
        expect(await codex.input.inputValue()).toBe("175000");

        await codex.harness.click();
        await saved(3);
        await codex.inherit.click();
        await saved(4);
        expect(await codex.harness.getAttribute("aria-pressed")).toBe("false");
        expect(await page.evaluate(() => window.__writes)).toEqual([
          { codex_app_server: "harness_default" }, { codex_app_server: 175000 }, { codex_app_server: "harness_default" }, { codex_app_server: null },
        ]);
        await page.evaluate(() => window.__editor.dispose());
      }, { width, height: 1100 });
    });
  }
}

it("offers no Harness default on a bridge that only knows numbers, and still saves numbers and inheritance there", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountHarnessDefaultEditor(page, basePath, "device");
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      await cache.writeCached({ deviceId: "device", entityId: "", kind: "compaction-support" }, { harnessThresholds: true, harnessDefault: false });
      await window.__editor.read();
    });
    const codex = harnessRow(page, "codex_app_server");
    expect(await codex.harness.isVisible()).toBe(false);
    expect(await codex.save.isEnabled()).toBe(true);
    await codex.input.fill("175000");
    await codex.save.click();
    await expect.poll(() => codex.effective.innerText()).toContain("175k");
    await codex.inherit.click();
    await expect.poll(() => codex.effective.innerText()).not.toContain("175k");
    expect(await page.evaluate(() => window.__writes)).toEqual([{ codex_app_server: 175000 }, { codex_app_server: null }]);
    await page.evaluate(() => window.__editor.dispose());
  }, { width: 360, height: 1100 });
});
