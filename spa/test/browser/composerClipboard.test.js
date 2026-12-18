import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

async function mountComposer(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="chat"></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/surfaces.css");
      body { display: block; padding: 24px; } #chat { max-width: 560px; }`,
  });
  await loadBrowserModules(page, { composer: "src/core/composer.js" }, basePath);
  await page.evaluate(() => {
    const { composerHtml, mountComposerAttachments } = window.__layoutModules.composer;
    const host = document.querySelector("#chat");
    window.uploads = [];
    let attachments = [];
    window.paintComposer = () => {
      host.innerHTML = composerHtml({ inputId: "draft", sendId: "send", attachable: true });
      mountComposerAttachments(host, {
        ids: { input: "draft", send: "send" },
        readAttachments: () => attachments,
        writeAttachments: (next) => { attachments = next; },
        upload: async (file, contentBase64) => {
          window.uploads.push(contentBase64);
          return { name: file.name, size: file.size, mime: file.type, path: `uploads/${window.uploads.length}` };
        },
      });
    };
    window.paintComposer();
  });
}

it("attaches each file in a mixed Chromium paste once despite differing wrapper timestamps", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountComposer(page, basePath);
    await page.evaluate(() => {
      const clipboard = new DataTransfer();
      const options = { type: "image/png", lastModified: 1700000000000 };
      for (const payload of ["one", "two"]) {
        clipboard.items.add(new File([payload], "image.png", options));
      }
      clipboard.items.add("image.png", "text/plain");
      const prototype = DataTransferItem.prototype;
      const getAsFile = prototype.getAsFile;
      // Chromium can synthesize a fresh timestamp when getAsFile wraps a clipboard bitmap.
      prototype.getAsFile = function () {
        const file = getAsFile.call(this);
        return file && new File([file], file.name, { ...options, lastModified: file.lastModified + 1 });
      };
      try {
        document.querySelector("#draft").dispatchEvent(new ClipboardEvent("paste", {
          clipboardData: clipboard, bubbles: true, cancelable: true,
        }));
      } finally {
        prototype.getAsFile = getAsFile;
      }
    });
    expect(await page.locator(".composer-chip").count()).toBe(2);
    await expect.poll(() => page.evaluate(() => window.uploads.map((payload) => atob(payload)).sort())).toEqual(["one", "two"]);
    expect(await page.locator("#draft").inputValue()).toBe("");
  });
});

it("uploads one image per trusted clipboard paste across a composer repaint", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountComposer(page, basePath);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 48;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#2a824f";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const png = await new Promise((resolve) => canvas.toBlob(resolve));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      window.pastes = [];
      document.querySelector("#chat").addEventListener("paste", (event) => {
        window.pastes.push(event.isTrusted);
      });
    });
    const field = page.locator("#draft");
    const chips = page.locator(".composer-chip");

    await field.press("ControlOrMeta+v");
    expect(await chips.count()).toBe(1);
    await expect.poll(() => page.evaluate(() => window.uploads.length)).toBe(1);
    await page.locator(".composer-chip.ready").waitFor();
    await captureLayout(page, "composer-clipboard.png");

    await page.evaluate(() => window.paintComposer());
    await field.press("ControlOrMeta+v");
    expect(await chips.count()).toBe(2);
    await expect.poll(() => page.evaluate(() => window.uploads.length)).toBe(2);
    expect(await page.evaluate(() => window.uploads[0] === window.uploads[1])).toBe(true);

    await page.evaluate(() => navigator.clipboard.writeText("short text"));
    await field.press("ControlOrMeta+v");
    expect(await field.inputValue()).toBe("short text");
    expect(await chips.count()).toBe(2);
    expect(await page.evaluate(() => window.pastes)).toEqual([true, true, true]);
  }, { width: 610, height: 210 });
});
