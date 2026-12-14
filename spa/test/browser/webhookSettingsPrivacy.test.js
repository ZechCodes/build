import { expect, it } from "vitest";
import contract from "../../../fixtures/webhooks/settings-v1.json" with { type: "json" };
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

// Settings show what happened to a call, never what the call carried or what
// the handler is. Even if a bridge reply grows fields holding the script path,
// its output or the payload, none of them may reach the page; a hostile label
// is text, never markup.
const { methods } = contract;
const listed = methods["webhooks.list"].result;
const calls = methods["webhooks.calls"].result;
const PROJECT = "project-synthetic";
const MARKERS = {
  script: "/home/user/MARKER-SCRIPT-PATH/handler.sh",
  handler: "MARKER-HANDLER-TEXT",
  stdout: "MARKER-STDOUT",
  stderr: "MARKER-STDERR",
  body: "MARKER-BODY-PLAINTEXT",
  headers: { "x-marker": "MARKER-HEADER-VALUE" },
  detail: "MARKER-DETAIL",
  message: "MARKER-AGENT-MESSAGE",
};
const markerStrings = ["MARKER-SCRIPT-PATH", "MARKER-HANDLER-TEXT", "MARKER-STDOUT", "MARKER-STDERR",
  "MARKER-BODY-PLAINTEXT", "MARKER-HEADER-VALUE", "MARKER-DETAIL", "MARKER-AGENT-MESSAGE"];
const HOSTILE_LABEL = "<img src=x onerror=\"window.__xss=1\">deploy\u202Egnp.exe\u200B";
const hook = { ...listed.hooks[0], ...MARKERS, label: HOSTILE_LABEL,
  last_call: { ...listed.hooks[0].last_call, ...MARKERS } };
const hostileList = { ...listed, next_cursor: null, hooks: [hook] };
const hostileCalls = { ...calls, next_cursor: null, calls: calls.calls.map(call => ({ ...call, ...MARKERS })) };

async function openPanel(page, basePath) {
  await mountLayout(page, '<div id="panel"></div><div id="overlay"></div>', { basePath });
  await loadBrowserModules(page, {
    panel: "src/core/webhookPanel.js",
    cache: "src/core/webhookCache.js",
  }, basePath);
  await page.evaluate(async projectId => {
    const { panel, cache } = window.__layoutModules;
    window.__calls = [];
    const context = {
      deviceId: "laptop",
      active: () => true,
      rpc: (method, params) => new Promise(resolve => window.__calls.push({ method, params, resolve })),
    };
    await cache.rememberWebhookSupport("laptop", { webhooks: { v1: true } });
    window.__panel = panel.mountWebhookSettings(document.querySelector("#panel"), {
      context, projectId, overlay: document.querySelector("#overlay"),
    });
  }, PROJECT);
}

const waitForCall = (page, count) => page.waitForFunction(n => window.__calls.length >= n, count);
const answer = (page, index, result) => page.evaluate(({ i, result }) => window.__calls[i].resolve(result), { i: index, result });
const pageHtml = page => page.evaluate(() => document.documentElement.outerHTML);
const storedText = page => page.evaluate(async () => {
  const { cache } = window.__layoutModules;
  return JSON.stringify([await cache.readInventory("laptop", "project-synthetic"), localStorage, sessionStorage]);
});

it("never paints or caches handler text, output or payload, and shows a hostile label as text", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath);
    await waitForCall(page, 1);
    await answer(page, 0, hostileList);
    const row = page.locator(`[data-webhook-row="${hook.hook_id}"]`);
    await row.waitFor();
    await row.getByRole("button", { name: "Recent calls" }).click();
    await waitForCall(page, 2);
    await answer(page, 1, hostileCalls);
    await page.locator(`[data-webhook-calls="${hook.hook_id}"]`).getByText("Not received within seven days").waitFor();

    const html = await pageHtml(page);
    const stored = await storedText(page);
    for (const marker of markerStrings) {
      expect(html, marker).not.toContain(marker);
      expect(stored, marker).not.toContain(marker);
    }
    // The label is escaped text: no element, no handler run.
    expect(await page.locator("#panel img").count()).toBe(0);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    expect(await row.innerText()).toContain('<img src=x onerror="window.__xss=1">deploy');
  });
}, 30_000);
