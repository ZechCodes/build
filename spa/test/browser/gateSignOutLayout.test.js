import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { downloadsPayload } from "../downloadsFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => { await session?.close(); });

it.each([390, 1280])("keeps device status above the waiting screen's connection picker at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    const devices = [{ id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "online",
      transport: { source: "hosted", build_webrtc: false, rtc_allowed: false, origin: "https://workstation.example", assignment_revision: 1 },
    }];
    await page.route("**/api/devices", route => route.fulfill({ json: { devices } }));
    await mountLayout(page, body, { basePath });
    await loadBrowserModules(page, {
      gate: "src/views/gate.js", ring: "src/connectionStatus.js", connections: "src/core/httpConnections.js",
      choices: "src/core/connectionChoices.js", ui: "src/core/localUiState.js",
    }, basePath);
    await page.evaluate(async (device) => {
      const { gate, ring, connections, choices, ui } = window.__layoutModules;
      // A ready tunnel now works automatically unless this pairing requires encryption.
      const account = document.createElement("meta");
      account.name = "build-account-id";
      account.content = crypto.randomUUID();
      document.head.append(account);
      const address = ui.uiAddress({ entityId: account.content, view: "account", kind: "connection-choices" });
      await ui.updateUiState(address, () => [{
        deviceId: device.id, pairing: choices.pairingOf(device), choice: { id: "automatic-e2ee" },
      }]);
      await connections.restoreHttpConnections();
      ring.mountConnectionStatus();
      await gate.boot();
    }, devices[0]);
    const connection = page.getByRole("button", { name: "Connection", exact: true });
    expect(await connection.count()).toBe(1);
    expect(await page.locator("#waittitle").textContent()).toBe("Choose a connection");
    expect(await page.locator("#waitintro").textContent()).toContain("No end-to-end encrypted connection");
    expect(await page.locator("#watchmsg").textContent()).not.toContain("come online");
    await captureLayout(page, `hosted-only-waiting-${width}.png`);
    await connection.click();
    const dialog = page.getByRole("dialog", { name: "Connection options" });
    await dialog.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === "wait-transport-title");
    expect(await dialog.getByRole("button", { name: "Build HTTPS tunnel", exact: true }).getAttribute("aria-disabled")).toBe("false");
    expect(await dialog.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    await captureLayout(page, `hosted-only-picker-${width}.png`);
    const status = page.locator("#connection-status-button");
    expect(await status.evaluate(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    await status.click();
    await page.getByRole("group", { name: "Devices and settings" }).waitFor();
    expect(await dialog.isVisible()).toBe(true);
  }, { width, height: 700, hasTouch: width === 390 });
}, 40_000);

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"]) {
    it.each(["welcome", "settings"])(`keeps %s Sign out visible without scrolling at ${width}px in ${theme}`, async (surface) => {
      await session.withPage(async ({ page, basePath }) => {
        const devices = surface === "welcome" ? [] : [
          { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" },
        ];
        await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
        await page.route("**/app/downloads", (route) => route.fulfill({ json: downloadsPayload() }));
        await mountLayout(page, body, { basePath });
        await loadBrowserModules(page, {
          gate: "src/views/gate.js",
          app: "src/app.js", cache: "src/core/localCache.js",
        }, basePath);
        await page.evaluate(async ({ theme, surface, devices }) => {
          document.documentElement.dataset.theme = theme;
          const { gate, app, cache } = window.__layoutModules;
          if (surface === "welcome") await gate.boot();
          else {
            await cache.writeCached(cache.DEVICES_ADDRESS, devices);
            Object.assign(app.App, { devices, gated: false, route: { name: "account", page: "settings", section: "account" } });
            app.render();
          }
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }, { theme, surface, devices });

        const signOut = page.getByRole("link", { name: "Sign out", exact: true });
        await signOut.waitFor();
        expect(await signOut.count()).toBe(1);
        const bounds = await signOut.boundingBox();
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.y + bounds.height).toBeLessThan(700);
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        expect(await signOut.getAttribute("class")).not.toContain("primary");
        if (surface === "welcome") {
          expect(await page.locator("#ocode").evaluate((input) => document.activeElement === input)).toBe(true);
          expect(await page.locator("#root").evaluate((root) => root.scrollTop)).toBe(0);
        }
        await captureLayout(page, `${surface}-sign-out-${width}-${theme}.png`);

        // Follow the real link without contacting an auth server or pairing a device.
        await page.route("**/auth/logout", (route) => route.fulfill({
          contentType: "text/html", body: "<h1>Log out of Build?</h1>",
        }));
        await signOut.click();
        expect(new URL(page.url()).pathname).toBe("/auth/logout");
      }, { width, height: 700, hasTouch: width === 390 });
    });
  }
}
