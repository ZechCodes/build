import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const workstation = { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" };
const hashIs = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, hash);
const focused = (page, selector) => page.waitForFunction((wanted) => document.activeElement?.matches(wanted), selector);

const connectionAccount = "00000000-0000-4000-8000-000000000879";
const connectionModules = {
  connections: "src/core/httpConnections.js", contexts: "src/core/deviceContexts.js", devices: "src/devices.js",
  ui: "src/core/localUiState.js", api: "src/api.js",
};
const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
  rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js",
  motion: "src/core/motion.js",
  ...connectionModules,
};
const session = await useLayoutSession([], [Object.values(modules)]);

async function openApp(page, basePath, { devices, theme = "light", hash, savedAddress, desktop = false, fresh = false, live = false } = {}) {
  page.setDefaultTimeout(10_000);
  await page.route("https://**", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ devices, theme, hash, accountId, savedAddress, desktop, fresh, live }) => {
    const { app, cache, connections, contexts, ring, rail, toolbar, ui } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    const meta = document.createElement("meta");
    meta.name = "build-account-id";
    meta.content = accountId;
    document.head.append(meta);
    if (savedAddress) {
      const address = ui.uiAddress({ entityId: accountId, view: "account", kind: "http-connections" });
      await ui.updateUiState(address, () => ({ accountId, connections: [savedAddress] }));
    }
    if (desktop) window.buildBridgeHttp = {
      discoverSaved: async () => ({ ok: false, error: { code: "desktop_update_required" } }),
    };
    if (fresh) await connections.restoreHttpConnections();
    history.replaceState(null, "", hash);
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    app.App.devices = devices;
    if (live) {
      const [{ id: deviceId }] = devices;
      await connections.restoreHttpConnections();
      const selection = connections.deviceTransportFor(deviceId);
      const held = { closes: 0 };
      held.session = {
        deviceId, transport: "http", transportSource: selection.source,
        transportSelectionKey: selection.key, transportHostname: new URL(selection.origin).hostname,
        terminalTransport: "wss", async call() { return {}; }, close() { held.closes += 1; },
      };
      held.lifetime = contexts.adoptDeviceConnection(held.session).lifetime;
      window.__pickerConnection = held;
    }
    app.App.gated = false;
    ring.mountConnectionStatus();
    app.initRouter();
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices, theme, hash, accountId: connectionAccount, savedAddress, desktop, fresh, live });
}

async function expectNoSidewaysScroll(page) {
  const wide = await page.evaluate(() => [
    document.documentElement, ...document.querySelectorAll(".app-settings-detail, .connection-picker, .confirm-preview"),
  ].filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1)
    .map((element) => `${element.className || element.tagName} ${element.scrollWidth} > ${element.clientWidth}`));
  expect(wide).toEqual([]);
}

const hostedDevice = (rtcAllowed, revision = 1, origin = "https://workstation.example.test") => ({
  ...workstation,
  transport_public_key_b64: "/JQqwhhKLp8sMMlkrOxFTzPh7PPXM9idAliRfyFPcUE=",
  transport: { source: "hosted", origin, rtc_allowed: rtcAllowed, reason: null, assignment_revision: revision },
});
const picker = (page) => page.locator("#device-http-transport");
const reviewCard = (page) => picker(page).locator("[data-connection-recovery]");
const routeOption = (page, id) => picker(page).locator(`[data-connection-choice="${id}"]`);
const savedOption = (page) => picker(page).locator('[data-connection-choice][data-selected]');

it.each(["light", "dark"])("shares one Automatic card hover across both controls in %s", async (theme) => {
  await session.withPage(async ({ page, basePath }) => {
    const device = { ...hostedDevice(true), transport: { source: "webrtc", rtc_allowed: true } };
    await openApp(page, basePath, { theme, hash: "#/device/workstation/settings/connection", devices: [device], fresh: true });
    await routeOption(page, "webrtc").getByRole("button").click();
    await expect.poll(() => savedOption(page).getAttribute("data-connection-choice")).toBe("webrtc");

    const card = routeOption(page, "automatic");
    const paint = () => card.evaluate((row) => {
      const style = getComputedStyle(row);
      const controls = Array.from(row.children, (control) => {
        const { backgroundColor, boxShadow } = getComputedStyle(control);
        return { backgroundColor, boxShadow };
      });
      return { background: style.backgroundColor, border: style.border, controls };
    });
    // The recovery notice can shift the card under the pointer after the pick.
    await page.mouse.move(0, 0);
    const idle = await paint();
    await card.getByRole("button").hover();
    const choice = await paint();
    await card.getByRole("switch").hover();
    const toggle = await paint();
    expect(toggle).toEqual(choice);
    expect(choice.background).not.toBe(idle.background);
    expect(choice.border).not.toBe(idle.border);
    expect(choice.border).toMatch(/^1px solid /);
    for (const control of choice.controls) {
      expect(control).toEqual({ backgroundColor: "rgba(0, 0, 0, 0)", boxShadow: "none" });
    }
    expect(await card.getByRole("switch").evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("1px");
  }, { width: 1280, height: 960 });
}, 30_000);

it.each([[1280, "light"], [1280, "dark"], [390, "light"], [390, "dark"]])(
  "names Tailscale in the ring, overview and picker at %s px in %s", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const hostname = "studio.tail123.ts.net";
      const origin = `https://${hostname}:9443`;
      const endpoint = {
        option_id: "dd2399c1-5494-46d5-893a-e8fb8af5d140", origin,
        termination: "direct", enabled: true, endpoint_epoch: "first",
      };
      const office = { ...endpoint, option_id: "dd2399c1-5494-46d5-893a-e8fb8af5d141", origin: "https://office.example.test" };
      const hosted = hostedDevice(true);
      const device = {
        ...hosted, status: "online", transport: { ...hosted.transport, build_webrtc: true },
        pairing_generation: "a".repeat(64), http_endpoints: [endpoint, office],
      };
      await openApp(page, basePath, { devices: [device], theme, hash: "#/inbox", live: true });
      await page.locator(".connection-status").click();
      const row = page.locator('.connection-menu [data-device="workstation"]');
      const label = row.locator(".md");
      await label.waitFor();
      expect(await label.innerText()).toBe("Tailscale");
      expect(await label.getAttribute("aria-description")).toBe(hostname);
      expect(await label.evaluate((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2).title;
      })).toBe(hostname);
      await captureLayout(page, `tailscale-ring-${width}-${theme}.png`);
      await row.locator("[data-device-overview]").click();
      const overview = page.locator("[data-device-connection]");
      expect(await overview.innerText()).toBe("Tailscale");
      expect(await overview.getAttribute("title")).toBe(hostname);
      expect(await overview.getAttribute("aria-description")).toBe(hostname);
      await page.locator("#device-dashboard-settings").click();
      await page.locator('[data-settings-section="connection"]').click();
      const option = routeOption(page, "direct-" + endpoint.option_id);
      await option.waitFor();
      expect(await option.locator(".connection-option-label").innerText()).toBe("Tailscale");
      expect(await option.locator(".connection-option-address").innerText()).toBe(origin);
      const list = picker(page).locator("#device-transport");
      const direct = "Connects to an HTTPS address set up on this device’s bridge. Build can’t check who else can read traffic sent to it.";
      const tunnel = "Goes through Build’s Cloudflare tunnel. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.";
      const cards = await list.locator(":scope > li").evaluateAll((rows) => rows.map((row) => [
        row.querySelector(".connection-option-label")?.textContent,
        ...Array.from(row.querySelectorAll(".connection-option-detail > span"), (span) => span.textContent),
      ]));
      expect(cards).toEqual([
        ["Automatic", "Tries Direct HTTPS first, then an existing Build tunnel, then WebRTC. Never creates a tunnel. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge."],
        ["Build WebRTC", "End-to-end encrypted", "Encrypted between your app and the bridge. If a direct path isn’t possible, Cloudflare TURN passes along the encrypted traffic."],
        ["Tailscale", origin, "Not marked as end-to-end encrypted by the bridge owner", direct],
        ["Direct HTTPS", office.origin, "Not marked as end-to-end encrypted by the bridge owner", direct],
        ["Build HTTPS tunnel", hosted.transport.origin, "Not end-to-end encrypted", tunnel],
      ]);
      const toggle = list.getByRole("switch", { name: "Only use end-to-end encrypted connections", exact: true });
      expect(await toggle.innerText()).toContain("Build can only confirm this for WebRTC so far. Direct HTTPS (including Tailscale) and tunnels won’t be used.");
      expect(await toggle.getAttribute("aria-describedby")).toContain("connection-encryption-note");
      await list.scrollIntoViewIfNeeded();
      await expectNoSidewaysScroll(page);
      await captureLayout(page, `tailscale-picker-${width}-${theme}.png`);
      await routeOption(page, "hosted").getByRole("button").click();
      const dialog = page.getByRole("dialog", { name: "Use Build HTTPS tunnel?" });
      await page.evaluate(() => window.__layoutModules.motion.motionSettled());
      expect(await dialog.innerText()).toContain(tunnel);
      const body = dialog.locator(".confirm-preview-body");
      expect(await body.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await expectNoSidewaysScroll(page);
      await captureLayout(page, `tailscale-confirm-${width}-${theme}.png`);
    }, { width, height: 960, hasTouch: width === 390 });
  }, 30_000);

it.each([[320, "light"], [390, "dark"], [760, "light"], [1440, "dark"], [1440, "light"]])(
  "shows cached connection options and requests an update on open at %s px in %s", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const desktop = width === 1440;
      const surface = desktop ? "desktop" : "web";
      await openApp(page, basePath, { theme, desktop, hash: "#/account/settings/devices", devices: [hostedDevice(false)] });
      await page.getByRole("button", { name: "Add by URL…" }).waitFor();
      await page.getByRole("link", { name: "Settings for Workstation" }).click();
      await page.locator('[data-settings-section="connection"]').waitFor();
      let reads = 0;
      await page.route("**/api/devices", (route) => { reads += 1; return route.abort("internetdisconnected"); });
      await page.locator('[data-settings-section="connection"]').click();
      await hashIs(page, "#/device/workstation/settings/connection");
      await expect.poll(() => reads).toBe(1);
      await routeOption(page, "automatic").waitFor();
      const webrtc = routeOption(page, "webrtc").getByRole("button");
      expect(await webrtc.isDisabled()).toBe(true);
      expect(await webrtc.evaluate((button) => getComputedStyle(button).opacity)).toBe("1");
      expect(await routeOption(page, "webrtc").innerText()).toMatch(/WebRTC[\s\S]*Unavailable[\s\S]*TURN/i);
      expect(await routeOption(page, "hosted").innerText()).toContain("Cloudflare");
      await picker(page).locator("[data-connection-recovery]").getByText(/TLS terminates at Cloudflare’s edge/).waitFor();
      await routeOption(page, "hosted").getByText("Review needed").waitFor();
      expect(await routeOption(page, "hosted").getByRole("button").isEnabled()).toBe(true);
      expect(await page.locator(".device-settings-notice").isVisible()).toBe(false);
      await expectNoSidewaysScroll(page);
      await captureLayout(page, `connection-migration-${width}-${theme}-${surface}.png`);
      await picker(page).locator("#device-transport").scrollIntoViewIfNeeded();
      await captureLayout(page, `connection-options-${width}-${theme}-${surface}.png`);

      await routeOption(page, "hosted").getByRole("button").click();
      const review = page.getByRole("dialog", { name: "Use Build HTTPS tunnel?" });
      await review.waitFor();
      expect(await review.innerText()).toMatch(/workstation\.example\.test[\s\S]*TLS terminates at Cloudflare’s edge/);
      await focused(page, "[data-confirm-cancel]");
      await expectNoSidewaysScroll(page);
      await captureLayout(page, `connection-disclosure-${width}-${theme}-${surface}.png`);
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      await focused(page, '[data-connection-choice="hosted"] button');
      if (width === 320) {
        await picker(page).getByRole("button", { name: "Use Automatic" }).click();
        await routeOption(page, "automatic").getByText("Selected").waitFor();
        await captureLayout(page, "connection-automatic-tunnel-320-light-web.png");
      }
      if (desktop) {
        await routeOption(page, "hosted").getByRole("button").click();
        await review.getByRole("button", { name: "Use connection" }).click();
        await picker(page).getByText("Update the Build desktop app to use this HTTPS connection.", { exact: true }).waitFor();
        await captureLayout(page, `connection-desktop-update-${width}-${theme}.png`);
      }
    }, { width, height: 800, hasTouch: width <= 760 });
  }, 30_000);

it.each([390, 1440])("keeps the current hosted connection with one click at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    const device = { ...hostedDevice(false), status: "online" };
    await openApp(page, basePath, {
      theme: "dark", hash: "#/device/workstation/settings/connection", devices: [device], desktop: width === 1440, live: true,
    });
    await reviewCard(page).getByText(/TLS terminates at Cloudflare’s edge/).waitFor();
    await page.waitForFunction(() => Number.isInteger(window.__layoutModules.app.App.deviceTransportPolicy?.order));
    const requests = [];
    page.on("request", (request) => {
      if (["fetch", "xhr", "websocket"].includes(request.resourceType())) requests.push(new URL(request.url()).pathname);
    });
    const dials = () => page.evaluate(() => window.buildConnectionDiagnostics().events.filter((event) => event.event === "dial").length);
    const before = await dials();
    const keep = reviewCard(page).getByRole("button").first();
    expect(await keep.textContent()).toBe("Keep this connection");
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `connection-keep-migration-${width}-dark.png`);
    await keep.click();

    expect(await page.getByRole("dialog").count()).toBe(0);
    await reviewCard(page).waitFor({ state: "hidden" });
    await routeOption(page, "hosted").getByText("Selected").waitFor();
    expect(await page.evaluate((deviceId) => {
      const { connections, contexts } = window.__layoutModules;
      const held = window.__pickerConnection;
      return {
        sameSession: contexts.contextFor(deviceId)?.session === held.session,
        sameLifetime: held.lifetime.current(),
        closes: held.closes,
        needsConsent: connections.connectionOptionsFor(deviceId).needsConsent,
      };
    }, device.id)).toEqual({ sameSession: true, sameLifetime: true, closes: 0, needsConsent: false });
    expect(await dials()).toBe(before);
    expect(requests).toEqual([]);
    await captureLayout(page, `connection-kept-${width}-dark.png`);
  }, { width, height: 800, hasTouch: width === 390 });
}, 30_000);

it("keeps a failed connection pinned until another choice is saved", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const device = hostedDevice(true);
    await openApp(page, basePath, { hash: "#/device/workstation/settings/connection", devices: [device] });
    await routeOption(page, "hosted").getByRole("button").click();
    await page.getByRole("button", { name: "Use connection", exact: true }).click();
    await picker(page).getByText("Review your saved connection", { exact: true }).waitFor({ state: "hidden" });
    await expect.poll(() => savedOption(page).getAttribute("data-connection-choice")).toBe("hosted");
    const retry = picker(page).getByRole("button", { name: "Try again", exact: true });
    await retry.waitFor();
    await captureLayout(page, "connection-failed-pin-1440-light.png");
    await retry.click();
    const another = picker(page).getByRole("button", { name: "Choose another", exact: true });
    await another.click();
    await focused(page, '[data-connection-choice="automatic"] button');
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("hosted");
    await picker(page).getByRole("button", { name: "Use Automatic", exact: true }).click();
    await expect.poll(() => savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    expect(await routeOption(page, "hosted").getByRole("button").isEnabled()).toBe(true);
    await captureLayout(page, "connection-automatic-1440-light.png");
  }, { width: 1440, height: 800 });
}, 30_000);

it("switches Automatic to encrypted only before a new tunnel arrives and never probes it", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const device = { ...hostedDevice(true), transport: { source: "webrtc", rtc_allowed: true } };
    const assigned = hostedDevice(false);
    const tunnelRequests = [];
    page.on("request", (request) => {
      if (request.url().startsWith(assigned.transport.origin)) tunnelRequests.push(request.method());
    });
    await openApp(page, basePath, { hash: "#/device/workstation/settings/connection", devices: [device], fresh: true });
    await routeOption(page, "webrtc").waitFor();
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    expect(await routeOption(page, "webrtc").getByRole("button").isEnabled()).toBe(true);
    expect(await routeOption(page, "hosted").count()).toBe(0);
    const toggle = picker(page).getByRole("switch", { name: "Only use end-to-end encrypted connections" });
    expect(await toggle.getAttribute("aria-checked")).toBe("false");
    // Settle an unsuccessful RTC dial before the new listing arrives. Its
    // generic error must not cover the updated reason for being blocked.
    await page.evaluate(() => { window.RTCPeerConnection = undefined; });
    await toggle.press("Space");
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");

    await picker(page).getByText("Couldn’t connect using this option. Try again.", { exact: true }).waitFor();
    await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [assigned] } }));
    await page.evaluate(() => window.__layoutModules.devices.readPresence());
    await routeOption(page, "hosted").getByText(assigned.transport.origin).waitFor();
    await picker(page).getByText("No end-to-end encrypted connection is available for this device.", { exact: true }).waitFor();
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    expect(tunnelRequests).toEqual([]);
    await picker(page).locator("[data-connection-status]").scrollIntoViewIfNeeded();
    await captureLayout(page, "connection-encrypted-only-390-light-web.png");
    await toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("false");
    await expect.poll(() => page.evaluate(() => window.__layoutModules.connections.deviceTransportFor("workstation").source)).toBe("hosted");
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

it.each([390, 1440])("reviews the changed tunnel address and requires a fresh confirmation at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    const device = hostedDevice(true);
    const rotated = hostedDevice(true, 2, "https://replacement.example.test");
    await openApp(page, basePath, { theme: "dark", hash: "#/device/workstation/settings/connection", devices: [device] });
    await routeOption(page, "hosted").getByRole("button").click();
    await page.getByRole("button", { name: "Use connection", exact: true }).click();
    await routeOption(page, "hosted").getByText("Selected").waitFor();
    await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [rotated] } }));
    await page.evaluate(() => window.__layoutModules.devices.readPresence());
    await routeOption(page, "hosted").getByText(rotated.transport.origin).waitFor();
    await picker(page).getByText(device.transport.origin, { exact: true }).waitFor();
    await picker(page).getByText("Review your saved connection", { exact: true }).waitFor();
    const disclosure = await routeOption(page, "hosted").locator(".connection-option-detail > span:last-child").innerText();
    expect(await reviewCard(page).innerText()).toContain(disclosure);
    const reviewNew = reviewCard(page).getByRole("button").first();
    expect(await reviewNew.textContent()).toBe("Review new address");
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `connection-changed-pin-${width}-dark.png`);
    await reviewNew.click();
    const review = page.getByRole("dialog", { name: "Use Build HTTPS tunnel?" });
    await review.waitFor();
    await focused(page, "[data-confirm-cancel]");
    expect(await review.innerText()).toContain(rotated.transport.origin);
    expect(await review.innerText()).not.toContain(device.transport.origin);
    expect(await review.innerText()).toContain("TLS terminates at Cloudflare’s edge");
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `connection-changed-disclosure-${width}-dark.png`);
    await review.getByRole("button", { name: "Use connection", exact: true }).click();
    await routeOption(page, "hosted").getByText("Selected").waitFor();
    await expect.poll(() => picker(page).getByText(device.transport.origin, { exact: true }).count()).toBe(0);
    await captureLayout(page, `connection-changed-kept-${width}-dark.png`);
  }, { width, height: 800, hasTouch: width === 390 });
}, 30_000);

it("offers the personal address, asks for local access and removes a different saved address", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const origin = "https://192.168.1.20:9443";
    const device = { ...hostedDevice(true), transport: { source: "personal", rtc_allowed: true, origin, reason: null } };
    const savedAddress = { deviceId: device.id, fingerprint: device.fingerprint, origin: "https://old.example.test", selected: "webrtc" };
    await openApp(page, basePath, { hash: "#/device/workstation/settings/connection", devices: [device], savedAddress });
    const manual = routeOption(page, "manual");
    await manual.waitFor();
    expect(await manual.innerText()).toContain(savedAddress.origin);
    expect(await manual.getByRole("button").isDisabled()).toBe(true);
    expect(await routeOption(page, "webrtc").getByRole("button").isEnabled()).toBe(true);
    await captureLayout(page, "connection-personal-and-saved-1440-light.png");

    await routeOption(page, "personal").getByRole("button").click();
    const dialog = page.getByRole("dialog", { name: "Use Personal HTTPS?" });
    expect(await dialog.innerText()).toContain("Build can’t check who else can read traffic sent to it.");
    await captureLayout(page, "connection-personal-disclosure-1440-light.png");
    await dialog.getByRole("button", { name: "Use connection" }).click();
    const permission = picker(page).getByRole("button", { name: "Allow browser network access" });
    await permission.waitFor();
    await page.evaluate((url) => {
      const fetchFromBrowser = window.fetch;
      window.connectionPermissionRequests = [];
      window.fetch = (input, options) => {
        if (input !== url) return fetchFromBrowser(input, options);
        window.connectionPermissionRequests.push(options.credentials);
        return Promise.resolve(new Response(null, { status: 204 }));
      };
    }, `${origin}/.well-known/build-bridge`);
    await permission.click();
    await expect.poll(() => page.evaluate(() => window.connectionPermissionRequests)).toEqual(["omit"]);
    await captureLayout(page, "connection-browser-permission-1440-light.png");

    await picker(page).getByRole("button", { name: "Remove saved HTTPS address" }).click();
    await manual.waitFor({ state: "detached" });
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("personal");
  }, { width: 1440, height: 900 });
}, 30_000);

it("reserves a tunnel only after confirmation and keeps Automatic selected", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const revision = "ef759907-647b-4c32-8d1a-746bd1e6a05d";
    const transport = { source: "webrtc", rtc_allowed: true, build_webrtc: true, tunnel_setup: { state: "available", revision } };
    const requests = [];
    await page.route("**/api/devices/workstation/hosted-tunnel/setup", (route) => {
      requests.push([route.request().method(), route.request().postDataJSON()]);
      return route.fulfill({ json: { status: "pending" } });
    });
    await openApp(page, basePath, {
      hash: "#/device/workstation/settings/connection", devices: [{ ...hostedDevice(true), transport }], fresh: true,
    });
    const setup = picker(page).getByRole("button", { name: "Set up Build HTTPS tunnel" });
    await setup.click();
    const dialog = page.getByRole("dialog", { name: "Set up Build HTTPS tunnel?" });
    expect(await dialog.innerText()).toContain("Unless you require end-to-end encryption, Automatic can use this device’s tunnel. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.");
    expect(await dialog.innerText()).not.toContain("WebRTC may be disabled");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(requests).toEqual([]);
    await setup.click();
    await dialog.getByRole("button", { name: "Set up tunnel" }).click();
    await picker(page).getByText(/Setting up your tunnel/).waitFor();
    expect(requests).toEqual([["POST", { revision }]]);
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    await expectNoSidewaysScroll(page);
    await captureLayout(page, "connection-setup-pending-390.png");
  }, { width: 390, height: 800 });
}, 30_000);

it("explains exhausted TURN and tunnel slots without disabling direct WebRTC", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const transport = {
      source: "webrtc", rtc_allowed: true,
      tunnel_setup: { state: "limit", revision: "ef759907-647b-4c32-8d1a-746bd1e6a05d" },
    };
    const usage = {
      plan: { name: "Preview", turn_limit_bytes: 10e9, tunnel_limit: 3 },
      turn: { decision: "limit", reset_at: "2027-01-01T00:00Z", egress_bytes: 10e9 },
      tunnels: { count: 3 }, history: [],
    };
    await page.route("**/api/usage", route => route.fulfill({ json: usage }));
    await openApp(page, basePath, {
      hash: "#/device/workstation/settings/connection", devices: [{ ...hostedDevice(true), transport }], fresh: true,
    });
    await picker(page).getByText(/All hosted tunnel slots/).waitFor();
    await picker(page).getByText(/monthly TURN limit.*Jan 1, 2027.*UTC/).waitFor();
    expect(await picker(page).locator("[data-tunnel-setup]").isVisible()).toBe(false);
    expect(await routeOption(page, "webrtc").getByRole("button").isEnabled()).toBe(true);
    await expectNoSidewaysScroll(page);
    await captureLayout(page, "connection-limits-390.png");
  }, { width: 390, height: 800 });
}, 30_000);

it("keeps a transient ICE retry in the picker and Insights until the next grant", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const usage = {
      plan: { name: "Preview", turn_limit_bytes: 10e9, tunnel_limit: 3 },
      turn: { egress_bytes: 2e9, month: "2026-12" }, tunnels: { count: 0 }, history: [],
    };
    await page.route("**/api/usage", route => route.fulfill({ json: usage }));
    await openApp(page, basePath, {
      hash: "#/device/workstation/settings/connection", devices: [hostedDevice(true)], fresh: true,
    });
    await picker(page).waitFor();
    const grant = { iceServers: [], turn_notice: { decision: "retry", retry_at: new Date(Date.now() + 30_000).toISOString() } };
    await page.route("**/api/rtc/ice-servers**", route => route.fulfill({ json: grant }));
    const dial = () => page.evaluate(() => window.__layoutModules.api.fetchIceServers("workstation"));
    await dial();
    await picker(page).getByText(/couldn’t issue a TURN login/).waitFor();
    expect(await page.locator(".notice").count()).toBe(0);
    await page.evaluate(() => { location.hash = "#/account/settings/insights"; });
    const detail = page.locator(".usage-insights").getByText(/couldn’t issue a TURN login/);
    await detail.waitFor();
    await captureLayout(page, "connection-retry-insights-390.png");
    delete grant.turn_notice;
    await dial();
    await detail.waitFor({ state: "hidden" });
  }, { width: 390, height: 800 });
}, 30_000);

it.each([false, true])("offers WebRTC alongside a working tunnel (desktop %s)", async (desktop) => {
  await session.withPage(async ({ page, basePath }) => {
    const device = hostedDevice(false);
    device.transport.build_webrtc = true;
    await openApp(page, basePath, {
      desktop, hash: "#/device/workstation/settings/connection", devices: [device], fresh: true,
    });
    const button = routeOption(page, "webrtc").getByRole("button");
    await button.waitFor();
    expect(await button.isEnabled()).toBe(true);
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    await button.click();
    await expect.poll(() => savedOption(page).getAttribute("data-connection-choice")).toBe("webrtc");
    await routeOption(page, "hosted").getByRole("button").click();
    const dialog = page.getByRole("dialog", { name: "Use Build HTTPS tunnel?" });
    expect(await dialog.innerText()).toContain("TLS terminates at Cloudflare’s edge");
    await page.keyboard.press("Escape");
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("webrtc");
    const toggle = picker(page).getByRole("switch", { name: "Only use end-to-end encrypted connections" });
    expect(await toggle.isEnabled()).toBe(true);
    await toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
  }, { width: 760, height: 900 });
}, 30_000);

it.each([[1280, "light"], [1280, "dark"], [390, "light"], [390, "dark"]])(
  "keeps the failed Direct address and a way back to Automatic through retries at %s px in %s", async (width, theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const endpoint = {
        origin: "https://desk.tail1234.ts.net", option_id: "e6e10b13-dc44-46a4-8409-c98d24d24aa1",
        termination: "direct", endpoint_epoch: "epoch-1", enabled: true,
      };
      const device = { ...hostedDevice(true), pairing_generation: "a".repeat(64), http_endpoints: [endpoint] };
      const tunnelRequests = [];
      page.on("request", (request) => {
        if (request.url().startsWith(device.transport.origin)) tunnelRequests.push(request.method());
      });
      await openApp(page, basePath, { theme, hash: "#/device/workstation/settings/connection", devices: [device], fresh: true });
      // The same device can hold projects assigned to other spaces.
      await page.evaluate(async (deviceId) => {
        const { cache } = window.__layoutModules;
        const projects = [{ id: "hidden", project_id: "hidden", deviceId, name: "OtherSpaceOnly",
          space_id: "5158c012-b336-44a5-8826-023b2297bbfa", projectKey: deviceId + "/hidden" }];
        for (const kind of ["projects", "device-projects"]) {
          await cache.writeCached({ deviceId, kind, entityId: "" }, projects);
        }
      }, device.id);
      await page.route("**/api/devices/workstation/http-discovery", (route) => route.fulfill({ json: {
        ...endpoint, account_id: connectionAccount, device_id: device.id, pairing_generation: device.pairing_generation,
        issuer: new URL(route.request().url()).origin, challenge_id: "one", nonce: "test",
        resume_url: "/app/?bridge_discovery=one", expires_at: Date.now() / 1000 + 60,
      } }));
      const direct = routeOption(page, "direct-" + endpoint.option_id);
      await direct.getByRole("button").click();
      const problem = reviewCard(page);
      await problem.getByText(endpoint.origin, { exact: true }).waitFor();
      await problem.getByText("Can’t reach Workstation over Tailscale", { exact: true }).waitFor();
      await page.evaluate(() => window.__layoutModules.contexts.retryDeviceConnection("workstation").changed);
      expect(await problem.isVisible()).toBe(true);
      await problem.scrollIntoViewIfNeeded();
      await expectNoSidewaysScroll(page);
      expect(await problem.evaluate(node => node.outerHTML)).not.toContain("OtherSpaceOnly");
      await captureLayout(page, `pin-picker-${width}-${theme}.png`);
      await problem.getByRole("button", { name: "Try again" }).click();
      await direct.getByText("Selected").waitFor();
      await page.locator("#connection-status-button").click();
      const ring = page.locator(".connection-menu");
      await ring.getByText(endpoint.origin, { exact: true }).waitFor();
      await ring.getByText("Can’t reach Workstation over Tailscale", { exact: true }).waitFor();
      expect(await ring.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await ring.evaluate(node => node.outerHTML)).not.toContain("OtherSpaceOnly");
      await captureLayout(page, `pin-ring-${width}-${theme}.png`);
      expect(tunnelRequests).toEqual([]);
      expect(await ring.innerText()).toContain("Automatic can use this device’s tunnel");
      await ring.getByRole("button", { name: "Use Automatic" }).click();
      await routeOption(page, "automatic").getByText("Selected").waitFor();
      await problem.waitFor({ state: "hidden" });
      expect(await ring.getByText(/desk\.tail1234\.ts\.net/).count()).toBe(0);
    }, { width, height: 844, hasTouch: width === 390 });
  }, 30_000);

it.each(["switch", "pick"])("reports a failed %s without dialing when storage is unavailable", async (action) => {
  await session.withPage(async ({ page, basePath }) => {
    const device = hostedDevice(false);
    const requests = [];
    page.on("request", request => {
      if (request.url().startsWith(device.transport.origin)) requests.push(request.method());
    });
    await page.evaluate(() => { Object.defineProperty(window, "indexedDB", { value: undefined }); });
    await openApp(page, basePath, { hash: "#/device/workstation/settings/connection", devices: [device], fresh: true });
    const toggle = picker(page).getByRole("switch");
    if (action === "switch") await toggle.click();
    else {
      await routeOption(page, "hosted").getByRole("button").click();
      await page.getByRole("button", { name: "Use connection", exact: true }).click();
    }
    await picker(page).getByText(/Couldn’t save this choice. Browser storage is unavailable/).waitFor();
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
    expect(await savedOption(page).getAttribute("data-connection-choice")).toBe("automatic");
    expect(requests).toEqual([]);
  }, { width: 390, height: 800 });
}, 30_000);
