import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const connectionFixture = {
  name: "ring-connection-fixture", enforce: "pre",
  resolveId(source, importer) {
    if (!/\/src\/(?:connectionStatus|core\/(?:deviceConnections|connectionMenuRows))\.js$/.test(importer || "")) return null;
    if (/\/connection\.js$/.test(source)) return "\0ring-recovery";
    if (/\/deviceContexts\.js$/.test(source)) return "\0ring-contexts";
    return null;
  },
  load(id) {
    if (id === "\0ring-recovery") return `
      export const deviceRecoverySnapshot = () => [];
      export const onDeviceRecoveryChanged = () => () => {};`;
    if (id === "\0ring-contexts") return `
      export const liveContexts = () => window.ringContexts;
      export const knownDeviceContext = () => null;
      export const canAnswer = () => false;
      export const deviceContextIdentity = () => "";
      export const openedContext = (id) => window.ringContexts.find((context) => context.deviceId === id);
      export const onDeviceStateChanged = (paint) => {
        window.repaintConnectionMenu = paint;
        return () => { delete window.repaintConnectionMenu; };
      };`;
    return null;
  },
};

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [connectionFixture] });
}, 30_000);
afterAll(async () => session?.close());

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body[^>]*>([\s\S]*?)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");

async function openRing(page, basePath, { mode, entitled = false, styles = "", touch = false }) {
  await mountLayout(page, shell, { basePath, styles });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await loadBrowserModules(page, {
    app: "src/appState.js", ring: "src/connectionStatus.js", http: "src/core/httpConnections.js",
    endpoint: "src/core/httpEndpoint.js", icons: "src/core/icons.js",
  }, basePath);
  await page.evaluate(async ({ mode, entitled }) => {
    const { app, ring, http, endpoint, icons } = window.__layoutModules;
    const accountId = "10000000-0000-4000-8000-000000000061";
    const origin = "https://foobar.com:8443";
    const custom = "https://sample-user:sample-password@foobar.com:8443/some/long/path?query=1#fragment";
    document.querySelector("#nav-account").innerHTML = icons.ICON_SETTINGS;
    document.head.insertAdjacentHTML("beforeend", `<meta name="build-account-id" content="${accountId}">`);
    app.App.deviceTransportPolicy = { accountId, policyAware: true, tunnelAccess: entitled };
    app.App.devices = [{ id: "dev", name: "Development laptop", status: "online", transport: {
      source: entitled ? "hosted" : "personal", rtc_allowed: !entitled, reason: null, origin,
      assignment_revision: entitled ? 1 : null,
    } }];
    app.App.devices.push(
      { id: "relay", name: "Build workstation", status: "online" },
      { id: "offline", name: "Office desktop", status: "offline" },
    );
    await http.restoreHttpConnections();
    if (!entitled) await http.selectHttpConnection({ deviceId: "dev", origin });
    await http.rememberHttpTerminalMode("dev", mode, () => true);
    window.ringContexts = [
      { deviceId: "dev", session: {
        transport: "http",
        transportSource: entitled ? "hosted" : "manual",
        transportHostname: endpoint.httpEndpointHostname(custom),
        transportSelectionKey: http.deviceTransportFor("dev").key,
        terminalTransport: "wss",
      } },
      { deviceId: "relay", peerLink: { transportPath: () => "turn" } },
    ];
    ring.mountConnectionStatus();
  }, { mode, entitled });
  if (touch) await page.locator(".connection-status").tap({ timeout: 7000 });
  else await page.locator(".connection-status").click({ timeout: 7000 });
  await page.getByRole("group", { name: "Devices" }).waitFor({ state: "visible" });
}

async function expectVisibleLabel(page) {
  const geometry = await page.locator('.connection-menu [data-device="dev"] .md').evaluate((label) => {
    const range = document.createRange();
    range.selectNodeContents(label);
    const bounds = (box) => [box.left, box.top, box.right, box.bottom];
    return {
      menu: bounds(label.closest(".connection-menu").getBoundingClientRect()),
      viewport: [0, 0, document.documentElement.clientWidth, document.documentElement.clientHeight],
      text: [...range.getClientRects()].map(bounds),
    };
  });
  const inside = ([left, top, right, bottom], [minX, minY, maxX, maxY]) =>
    left >= minX && top >= minY && right <= maxX && bottom <= maxY;
  const detail = JSON.stringify(geometry);
  expect(inside(geometry.menu, geometry.viewport), detail).toBe(true);
  expect(geometry.text.length, detail).toBeGreaterThan(0);
  for (const line of geometry.text) expect(inside(line, geometry.menu), detail).toBe(true);
}

it.each([
  { width: 320, corner: "bottom-right", styles: "" },
  { width: 1280, corner: "bottom-right", styles: "" },
  { width: 320, corner: "top-left", styles: "#global-controls { display:none !important; } #status-tools { inset:0 auto auto 0; }" },
])("keeps the hostname and settings visible at $width px in the $corner corner", async ({ width, corner, styles }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "webrtc", styles, touch: width === 320 && corner === "bottom-right" });
    const row = page.locator('[data-device="dev"]');
    const label = row.locator(".md");
    expect(await label.textContent()).toBe("foobar.com");
    expect(await label.getAttribute("title")).toBe("foobar.com");
    expect(await row.ariaSnapshot()).not.toMatch(/sample-password|8443|long\/path|query=1|fragment/);
    expect(await row.locator(".connection-device-detail").textContent()).toBe("Terminal over WebRTC");
    const cog = row.getByRole("button", { name: "Settings for Development laptop" });
    expect(await cog.boundingBox()).toMatchObject({ width: 44, height: 44 });
    const ring = await page.locator(".connection-status").boundingBox();
    if (corner === "bottom-right") {
      expect(width - ring.x - ring.width).toBeLessThan(32);
      expect(480 - ring.y - ring.height).toBeLessThan(32);
    } else {
      expect(ring.x).toBeLessThan(32);
      expect(ring.y).toBeLessThan(32);
    }
    await captureLayout(page, `connection-ring-${width}-${corner}.png`);
    await expectVisibleLabel(page);
    if (width === 320 && corner === "bottom-right") {
      await page.locator("#root").tap();
      await page.locator(".connection-menu").waitFor({ state: "hidden" });
    }
  }, { width, height: 480, hasTouch: width === 320 });
}, 30_000);

it("updates the manual HTTPS label when terminal compatibility commits a WebRTC fallback", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss" });
    await captureLayout(page, "connection-ring-https.png");
    const label = page.locator('.connection-menu [data-device="dev"] .md');
    expect(await label.textContent()).toBe("foobar.com");
    await expectVisibleLabel(page);
    await page.evaluate(() => window.__layoutModules.http.rememberHttpTerminalMode("dev", "webrtc", () => true));
    expect(await label.textContent()).toBe("foobar.com");
    expect(await page.locator(".connection-device-detail").textContent()).toBe("Terminal over WebRTC");
    await expectVisibleLabel(page);
    await page.setViewportSize({ width: 1280, height: 480 });
    await expect.poll(async () => {
      const ring = await page.locator(".connection-status").boundingBox();
      const menu = await page.getByRole("group", { name: "Devices" }).boundingBox();
      return Math.abs(ring.x + ring.width - menu.x - menu.width);
    }).toBeLessThan(2);
    await expectVisibleLabel(page);
  }, { width: 320, height: 480 });
}, 30_000);

it("never labels entitled HTTPS as a WebRTC fallback when terminal compatibility requires an update", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss", entitled: true });
    const label = page.locator('.connection-menu [data-device="dev"] .md');
    expect(await label.textContent()).toBe("Tunnel");

    const cachedMode = await page.evaluate(async () => {
      const { http } = window.__layoutModules;
      await http.rememberHttpTerminalMode("dev", "update_required", () => true);
      return http.cachedTerminalTransport("dev");
    });
    expect(cachedMode).toBe("update_required");
    expect(await label.textContent()).toBe("Tunnel");
    await expectVisibleLabel(page);
  }, { width: 320, height: 480 });
}, 30_000);

it("replaces the active hostname with Tunnel and WebRTC while keeping keyboard focus", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "webrtc" });
    const button = page.locator(".connection-status");
    const menu = page.getByRole("group", { name: "Devices" });
    const cog = menu.getByRole("button", { name: "Settings for Development laptop" });
    await button.focus();
    await page.keyboard.press("ArrowDown");
    expect(await menu.locator('[data-device-overview="dev"]').evaluate((element) => document.activeElement === element)).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await cog.evaluate((element) => document.activeElement === element)).toBe(true);
    await captureLayout(page, "connection-ring-keyboard.png");

    for (const next of ["Tunnel", "WebRTC"]) {
      await page.evaluate((next) => {
        const context = window.ringContexts[0];
        context.session = next === "Tunnel" ? { transport: "http", transportSource: "hosted", transportSelectionKey: "hosted-opening", terminalTransport: "wss" } : undefined;
        context.peerLink = next === "WebRTC" ? { transportPath: () => "direct" } : undefined;
        window.repaintConnectionMenu();
      }, next);
      expect(await menu.locator('[data-device="dev"] .md').textContent()).toBe(next);
      expect(await menu.ariaSnapshot()).not.toMatch(/foobar.com|Terminal over WebRTC/);
      expect(await cog.evaluate((element) => document.activeElement === element)).toBe(true);
    }

    await page.keyboard.press("End");
    expect(await menu.getByRole("button", { name: "App settings" })
      .evaluate((element) => document.activeElement === element)).toBe(true);
    await page.keyboard.press("ArrowUp");
    expect(await page.getByRole("button", { name: "Settings for Office desktop" })
      .evaluate((element) => document.activeElement === element)).toBe(true);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    expect(await button.evaluate((element) => document.activeElement === element)).toBe(true);
  }, { width: 1280, height: 700 });
}, 30_000);

const shadeOf = (link) => link.evaluate((element) => getComputedStyle(element).boxShadow);
const backgroundOf = (row) => row.evaluate((element) => getComputedStyle(element).backgroundColor);
const centreOf = async (locator) => {
  const box = await locator.boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
};

it("colours the whole hovered row once, with no shade of the link's own", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss" });
    const row = page.locator('.connection-menu [data-device="relay"]');
    const link = row.getByRole("link", { name: "Build workstation", exact: true });
    const resting = await backgroundOf(row);

    for (const part of [link, row.locator(".connection-device-readings")]) {
      await page.mouse.move(1, 1);
      await expect.poll(() => backgroundOf(row)).toBe(resting);
      await page.mouse.move(...await centreOf(part));
      await expect.poll(() => backgroundOf(row)).not.toBe(resting);
      await captureLayout(page, "connection-row-hover.png");
      expect(await shadeOf(link)).toBe("none");
    }

  }, { width: 640, height: 480 });
}, 30_000);

it("cuts a long name short without a tooltip, before and after a repaint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss" });
    const row = page.locator('.connection-menu [data-device="relay"]');
    const link = row.getByRole("link", { name: "Build workstation", exact: true });
    expect(await link.getAttribute("title")).toBeNull();
    await page.evaluate(() => {
      window.__layoutModules.app.App.devices[1].name = "Build workstation with a name far too long for one row of the menu, even at its widest on a phone held sideways";
      window.repaintConnectionMenu();
    });
    const renamed = row.getByRole("link", { name: /^Build workstation with a name far too long/ });
    await renamed.waitFor();
    expect(await renamed.getAttribute("title")).toBeNull();
    expect(await renamed.evaluate((element) => ({
      cut: element.scrollWidth > element.clientWidth,
      overflow: getComputedStyle(element).textOverflow,
      describes: document.getElementById(element.getAttribute("aria-describedby")) ===
        element.closest(".mi").querySelector(".connection-device-readings"),
    }))).toEqual({ cut: true, overflow: "ellipsis", describes: true });
  }, { width: 640, height: 480 });
}, 30_000);

it.each([
  { part: "name", selector: "[data-device-overview]", opens: "#/device/relay/overview" },
  { part: "readings", selector: ".connection-device-readings", opens: "#/device/relay/overview" },
  { part: "gear", selector: "[data-settings-device]", opens: "#/device/relay/settings" },
])("opens $opens from a press on the row's $part", async ({ part, selector, opens }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss" });
    const row = page.locator('.connection-menu [data-device="relay"]');
    await page.mouse.move(...await centreOf(row.locator(selector)));
    await page.mouse.down();
    const shaded = await row.locator("[data-device-overview]").evaluate((element) => ({
      link: getComputedStyle(element).boxShadow !== "none",
      row: getComputedStyle(element, "::after").boxShadow !== "none",
    }));
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 2000 }).toBe(opens);
    expect(shaded).toEqual({ link: false, row: part !== "gear" });
  }, { width: 640, height: 480 });
}, 30_000);

it("outlines the whole row for keyboard focus on its link", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openRing(page, basePath, { mode: "wss" });
    await page.locator(".connection-status").focus();
    await page.keyboard.press("ArrowDown");
    const link = page.locator('[data-device-overview="dev"]');
    expect(await link.evaluate((element) => {
      const ring = getComputedStyle(element, "::after");
      const row = element.closest(".mi");
      return {
        focused: element.matches(":focus-visible"), style: ring.outlineStyle, width: ring.outlineWidth,
        coversRow: parseFloat(ring.width) === row.clientWidth && Math.abs(parseFloat(ring.height) - row.getBoundingClientRect().height) < 1,
      };
    })).toEqual({ focused: true, style: "solid", width: "2px", coversRow: true });
  }, { width: 640, height: 480 });
}, 30_000);
