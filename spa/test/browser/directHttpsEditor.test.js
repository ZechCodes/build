import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const modules = {
  contexts: "src/core/deviceContexts.js", app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
  rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js",
};
const session = await useLayoutSession([{
  name: "fixture-bridge-setup",
  transform(_source, id) {
    if (id.endsWith("/src/directHttpsSetup.js")) {
      return "export const directHttpsSetup = async (_, request) => window.bridgeSetup(request)";
    }
  },
}], [Object.values(modules)]);

const profile = { label: "Studio certificate", bind: "192.168.1.12:9443", id: "public" };
const addresses = ["https://192.168.1.12:8443", "https://studio.example.com"].map((origin, i) => ({
  origin, option_id: "e6e10b13-dc44-46a4-8409-c98d24d24aa" + i, termination: "direct",
  endpoint_epoch: "epoch-" + i, enabled: true, assignment_revision: null,
}));
const device = {
  id: "workstation", name: "Workstation", status: "online", fingerprint: "AABBCCDD", pairing_generation: "a".repeat(64),
  transport_public_key_b64: "/JQqwhhKLp8sMMlkrOxFTzPh7PPXM9idAliRfyFPcUE=",
  transport: { source: "webrtc", rtc_allowed: true }, http_endpoints: addresses,
};

async function openSettings(page, basePath, theme) {
  await page.route("https://**", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [device] } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ device, theme, profile }) => {
    document.documentElement.dataset.theme = theme;
    const { app, cache, ring, rail, toolbar } = window.__layoutModules;
    const meta = document.createElement("meta");
    meta.name = "build-account-id";
    meta.content = "00000000-0000-4000-8000-000000000895";
    document.head.append(meta);
    history.replaceState(null, "", "#/device/workstation/settings/connection");
    await cache.writeCached(cache.DEVICES_ADDRESS, [device]);
    app.App.devices = [device];
    app.App.gated = false;
    window.bridgeSetup = (request) => {
      if (request.action === "test") return { ok: request.origin === "https://office.example.com" };
      return { revision: 1, profiles: [profile], addresses: device.http_endpoints.map((row) => ({
        origin: row.origin, id: row.option_id, enabled: true, profile_id: profile.id,
      })) };
    };
    ring.mountConnectionStatus();
    app.initRouter();
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { device, theme, profile });
}

it.each([[390, "light"], [390, "dark"], [1440, "light"], [1440, "dark"]])(
  "tests an address and shows the named options at %s px in %s", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await openSettings(page, basePath, theme);
      const capture = async (name) => {
        await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations === 1)
            .map((a) => a.finished.catch(() => {})));
        });
        const overflow = await page.evaluate(() => [...document.querySelectorAll(".direct-editor, .connection-picker, .app-settings-detail")]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
        expect(overflow).toEqual([]);
        await captureLayout(page, `https-${name}-${width}-${theme}.png`);
      };
      await page.getByText(addresses[1].origin, { exact: true }).waitFor();
      expect(await page.getByText(/HTTPS ends on the bridge/).count()).toBe(1);
      await capture("picker");
      await page.getByRole("button", { name: "Add Direct HTTPS" }).click();
      const editor = page.getByRole("dialog", { name: "Add Direct HTTPS" });
      await editor.getByLabel("Domain or IPv4").fill("home.example.com");
      await editor.getByRole("button", { name: "Test address" }).click();
      await editor.getByRole("button", { name: "Save anyway" }).waitFor();
      await capture("failed");
      await editor.getByLabel("Domain or IPv4").fill("office.example.com");
      await editor.getByRole("button", { name: "Test address" }).click();
      await editor.getByText(/certificate matches/).waitFor();
      await capture("add");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      await page.evaluate((origin) => {
        window.__layoutModules.contexts.adoptDeviceConnection({
          deviceId: "workstation", transport: "http", transportOrigin: origin, call: async () => ({}),
        });
      }, addresses[0].origin);
      await page.getByRole("button", { name: "Manage addresses" }).click();
      const manage = page.getByRole("dialog", { name: "Manage HTTPS addresses" });
      await manage.getByText(addresses[0].origin, { exact: true }).waitFor();
      await manage.getByRole("button", {name: "Close", exact: true}).waitFor();
      await capture("manage");
      await manage.getByRole("button", { name: "Disable" }).first().click();
      await page.getByText(/using this address right now/).waitFor();
      await capture("disable");
      await page.locator("[data-confirm-cancel]").click();
      await manage.getByRole("button", { name: "Edit", exact: true }).last().click();
      expect(await page.getByLabel("Domain or IPv4").inputValue()).toBe("studio.example.com");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
    }, { width, height: width < 760 ? 844 : 960, hasTouch: width < 760 });
  }, 30_000);
