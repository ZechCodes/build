import { createSocket } from "node:dgram";
import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { serveHtmlPreviewPage, serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";

const image = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="green"/></svg>';
const fixtureDocument = `<!doctype html><body>
  <main id="files"></main><section id="review"></section><section id="review-paged"></section>
  <script type="module" src="/app/static/test/browser/fixtures/htmlPreviewCsp.js"></script>
</body>`;
const previewHosts = ["files", "review", "review-paged"];

async function withUdpListener(check) {
  const socket = createSocket("udp4");
  const packets = [];
  socket.on("message", (bytes, remote) => packets.push({
    bytes: bytes.length, address: remote.address, port: remote.port,
  }));
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => {
      socket.removeListener("error", reject);
      resolve();
    });
  });
  try {
    return await check({ port: socket.address().port, packets });
  } finally {
    await new Promise((resolve) => socket.close(resolve));
  }
}

it("renders cached HTML without scripts when the shell is unavailable", async () => {
  await withLayoutPage(async ({ page }) => {
    const origin = new URL(page.url()).origin;
    const previewUrl = `${origin}/html-preview-offline`;
    const bytes = Buffer.from('<p id="cached">Café &amp; 雪</p><script>document.body.dataset.ran = "yes";</script><img src="/offline-preview-probe">');
    await serveHtmlPreviewPage(page, previewUrl, fixtureDocument);
    await page.route(`${origin}/html-preview-file`, (route) => route.fulfill({
      json: { size: bytes.length, pageEnd: bytes.indexOf("é") + 1, content_b64: bytes.toString("base64") },
    }));
    await page.route("**/html-preview-shell-v*.html", (route) => route.abort("internetdisconnected"));
    const requests = [];
    await page.route(`${origin}/offline-preview-probe`, (route) => {
      requests.push(route.request().url());
      return route.fulfill({ status: 204 });
    });
    await page.goto(previewUrl);
    for (const host of previewHosts) {
      const fallback = page.locator(`#${host} iframe.fhtml-static`);
      const document = fallback.contentFrame().frameLocator("iframe");
      expect(await document.locator("#cached").textContent({ timeout: 2_000 })).toBe("Café & 雪");
      expect(await fallback.getAttribute("sandbox")).toBe("");
      expect(await document.locator("body").getAttribute("data-ran")).toBeNull();
    }
    expect(requests).toEqual([]);
  });
}, 15_000);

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
        try { void localStorage.length; document.body.dataset.storage = "allowed"; }
        catch (error) { document.body.dataset.storage = error.name; }
        if (typeof RTCPeerConnection === "undefined") {
          try { new RTCPeerConnection(); }
          catch (error) { document.body.dataset.webRtc = error.name; }
        }
        fetch("/preview-probe-fetch").then(
          () => { document.body.dataset.fetch = "allowed"; },
          () => { document.body.dataset.fetch = "blocked"; }
        );
      </script>
      <script src="${origin}/preview-probe.js"></script>
      <iframe title="Nested probe" srcdoc="&lt;p&gt;Nested preview&lt;/p&gt;&lt;script&gt;document.body.dataset.nested = 'ran';&lt;/script&gt;"></iframe>
      <button onclick="this.textContent = 'Handler ran'">Run handler</button>
      <button onclick="this.textContent = window.open('/preview-probe-popup', '_blank') === null ? 'Popup blocked' : 'Popup opened'">Try popup</button>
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

    const [shellResponse, response] = await Promise.all([
      page.waitForResponse(`${origin}/app/static/html-preview-shell-v2.html`),
      page.goto(previewUrl),
    ]);
    expect(shellResponse.headers()["connection-allowlist"]).toBe("(); webrtc=block");
    expect(shellResponse.headers()["x-dns-prefetch-control"]).toBe("off");
    expect(response.headers()["content-security-policy"]).toContain(`frame-src ${origin}/app/static/html-preview-shell-v2.html;`);
    for (const host of previewHosts) {
      const iframe = page.locator(`#${host} iframe.fhtml-shell`);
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
      expect(await frame.locator("body").getAttribute("data-storage")).toBe("SecurityError");
      expect(await frame.locator("body").getAttribute("data-web-rtc")).toBe("TypeError");
      expect(await page.locator(`#${host} iframe.fhtml-static`).count()).toBe(0);
      const nestedBody = frame.frameLocator('iframe[title="Nested probe"]').locator("body");
      expect(await nestedBody.getAttribute("data-nested")).toBe("ran");
      expect(await nestedBody.evaluate(() => typeof RTCPeerConnection)).toBe("function");
      expect(await page.locator("#files").count()).toBe(1);
      await expect.poll(() => frame.locator("body").getAttribute("data-fetch")).toBe("blocked");
      await frame.getByRole("button", { name: "Run handler" }).click();
      expect(await frame.getByRole("button", { name: "Handler ran" }).count()).toBe(1);
      await frame.getByRole("button", { name: "Try popup" }).click();
      expect(await frame.getByRole("button", { name: "Popup blocked" }).count()).toBe(1);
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
      for (const host of previewHosts) {
        const frame = page.frameLocator(`#${host} iframe.fhtml-shell`).frameLocator("iframe");
        await frame.getByText(name, { exact: true }).click();
      }
      await waitForSentinel();
    }
    expect(appRequests).toEqual([]);
  });
}, 30_000);

it("blocks nested WebRTC packets and leaves the app page usable", async () => {
  await withUdpListener(async ({ port, packets }) => {
    await withLayoutPage(async ({ page }) => {
      const origin = new URL(page.url()).origin;
      const previewUrl = `${origin}/html-preview-webrtc`;
      const bytes = Buffer.from('<p id="webrtc-marker">WebRTC containment probe</p>');
      await serveHtmlPreviewShell(page);
      await serveHtmlPreviewPage(page, previewUrl, fixtureDocument);
      await page.route(`${origin}/html-preview-file`, (route) => route.fulfill({
        json: { size: bytes.length, pageEnd: bytes.length, content_b64: bytes.toString("base64") },
      }));

      await page.goto(previewUrl);
      const shell = page.locator("#files iframe.fhtml-shell");
      const preview = shell.contentFrame().locator("iframe").contentFrame();
      await preview.locator("#webrtc-marker").waitFor();
      await preview.locator("body").evaluate((body) => {
        const frame = body.ownerDocument.createElement("iframe");
        frame.title = "Dynamic WebRTC probe";
        frame.srcdoc = '<p id="dynamic-webrtc">Dynamic context</p>';
        body.append(frame);
      });
      const nested = preview.frameLocator('iframe[title="Dynamic WebRTC probe"]').locator("body");
      await nested.locator("#dynamic-webrtc").waitFor();
      expect(await nested.evaluate(() => typeof RTCPeerConnection)).toBe("function");

      const attemptPromise = nested.evaluate(async ({ stunPort }) => {
        const peer = new RTCPeerConnection({
          iceServers: [{ urls: `stun:127.0.0.1:${stunPort}` }],
        });
        peer.createDataChannel("containment-probe");
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        await new Promise((resolve) => setTimeout(resolve, 750));
        const state = { connection: peer.connectionState, gathering: peer.iceGatheringState };
        peer.close();
        return { status: "completed", ...state };
      }, { stunPort: port }).then(
        (result) => result,
        (error) => ({ status: "target-error", message: String(error) }),
      );
      const attempt = await Promise.race([
        attemptPromise,
        new Promise((resolve) => setTimeout(() => resolve({ status: "timeout" }), 5_000)),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 500));

      let previewState;
      try {
        previewState = await preview.locator("body").evaluate(() => "responsive");
      } catch (error) {
        previewState = `unavailable: ${String(error)}`;
      }
      const appState = await page.evaluate(() => {
        const button = document.createElement("button");
        button.addEventListener("click", () => { button.dataset.clicked = "yes"; });
        document.body.append(button);
        button.click();
        return { readyState: document.readyState, clicked: button.dataset.clicked };
      });

      console.info("HTML preview WebRTC containment", {
        listener: `stun:127.0.0.1:${port}`, attempt, packets, previewState, appState,
      });
      expect(packets).toEqual([]);
      expect(appState).toEqual({ readyState: "complete", clicked: "yes" });
      // Chromium can enforce the policy without terminating the preview.
      if (attempt.status === "target-error") {
        expect(attempt.message).toContain("Target crashed");
        expect(previewState).toContain("Target crashed");
      } else {
        expect(attempt.status).toBe("completed");
        expect(previewState).toBe("responsive");
      }
    });
  });
}, 20_000);
