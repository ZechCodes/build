import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession();
const text = "console sample";
const bracketed = (value) => `\x1b[200~${value}\x1b[201~`;

async function mountConsole(page, basePath, { snapshot = false } = {}) {
  await mountLayout(page, '<div id="console"></div>', {
    basePath, styles: "#console { display: flex; height: 300px; width: 600px; }",
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await loadBrowserModules(page, { pane: "src/terminal/pane.js" }, basePath);
  await page.evaluate(async ({ text, snapshot }) => {
    const { mountTerminalPane } = window.__layoutModules.pane;
    window.terminalInput = [];
    const pane = await mountTerminalPane(document.querySelector("#console"), {
      attach: ({ onSnapshot, onOutput }) => new Promise((resolve) => {
        const frame = "\r\n\r\n" + text;
        if (snapshot) {
          onOutput("\x1b[?1049h\x1b[?2004hOld screen\x1b]2;incomplete title");
          onSnapshot(frame, resolve);
        } else {
          onOutput(frame, resolve);
        }
      }),
      input: async (data) => { window.terminalInput.push(data); },
      resize: async () => {},
    });
    window.consoleTerminal = pane.terminal;
  }, { text, snapshot });
}

async function selectConsoleText(page) {
  const { x, y, width, height } = await page.locator("#console canvas").evaluate((canvas) => {
    const { x, y } = canvas.getBoundingClientRect();
    const { width, height } = window.consoleTerminal.renderer.getMetrics();
    return { x, y, width, height };
  });
  const row = y + height * 2.5;
  await page.mouse.move(x + width * 0.5, row);
  await page.mouse.down();
  await page.mouse.move(x + width * (text.length - 0.5), row, { steps: 4 });
  await page.mouse.up();
  expect(await page.evaluate(() => window.consoleTerminal.getSelection())).toBe(text);
  // ghostty-web already tries to copy on mouseup. Replace that value so only
  // the actual keyboard copy can satisfy the clipboard assertion.
  await page.evaluate(() => navigator.clipboard.writeText("clipboard before shortcut"));
}

it.each([
  ["Control+c", false, false],
  ["Control+Shift+C", true, true],
  ["Meta+c", true, false],
])("copies a canvas selection with %s, pastes it, then interrupts with Ctrl+C", async (copy, mouseTracking, shiftDrag) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConsole(page, basePath);
    if (mouseTracking) {
      expect(await page.evaluate(() => {
        window.consoleTerminal.write("\x1b[?1000h\x1b[?1006h");
        return window.consoleTerminal.hasMouseTracking();
      })).toBe(true);
    }
    if (shiftDrag) await page.keyboard.down("Shift");
    await selectConsoleText(page);
    if (shiftDrag) await page.keyboard.up("Shift");
    await page.keyboard.press(copy);
    await expect.poll(() => page.evaluate(async () => ({
      clipboard: await navigator.clipboard.readText(), input: window.terminalInput,
    }))).toEqual({ clipboard: text, input: [] });

    await page.keyboard.press("Control+v");
    await expect.poll(() => page.evaluate(() => window.terminalInput)).toEqual([text]);

    if (copy !== "Control+c") {
      await page.evaluate(() => window.consoleTerminal.clearSelection());
    }
    expect(await page.evaluate(() => window.consoleTerminal.hasSelection())).toBe(false);
    await page.keyboard.press("Control+c");
    expect(await page.evaluate(() => window.terminalInput)).toEqual([text, "\x03"]);
  });
});

it("pastes each shortcut once and applies bracketed paste to the browser's paste event", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConsole(page, basePath);
    await page.evaluate(() => navigator.clipboard.writeText("one\ntwo"));
    await page.keyboard.press("Control+v");
    await expect.poll(() => page.evaluate(() => window.terminalInput)).toEqual(["one\ntwo"]);

    // Exercise the emulator's hidden textarea as well as the terminal host.
    await page.locator("#console textarea").focus();
    await page.evaluate(() => window.consoleTerminal.write("\x1b[?2004h"));
    await page.keyboard.press("Control+Shift+V");
    const expected = ["one\ntwo", bracketed("one\ntwo")];
    await expect.poll(() => page.evaluate(() => window.terminalInput)).toEqual(expected);
    await page.keyboard.press("Meta+v");
    await expect.poll(() => page.evaluate(() => window.terminalInput)).toEqual([...expected, bracketed("one\ntwo")]);
  });
});

it("selects the mounted snapshot's rendered text", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConsole(page, basePath, { snapshot: true });
    expect(await page.evaluate(() => ({
      screen: window.consoleTerminal.buffer.active.type,
      bracketedPaste: window.consoleTerminal.getMode(2004),
    }))).toEqual({ screen: "normal", bracketedPaste: false });
    await selectConsoleText(page);
  });
});
