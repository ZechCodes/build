import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { serveHtmlPreviewPage, serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";

const image = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="green"/></svg>';
const fixtureDocument = `<!doctype html><body>
  <main id="files"></main><section id="review"></section><section id="review-paged"></section>
  <script type="module" src="/app/static/test/browser/fixtures/htmlPreviewCsp.js"></script>
</body>`;

it("renders sandboxed HTML from Files and review Files under production CSP", async () => {
  await withLayoutPage(async ({ page }) => {
    const origin = new URL(page.url()).origin;
    const previewUrl = `${origin}/html-preview-csp`;
    await serveHtmlPreviewShell(page);
    const documentBytes = Buffer.from(`<!doctype html>
      <style>#preview-marker { width: 123px; }</style>
      <p id="preview-marker">Café &amp; 雪</p>
      <img id="data-image" src="data:image/svg+xml;base64,${Buffer.from(image).toString("base64")}">
      <img src="/preview-probe-image">
      <img src="${origin}/preview-probe-absolute">
      <link rel="stylesheet" href="/preview-probe-style">
      <script>
        document.body.dataset.scriptRan = "inline";
        try { void top.document.body; document.body.dataset.parentAccess = "allowed"; }
        catch (error) { document.body.dataset.parentAccess = error.name; }
        fetch("/preview-probe-fetch").then(
          () => { document.body.dataset.fetch = "allowed"; },
          () => { document.body.dataset.fetch = "blocked"; }
        );
      </script>
      <script src="${origin}/preview-probe.js"></script>
      <button onclick="this.textContent = 'Handler ran'">Run handler</button>
      <button onclick="location.assign('/preview-probe-self')">Navigate preview</button>
      <a href="/preview-probe-relative-link">Open relative link</a>
      <a href="${origin}/preview-probe-absolute-link">Open absolute link</a>
      <a href="/preview-probe-top" target="_top">Open top link</a>
      <form action="/preview-probe-form"><button>Submit form</button></form>`, "utf8");
    await serveHtmlPreviewPage(page, previewUrl, fixtureDocument);
    await page.route(`${origin}/html-preview-file`, (route) => route.fulfill({
      json: { size: documentBytes.length, pageEnd: documentBytes.indexOf("é") + 1, content_b64: documentBytes.toString("base64") },
    }));
    const appRequests = [];
    await page.route((url) => url.origin === origin && (url.pathname === "/preview-probe.js" || url.pathname.startsWith("/preview-probe-")), (route) => {
      const url = route.request().url();
      appRequests.push(url);
      if (url === `${origin}/preview-probe.js`) return route.fulfill({
        contentType: "text/javascript", body: 'document.body.dataset.scriptRan = "external";',
      });
      return route.fulfill({ status: 204 });
    });
    await page.route(`${origin}/preview-sentinel`, (route) => route.fulfill({ status: 204 }));
    // Wait for a known request to reach the observer before checking for a
    // late navigation or reloading the page.
    const waitForSentinel = async () => {
      const status = await page.evaluate(async () => (await fetch("/preview-sentinel", { cache: "no-store" })).status);
      expect(status).toBe(204);
    };

    const response = await page.goto(previewUrl);
    expect(response.headers()["content-security-policy"]).toContain(`frame-src ${origin}/app/static/html-preview-shell-v1.html;`);
    const hosts = ["files", "review", "review-paged"];
    for (const host of hosts) {
      const iframe = page.locator(`#${host} iframe.fhtml`);
      const child = iframe.contentFrame().locator("iframe");
      const frame = child.contentFrame();
      const marker = await frame.locator("#preview-marker").evaluate((element) => ({
        text: element.textContent, width: element.getBoundingClientRect().width, origin: window.origin,
      }), null, { timeout: 5_000 });
      expect(marker, host).toEqual({ text: "Café & 雪", width: 123, origin: "null" });
      expect(await iframe.getAttribute("sandbox")).toBe("allow-scripts");
      expect(await child.getAttribute("sandbox")).toBe("allow-scripts");
      expect(await iframe.evaluate((element) => element.contentDocument)).toBeNull();
      await expect.poll(() => frame.locator("body").getAttribute("data-script-ran"), { timeout: 1_500 }).toBe("inline");
      expect(await frame.locator("body").getAttribute("data-parent-access")).toBe("SecurityError");
      await expect.poll(() => frame.locator("body").getAttribute("data-fetch")).toBe("blocked");
      await frame.getByRole("button", { name: "Run handler" }).click();
      expect(await frame.getByRole("button", { name: "Handler ran" }).count()).toBe(1);
      expect(await frame.locator("#data-image").evaluate(async (image) => {
        await image.decode();
        return image.naturalWidth;
      })).toBe(32);
      await frame.getByRole("link", { name: "Open top link" }).click();
      await frame.getByRole("button", { name: "Submit form" }).click();
      expect(page.url()).toBe(previewUrl);
    }
    await waitForSentinel();
    for (const name of ["Open relative link", "Open absolute link", "Navigate preview"]) {
      // Each navigation has its own preview document to start from.
      await page.reload();
      for (const host of hosts) {
        const frame = page.frameLocator(`#${host} iframe.fhtml`).frameLocator("iframe");
        await frame.getByText(name, { exact: true }).click();
      }
      await waitForSentinel();
    }
    expect(appRequests).toEqual([]);
  });
}, 30_000);
