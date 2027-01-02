import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const modules = {
  support: "src/core/deviceMethodSupport.js", contexts: "src/core/deviceContexts.js", app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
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

const profile = { label: "Office certificate", bind: "192.168.1.12:9443", id: "office", used_by: [] };
const addresses = ["https://192.168.1.12:8443", "https://studio.example.com"].map((origin, i) => ({
  origin, option_id: "e6e10b13-dc44-46a4-8409-c98d24d24aa" + i, termination: "direct",
  endpoint_epoch: "epoch-" + i, enabled: true, assignment_revision: null,
}));
const device = {
  id: "workstation", name: "Workstation", status: "online", fingerprint: "AABBCCDD", pairing_generation: "a".repeat(64),
  transport_public_key_b64: "/JQqwhhKLp8sMMlkrOxFTzPh7PPXM9idAliRfyFPcUE=",
  transport: { source: "webrtc", rtc_allowed: true }, http_endpoints: addresses,
};

async function openSettings(page, basePath, theme, supported = true) {
  const other = { ...device, id: "other", name: "Other", http_endpoints: [
    { ...addresses[0], origin: "https://other.example.com" },
    { ...addresses[1], origin: "https://home.example.com", enabled: false },
  ] };
  await page.route("https://**", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [device, other] } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ device, other, theme, profile, supported }) => {
    document.documentElement.dataset.theme = theme;
    const { app, cache, ring, rail, toolbar } = window.__layoutModules;
    const meta = document.createElement("meta");
    meta.name = "build-account-id";
    meta.content = "00000000-0000-4000-8000-000000000895";
    document.head.append(meta);
    history.replaceState(null, "", "#/device/workstation/settings/connection");
    await cache.writeCached(cache.DEVICES_ADDRESS, [device, other]);
    if (supported) await window.__layoutModules.support.rememberDeviceMethodSupport(device.id, ["connections.setup"]);
    app.App.devices = [device, other];
    // Opening the picker starts presence checks. Give the workstation its
    // session first so a failed background dial can't displace it before Disable.
    if (supported) window.__layoutModules.contexts.adoptDeviceConnection({
      deviceId: device.id, transport: "http", transportOrigin: device.http_endpoints[0].origin, call: async () => ({}),
    });
    app.App.gated = false;
    const used = { label: "Studio certificate", bind: "192.168.1.12:8443", id: "studio", used_by: [device.http_endpoints[1].option_id] };
    const replacement = { ...used, label: "Replacement certificate", id: "replacement" };
    window.bridgeSetup = (request) => {
      if (request.action === "test" && request.profile_id === replacement.id) return { reason: "in_use" };
      if (request.action === "test") return { ok: request.origin === "https://office.example.com" };
      return { revision: 1, profiles: [used, replacement, profile], addresses: device.http_endpoints.map((row, i) => ({
        origin: row.origin, id: row.option_id, enabled: true, profile_id: i === 1 ? used.id : null,
      })) };
    };
    ring.mountConnectionStatus();
    app.initRouter();
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { device, other, theme, profile, supported });
}

function captureEditor(page, width, theme) {
  return async (name) => {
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
}

const layouts = [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"]];

it.each(layouts)(
  "tests an address and shows the named options at %s px in %s", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await openSettings(page, basePath, theme);
      const capture = captureEditor(page, width, theme);
      await page.getByText(addresses[1].origin, { exact: true }).waitFor();
      expect(await page.getByText(/Build can’t check who else can read/).count()).toBe(2);
      await capture("picker");
      await page.getByRole("button", { name: "Add Direct HTTPS" }).click();
      const editor = page.getByRole("dialog", { name: "Add Direct HTTPS" });
      expect(await editor.locator("select").inputValue()).toBe("office");
      const heights = await editor.locator("input, select").evaluateAll((fields) =>
        fields.map((field) => field.getBoundingClientRect().height));
      expect(heights).toEqual(Array(3).fill(width <= 760 ? 44 : 36));
      expect(await editor.locator("option:disabled").count()).toBe(2);
      expect(await editor.getByLabel("Port").inputValue()).toBe("9443");
      await editor.getByLabel("Port").fill("443");
      await editor.getByLabel("Domain or IPv4").fill("home.example.com");
      await editor.getByRole("button", { name: "Test address" }).click();
      await editor.getByRole("button", { name: "Save anyway" }).waitFor();
      await capture("failed");
      await editor.getByLabel("Domain or IPv4").fill("other.example.com");
      await editor.getByRole("button", { name: "Test address" }).click();
      await editor.getByText(/registered to a different device/).waitFor();
      expect(await editor.locator("[data-direct-save]").isDisabled()).toBe(true);
      expect(await editor.getByText("Save anyway").count()).toBe(0);
      await capture("other-device");
      await editor.getByLabel("Domain or IPv4").fill("office.example.com");
      await editor.getByRole("button", { name: "Test address" }).click();
      await editor.getByText(/certificate matches/).waitFor();
      await capture("add");
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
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
      await page.locator(".direct-editor select").selectOption("replacement");
      await page.getByRole("button", { name: "Test address" }).click();
      await page.getByText(/switch to another connection/i).waitFor();
      expect(await page.locator("[data-direct-save]").isDisabled()).toBe(true);
      await capture("in-use");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.evaluate(() => {
        const inventory = window.bridgeSetup({ action: "list" });
        inventory.profiles = inventory.profiles.filter((profile) => profile.used_by.length);
        window.bridgeSetup = () => inventory;
      });
      await page.getByRole("button", { name: "Add Direct HTTPS" }).click();
      await editor.getByText(/All listeners are in use/).waitFor();
      expect(await editor.getByRole("button", { name: "Test address" }).isDisabled()).toBe(true);
      const command = editor.locator("[data-direct-bind] code");
      expect(await command.evaluate((element) => getComputedStyle(element).display)).toBe("block");
      expect(await command.getByText("build-bridge", { exact: true }).evaluate((name) =>
        name.getClientRects().length)).toBe(1);
      await capture("occupied");
    }, { width, height: width < 760 ? 844 : 960, hasTouch: width < 760 });
  }, 30_000);

it("only offers setup when the cached greeting advertises it and closes the draft on downgrade", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await openSettings(page, basePath, "light", false);
    await page.getByText(addresses[1].origin, { exact: true }).waitFor();
    const add = page.locator("[data-direct-add]");
    const manage = page.locator("[data-direct-manage]");
    expect(await add.isVisible()).toBe(false);
    const remember = (methods) => page.evaluate((names) =>
      window.__layoutModules.support.rememberDeviceMethodSupport("workstation", names), methods);
    const update = page.getByText(/Update the bridge on this device/);
    expect(await update.isVisible()).toBe(false);
    await remember(["device.metrics"]);
    await update.waitFor();
    expect(await manage.isVisible()).toBe(false);
    await remember(["connections.setup"]);
    // The greeting commit starts an asynchronous cache read before repaint.
    await add.waitFor();
    expect(await update.isVisible()).toBe(false);
    await add.click();
    const editor = page.getByRole("dialog", { name: "Add Direct HTTPS" });
    await editor.getByLabel("Domain or IPv4").waitFor();
    await remember([]);
    await update.waitFor();
    await editor.waitFor({ state: "hidden" });
    expect(await add.isVisible()).toBe(false);
    expect(await manage.isVisible()).toBe(false);
    expect(await page.getByText(addresses[1].origin, { exact: true }).isVisible()).toBe(true);
  }, { width: 390, height: 844 });
}, 30_000);

const failures = [
  ["dns", /couldn’t find this name/],
  ["port", /Nothing answered/],
  ["tls", /verify its certificate/],
  ["unreachable", /couldn’t reach/],
  ["profile", /load this certificate/],
  ["listener", /start its listener/],
  ["certificate_name", /doesn’t cover/],
  ["certificate_expired", /has expired/],
  ["certificate_untrusted", /doesn’t trust/],
];

it.each(layouts)("offers published addresses and shows setup failures at %s px in %s", async (width, theme) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await openSettings(page, basePath, theme);
    const capture = captureEditor(page, width, theme);
    const add = page.locator("[data-direct-add]");
    const editor = page.getByRole("dialog", { name: "Add Direct HTTPS" });
    const action = editor.locator("[data-direct-suggest]").first();
    await page.evaluate((profile) => {
      const origin = "https://desk.example.com:9443";
      const tailscale = { origin: "https://desk.tail1234.ts.net:9443", bind: "100.101.102.103:9443" };
      const inventory = {
        published_addresses: true, certificate_reasons: true, revision: 7,
        profiles: [{ ...profile, origins: [origin] }], addresses: [], tailscale,
      };
      window.bridgeSetup = ({ action }) => {
        if (action === "list") return window.listing;
        if (action === "test") return window.result;
        throw new Error("Unexpected write");
      };
      window.listing = inventory;
    }, profile);
    await add.click();
    await editor.getByText("desk.example.com:9443").waitFor();
    expect(await editor.locator(".primary").count()).toBe(1);
    expect(await action.getAttribute("class")).toContain("primary");
    expect(await editor.locator("input").count()).toBe(0);
    await capture("suggestions");

    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    await page.evaluate(() => {
      const { profiles } = window.listing;
      const saved = { id: "saved", enabled: true, origin: "https://desk.example.com", profile_id: "office" };
      window.listing.addresses = [saved];
      profiles[0].used_by = [saved.id];
      delete window.listing.tailscale;
    });
    await add.click();
    await editor.getByText(/Change port 443 to 9443/).waitFor();
    await capture("correction");
    for (const [reason, explanation] of failures) {
      await page.evaluate((reason) => { window.result = { reason }; }, reason);
      await action.click();
      await editor.getByText(explanation).waitFor();
      expect(await action.textContent()).toBe("Try again");
      expect(await editor.locator("[data-direct-save]").count()).toBe(0);
      await capture(reason);
    }
    await page.evaluate(() => { window.result = { ok: true, browser: false }; });
    await action.click();
    await editor.getByText(/this browser can’t reach/).waitFor();
    await editor.getByRole("button", { name: "Save for other devices" }).waitFor();
    expect(await editor.getByText(/Tailscale/).count()).toBe(0);
    await capture("browser");

    await page.evaluate(() => { window.result = { reason: "changed" }; });
    await action.click();
    await editor.getByText(/settings on the bridge changed/).waitFor();
    await capture("changed");
    const retry = editor.locator("[data-direct-retry]");
    for (const [reason, text] of [
      ["tailscale_https", /Enable HTTPS/],
      ["tailscale_permission", /needs permission/],
      ["tailscale_off", /Open Tailscale/],
      ["tailscale_failed", /get the Tailscale details/],
      ["tailscale_pending", /still getting the Tailscale certificate/],
      ["tailscale_timeout", /took too long/],
      ["tailscale_changed", /Tailscale address changed/],
    ]) {
      await page.evaluate((reason) => {
        Object.assign(window.listing, { profiles: [], addresses: [], tailscale: { reason } });
      }, reason);
      await retry.click();
      await editor.getByText(text).waitFor();
      await capture(reason);
    }
    for (const code of ["disconnected", "unsupported", "ownership", "timeout", "unavailable"]) {
      await page.evaluate((code) => {
        window.bridgeSetup = () => { throw Object.assign(new Error("private details"), { code }); };
      }, code);
      await retry.click();
      await retry.waitFor();
      expect(await editor.locator("[data-direct-status]").textContent()).not.toContain("private");
      await capture(code);
    }
  }, { width, height: width < 760 ? 844 : 960, hasTouch: width < 760 });
}, 30_000);

it.each(layouts)("offers certificate renewal on a saved Tailscale address at %s px in %s", async (width, theme) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await openSettings(page, basePath, theme);
    const capture = captureEditor(page, width, theme);
    await page.evaluate(() => {
      const origin = "https://desk.tail1234.ts.net:9443";
      const bind = "100.101.102.103:9443";
      const row = { id: "saved", profile_id: "tailnet", origin, enabled: true };
      const listing = {
        published_addresses: true, certificate_reasons: true, revision: 7,
        profiles: [{ label: "Tailnet", bind, id: "tailnet", origins: [origin], used_by: [row.id] }],
        addresses: [row], tailscale: { origin, bind, renew_id: row.id },
      };
      window.bridgeSetup = (request) => {
        if (request.action === "list") return listing;
        if (request.action !== "tailscale" || request.renew_id !== row.id || !request.accept_public_name) {
          throw new Error("Unexpected request");
        }
        if (window.stale) return { reason: "changed" };
        delete listing.tailscale;
        row.managed = true;
        listing.revision++;
        return listing;
      };
    });
    const editor = page.locator(".direct-editor");
    const renew = editor.getByRole("button", { name: "Turn on automatic renewal" });
    await page.locator("[data-direct-add]").click();
    await renew.waitFor();
    await editor.getByText("Added", { exact: true }).waitFor();
    expect(await editor.locator("[data-direct-suggest]").count()).toBe(0);
    await capture("renew-suggestion");
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    await page.locator("[data-direct-manage]").click();
    await renew.waitFor();
    await capture("renew-manage");
    await page.evaluate(() => { window.stale = true; });
    await renew.click();
    await editor.getByText(/settings on the bridge changed/).waitFor();
    expect(await renew.count()).toBe(0);
    await capture("renew-stale");
    await page.evaluate(() => { window.stale = false; });
    await editor.getByRole("button", { name: "Try again" }).click();
    await renew.click();
    await editor.waitFor({ state: "hidden" });
    await page.locator("[data-direct-manage]").click();
    await editor.getByText("Automatic renewal is on").waitFor();
    expect(await renew.count()).toBe(0);
    await capture("renew-managed");
  }, { width, height: width < 760 ? 844 : 960, hasTouch: width < 760 });
}, 30_000);
