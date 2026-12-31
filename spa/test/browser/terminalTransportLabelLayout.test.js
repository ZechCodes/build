import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

// The real overlays a terminal pane carries — the touch key bar, the
// reconnecting chip and the negotiated transport label — mounted by their own
// modules. Seed the saved compatibility and stand in for the socket status.
const labelFixture = {
  name: "terminal-transport-label-fixture", enforce: "pre",
  resolveId(source, importer) {
    if (source === "../terminal/manager.js" && importer?.endsWith("/src/core/surfaceTabs.js")) return "\0label-socket";
    return null;
  },
  load(id) {
    if (id !== "\0label-socket") return null;
    return `
      export const subscribeTerminalStatus = (fn) => { fn(window.__status); return () => {}; };
      export const terminalDeviceId = () => "dev-http";
      export const terminalManager = () => ({});`;
  },
};

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [labelFixture] });
}, 30_000);
afterAll(async () => session?.close());

const WIDTHS = [320, 390, 1280];
const THEMES = ["light", "dark"];

/** A real terminal pane (ghostty on .term-screen, the key bar below it on
 *  touch), with the connection overlay and the label attached after, as their
 *  callers do. */
async function mountPane(page, basePath, { width, theme, keys, status }) {
  await page.setViewportSize({ width, height: 420 });
  await mountLayout(page, '<div class="termpane" id="pane"></div>', {
    basePath, styles: "body { margin:0; } #pane { width:100vw; height:320px; }",
  });
  await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
  await loadBrowserModules(page, {
    app: "src/appState.js", tabs: "src/core/surfaceTabs.js", pane: "src/terminal/pane.js", http: "src/core/httpConnections.js",
  }, basePath);
  return page.evaluate(async ({ keys, status }) => {
    const { tabs, pane: terminalPane, http } = window.__layoutModules;
    const pane = document.getElementById("pane");
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="10000000-0000-4000-8000-000000000060">');
    window.__layoutModules.app.App.devices = [{ id: "dev-http" }];
    await http.restoreHttpConnections();
    await http.selectHttpConnection({ deviceId: "dev-http", origin: "https://127.0.0.1:8443" });
    await http.rememberHttpTerminalMode("dev-http", "webrtc", () => true);
    window.__status = status;
    await terminalPane.mountTerminalPane(pane, {
      attach: async () => {}, input: async () => {}, resize: async () => {}, isTouchDevice: () => keys,
    });
    tabs.attachConnectionOverlay(pane);
    tabs.attachTransportLabel(pane, "dev-http");
    const box = (node) => (node && !node.hidden ? node.getBoundingClientRect().toJSON() : null);
    const label = pane.querySelector(".term-transport");
    // Measure the label's painted text, not its box: the box may be zero-height
    // with the text overflowing it.
    const ink = document.createRange();
    ink.selectNodeContents(label);
    // The label never takes pointer events, so hit-test it as if it did: what
    // answers at its centre is whatever is painted over it.
    label.style.pointerEvents = "auto";
    const { x, y, width, height } = ink.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    label.style.pointerEvents = "";
    return {
      pane: box(pane), screen: box(pane.querySelector(".term-screen")), keys: box(pane.querySelector(".termkeys")),
      chip: box(pane.querySelector(".term-conn")), label: ink.getBoundingClientRect().toJSON(),
      labelBox: box(label),
      hit: label.contains(hit) ? "label" : hit?.className || String(hit),
    };
  }, { keys, status });
}

/** Every accessible node named "Terminal input", with the value a screen
 *  reader would announce for it. */
async function terminalInputs(page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  await cdp.detach();
  return nodes.filter((node) => node.name?.value === "Terminal input")
    .map((node) => ({ role: node.role?.value, value: node.value?.value ?? "" }));
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const inside = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right
  && inner.top >= outer.top && inner.bottom <= outer.bottom;

it("shows the transport label uncovered, clear of the key bar and the reconnecting chip, at every width and theme", async () => {
  await session.withPage(async ({ page, basePath }) => {
    for (const width of WIDTHS) {
      for (const theme of THEMES) {
        for (const keys of [true, false]) {
          const where = `${width}px ${theme} ${keys ? "touch keys" : "no keys"}`;
          const shape = await mountPane(page, basePath, { width, theme, keys, status: "disconnected" });
          const detail = `${where}: ${JSON.stringify(shape)}`;
          expect(shape.chip, where).not.toBeNull();
          expect(shape.hit, detail).toBe("label");
          expect(overlaps(shape.chip, shape.label), detail).toBe(false);
          expect(inside(shape.label, shape.pane), detail).toBe(true);
          expect(shape.label.bottom, detail).toBeLessThanOrEqual(shape.screen.bottom);
          if (keys) expect(overlaps(shape.keys, shape.label), detail).toBe(false);
          expect(shape.screen.right - shape.label.right, where).toBeCloseTo(12, 0);
          await captureLayout(page, `terminal-transport-${width}-${theme}-${keys ? "keys" : "nokeys"}.png`);
        }
      }
    }
  });
}, 120_000);

it("puts the label in the same place whether or not the chip shows", async () => {
  await session.withPage(async ({ page, basePath }) => {
    for (const width of WIDTHS) {
      const quiet = await mountPane(page, basePath, { width, theme: "light", keys: true, status: "connected" });
      const offline = await mountPane(page, basePath, { width, theme: "light", keys: true, status: "disconnected" });
      expect(quiet.chip, `${width}px`).toBeNull();
      expect(quiet.screen.bottom - quiet.labelBox.bottom, `${width}px`).toBeCloseTo(8, 0);
      expect(offline.label, `${width}px`).toEqual(quiet.label);
    }
  });
}, 120_000);

it("keeps the label out of the terminal input a screen reader announces", async () => {
  await session.withPage(async ({ page, basePath }) => {
    for (const keys of [true, false]) {
      const shape = await mountPane(page, basePath, { width: 390, theme: "light", keys, status: "connected" });
      expect(shape.label, `keys ${keys}`).not.toBeNull();
      const inputs = await terminalInputs(page);
      expect(inputs.some((input) => input.role === "textbox"), `keys ${keys}: ${JSON.stringify(inputs)}`).toBe(true);
      for (const input of inputs) expect(input.value, `keys ${keys}: ${JSON.stringify(input)}`).toBe("");
    }
  });
}, 120_000);
