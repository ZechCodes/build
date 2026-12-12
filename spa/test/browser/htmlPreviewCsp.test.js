import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { productionCsp } from "./productionCsp.mjs";

const image = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="green"/></svg>';

it("renders sandboxed HTML from Files and review Files under production CSP", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const origin = new URL(page.url()).origin;
    const previewUrl = `${origin}/html-preview-csp`;
    const documentBytes = Buffer.from(`<!doctype html>
      <style>#preview-marker { width: 123px; }</style>
      <p id="preview-marker">Café &amp; 雪</p>
      <img id="data-image" src="data:image/svg+xml;base64,${Buffer.from(image).toString("base64")}">
      <img src="/preview-probe-image">
      <img src="${origin}/preview-probe-absolute">
      <link rel="stylesheet" href="/preview-probe-style">
      <script>document.body.dataset.scriptRan = "inline";</script>
      <script src="${origin}/preview-probe.js"></script>
      <a href="/preview-probe-top" target="_top">Open top link</a>
      <form action="/preview-probe-form"><button>Submit form</button></form>`, "utf8");
    await page.route(previewUrl, (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": productionCsp },
      body: `<!doctype html><body data-size="${documentBytes.length}" data-content="${documentBytes.toString("base64")}">
        <main id="files"></main><section id="review"></section><section id="review-paged"></section>
        <script type="module" src="${basePath}test/browser/fixtures/htmlPreviewCsp.js"></script>
      </body>`,
    }));
    await page.route(`${origin}/preview-probe.js`, (route) => route.fulfill({
      contentType: "text/javascript", body: 'document.body.dataset.scriptRan = "external";',
    }));
    const appRequests = [];
    await page.route(`${origin}/preview-probe-*`, (route) => {
      appRequests.push(route.request().url());
      return route.fulfill({ status: 204 });
    });

    const response = await page.goto(previewUrl);
    expect(response.headers()["content-security-policy"]).toBe(productionCsp);
    for (const host of ["files", "review", "review-paged"]) {
      const iframe = page.locator(`#${host} iframe.fhtml`);
      const frame = iframe.contentFrame();
      const marker = await frame.locator("#preview-marker").evaluate((element) => ({
        text: element.textContent, width: element.getBoundingClientRect().width, origin: window.origin,
      }), null, { timeout: 5_000 });
      expect(marker, host).toEqual({ text: "Café & 雪", width: 123, origin: "null" });
      expect(await iframe.getAttribute("sandbox")).toBe("");
      expect(await iframe.evaluate((element) => element.contentDocument)).toBeNull();
      expect(await frame.locator("body").getAttribute("data-script-ran")).toBeNull();
      expect(await frame.locator("#data-image").evaluate(async (image) => {
        await image.decode();
        return image.naturalWidth;
      })).toBe(32);
      await frame.getByRole("link", { name: "Open top link" }).click();
      await frame.getByRole("button", { name: "Submit form" }).click();
      expect(page.url()).toBe(previewUrl);
      expect(appRequests).toEqual([]);
    }
  });
}, 30_000);
