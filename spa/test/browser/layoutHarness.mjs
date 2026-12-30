import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer, searchForWorkspaceRoot } from "vite";
import { chromiumExecutable } from "./chromiumExecutable.mjs";
import { buildLayoutFixture } from "./layoutFixtureBundle.mjs";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const spaRoot = resolve(fixtureDir, "../..");
const transportSource = resolve(spaRoot, "../transport/js/src");
// The fonts every check measures in, whatever the machine's defaults (fonts.conf).
const pinnedFonts = join(fixtureDir, "fonts.conf");

function moduleRequestUrl(requestUrl, basePath) {
  const url = new URL(requestUrl);
  const path = url.pathname.startsWith(basePath) ? `/${url.pathname.slice(basePath.length)}` : url.pathname;
  const normalized = decodeURI(`${path}${url.search}`).replace("__x00__", "\0")
    .replace(/(\?|&)import=?(?=&|$)/, "$1").replace(/[?&]$/, "");
  return normalized.startsWith("/@id/") ? normalized.slice(5) : normalized;
}

async function chromiumOptions() {
  const env = { ...process.env, FONTCONFIG_FILE: pinnedFonts };
  // An inherited Wayland display can stall headless frame callbacks and native actions.
  delete env.WAYLAND_DISPLAY;
  return { executablePath: await chromiumExecutable(), headless: true, args: ["--no-sandbox"], env };
}

async function launchChromium(nativeScrollbars = false) {
  const options = await chromiumOptions();
  if (nativeScrollbars) options.ignoreDefaultArgs = ["--hide-scrollbars"];
  return chromium.launch(options);
}

let fileFixtures;
const bundleEntries = new WeakMap();

/** An isolated file can reuse a browser and the unconfigured Vite server.
 * Each check still starts with its own browser context. */
export function retainLayoutFixturesForFile() {
  let browser;
  let session;
  fileFixtures = {
    browser: () => browser ??= launchChromium(),
    session: () => session ??= openLayoutSession(),
  };
  return async () => {
    fileFixtures = undefined;
    try {
      const fixture = await session?.catch(() => null);
      await fixture?.close();
    } finally {
      const launched = await browser?.catch(() => null);
      await launched?.close();
    }
  };
}

/** Run a real Chromium layout check with a fresh browser context. */
export async function withLayoutPage(check, options = {}) {
  if (fileFixtures && !options.nativeScrollbars && !options.plugins?.length && !options.moduleGroups?.length) {
    const session = await fileFixtures.session();
    return session.withPage(check, options);
  }
  const session = await openLayoutSession(options);
  try {
    return await session.withPage(check, options);
  } finally {
    await session.close();
  }
}

/** Register one session for a Vitest file while it collects its cases. */
export async function useLayoutSession(plugins = [], moduleGroups = []) {
  // Standalone capture scripts import this harness without a Vitest runner.
  const { afterAll, beforeAll } = await import("vitest");
  let session;
  beforeAll(async () => { session = await openLayoutSession({ plugins, moduleGroups }); }, 30_000);
  afterAll(() => session?.close());
  return { withPage: (check, options) => session.withPage(check, options) };
}

// AudioWorklet module requests can bypass Playwright page routing. Serve the
// same fixture output from Vite for fetches Chromium makes outside the page.
function serveFixtureAssets(bundle) {
  return {
    name: "layout-fixture-asset-server",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = bundle()?.assets.get(request.url?.split("?", 1)[0]);
        if (!asset) return next();
        response.setHeader("Content-Type", asset.contentType);
        response.end(asset.body);
      });
    },
  };
}

/** Reuse transformed modules across checks in a file. Each page still has
 * its own context, storage and instances of the client modules. Standalone
 * sessions own their browser. Vitest keeps one local browser per test file. */
export async function openLayoutSession({ plugins = [], moduleGroups = [], nativeScrollbars = false } = {}) {
  const borrowBrowser = !nativeScrollbars && fileFixtures?.browser;
  // Browser suites start Vite servers in parallel. Each optimizer must own its
  // cache or another server can replace dependency files mid-import.
  const cacheDir = await mkdtemp(join(tmpdir(), "build-layout-vite-"));
  let server;
  let browser;
  let bundle;
  const openContexts = new Set();
  const close = async () => {
    try {
      try {
        // Vitest can end a timed-out test before its callback reaches finally.
        const results = await Promise.allSettled([...openContexts].map((dispose) => dispose()));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      } finally {
        if (!borrowBrowser) await browser?.close();
      }
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    }
  };
  try {
    server = await createServer({
      root: spaRoot, cacheDir, logLevel: "silent", plugins: [...plugins, serveFixtureAssets(() => bundle)],
      optimizeDeps: {
        // Prebundle CJS grammars before the page imports a renderer. Discovery
        // during an import can invalidate dependency requests already in flight.
        noDiscovery: true,
        include: [
          "ghostty-web",
          ...["core", "markup", "clike", "css", "javascript", "jsx", "typescript",
            "tsx", "python", "rust", "json", "bash", "yaml", "toml", "markdown"]
            .map((grammar) => `prismjs/components/prism-${grammar}`),
        ],
        // Vite's ESM resolver shim handles this package's ./libsodium.mjs
        // import; the dependency optimizer bypasses that shim.
        exclude: ["libsodium-wrappers"],
      },
      server: {
        host: "127.0.0.1", port: 0,
        // A test fixture serves a fixed module graph for its lifetime.
        watch: null, hmr: false, ws: false,
        // The linked transport lives outside the SPA's default workspace root.
        fs: { allow: [searchForWorkspaceRoot(spaRoot), transportSource] },
      },
    });
    await server.listen();
    if (moduleGroups.length) bundle = await buildLayoutFixture(spaRoot, server.config, plugins, moduleGroups);
    browser = await (borrowBrowser ? borrowBrowser() : launchChromium(nativeScrollbars));
  } catch (error) {
    await close();
    throw error;
  }
  const port = server.httpServer.address().port;
  const basePath = server.config.base;
  async function withPage(check, { width = 1180, height = 840, deviceScaleFactor = 1, hasTouch = false, ignoreHTTPSErrors = false } = {}) {
    const creatingContext = browser.newContext({ viewport: { width, height }, deviceScaleFactor, hasTouch, ignoreHTTPSErrors });
    let closingContext;
    const dispose = () => closingContext ??= creatingContext.then(async (context) => {
      try {
        // A timed-out test may have left a route waiting for its next step.
        await context.unrouteAll({ behavior: "ignoreErrors" });
      } finally {
        await context.close();
      }
    }).finally(() => openContexts.delete(dispose));
    openContexts.add(dispose);
    try {
      const context = await creatingContext;
      const page = await context.newPage();
      if (bundle) bundleEntries.set(context, bundle.entries);
      // Serve real Vite-transformed modules through the driver, without an HTTP
      // proxy or retained APIResponse bodies. Host network notifications can
      // cancel Chromium's loopback module graph even when the server is healthy.
      await page.context().route(`http://127.0.0.1:${port}/**`, async (route) => {
        const request = route.request();
        const url = request.url();
        const asset = bundle?.assets.get(new URL(url).pathname);
        if (asset) return route.fulfill(asset);
        if (request.resourceType() === "document") {
          return route.fulfill({ contentType: "text/css; charset=utf-8", body: "" });
        }
        if (request.resourceType() !== "script") return route.continue();
        let result;
        try {
          result = await server.environments.client.transformRequest(moduleRequestUrl(url, basePath));
        } catch (error) {
          return route.fulfill({ status: 500, contentType: "text/plain", body: String(error) });
        }
        return route.fulfill({ status: result ? 200 : 404, contentType: "text/javascript", body: result?.code || "Module not found" });
      });
      // A UTF-8 CSS document keeps the text viewer's standards mode when a
      // fixture writes its body, matching the SPA's encoding for CSS glyphs.
      await page.goto(`http://127.0.0.1:${port}${basePath}src/styles.css`);
      return await check({ page, basePath, cacheDir: server.config.cacheDir });
    } finally {
      await dispose();
    }
  }
  return { withPage, close };
}

async function replaceLayoutBody(page, markup, styles, basePath) {
  await page.evaluate(async ({ markup, styles, basePath }) => {
    // Retain imported modules' injected styles and mount-once document
    // listeners. Only this fixture's body and custom styles are replaced.
    const loaded = ["src/styles.css", "src/styles/shell.css"].map((path) => {
      const href = `${basePath}${path}`;
      if (document.head.querySelector(`link[href="${href}"]`)) return Promise.resolve();
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      const ready = new Promise((resolve, reject) => {
        link.onload = resolve;
        link.onerror = () => reject(new Error(`Failed to load layout stylesheet ${href}`));
      });
      document.head.appendChild(link);
      return ready;
    });
    document.querySelector("#layout-fixture-styles")?.remove();
    const fixtureStyles = document.createElement("style");
    fixtureStyles.id = "layout-fixture-styles";
    fixtureStyles.textContent = styles;
    document.head.appendChild(fixtureStyles);
    const body = document.createElement("body");
    body.innerHTML = markup;
    document.body.replaceWith(body);
    await Promise.all(loaded);
  }, { markup, styles, basePath });
}

export async function mountLayout(page, markup, { styles = "", basePath = "/app/static/", preserveDocument = false } = {}) {
  if (preserveDocument) await replaceLayoutBody(page, markup, styles, basePath);
  else {
    await page.setContent(`<html><head><meta charset="utf-8"><link rel="stylesheet" href="${basePath}src/styles.css">
      <link rel="stylesheet" href="${basePath}src/styles/shell.css">
      <style>${styles}</style></head><body>${markup}</body></html>`, { waitUntil: "load" });
  }
  await page.evaluate(() => document.fonts.ready);
}

/** Press a face of the header navigation, opening its menu first where the
 *  header is too narrow to show the faces themselves. Which of the two it shows
 *  is known only once it is painted. */
export async function pressFace(page, tab) {
  const trigger = page.locator("#dir-rail [data-rail-menu]");
  const face = page.locator(`#dir-rail [data-tab="${tab}"]`);
  await trigger.or(face).filter({ visible: true }).first().waitFor();
  if (await trigger.isVisible()) await trigger.click();
  await face.click();
}

/** Optional review artifacts; normal gates do not rewrite tracked images. */
export async function captureLayout(page, name) {
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, name) });
}

/** A script at an address of the page's own, which a policy without inline
 *  scripts allows. */
async function servedScript(page, body) {
  const url = new URL("/layout-module-loader.js", page.url()).href;
  await page.route(url, (route) => route.fulfill({ contentType: "text/javascript", body }));
  return { url };
}

/** Load production ES modules in the browser itself. Vitest rewrites dynamic
 * import expressions in test callbacks, so page.evaluate must read these from
 * window rather than importing within its serialized callback. `strictPolicy` is
 * for a page served with a policy that refuses inline scripts. */
export async function loadBrowserModules(target, modules, basePath = "/app/static/", { timeoutMs = 15_000, strictPolicy = false } = {}) {
  const page = target.page?.() ?? target;
  const names = Object.keys(modules);
  const paths = Object.values(modules);
  const entries = bundleEntries.get(page.context());
  const entry = entries?.get(JSON.stringify(paths));
  if (entries && !entry) throw new Error(`Layout fixture has no bundle entry for ${paths.join(", ")}`);
  const imports = entry
    ? `import(${JSON.stringify(entry)}).then((bundle) => ${JSON.stringify(names)}.map((_, index) => bundle["module" + index]))`
    : `Promise.all(${JSON.stringify(paths.map((path) => `${basePath}${path}`))}.map((path) => import(path)))`;
  const failures = [];
  const requestFailed = (request) => failures.push(`${request.failure()?.errorText || "request failed"} ${request.url()}`);
  const badResponse = (response) => {
    if (response.status() < 400) return;
    failures.push(response.text().then((body) =>
      `${response.status()} ${response.url()} ${body.slice(0, 500)}`,
    ).catch(() => `${response.status()} ${response.url()}`));
  };
  page.on("requestfailed", requestFailed);
  page.on("response", badResponse);
  try {
    // A preceding load must not satisfy readiness for this module set.
    await target.evaluate(() => { delete window.__layoutModules; delete window.__layoutModuleError; });
    const content = `
      ${imports}
        .then((loaded) => { window.__layoutModules = Object.fromEntries(${JSON.stringify(names)}.map((name, index) => [name, loaded[index]])); })
        .catch((error) => { window.__layoutModuleError = String(error); });
    `;
    await target.addScriptTag({ type: "module", ...(strictPolicy ? await servedScript(page, content) : { content }) });
    // A full renderer graph needs its own bound, independent of field/action
    // timeouts when several browser suites compile modules on the same host.
    await target.waitForFunction(() => window.__layoutModules || window.__layoutModuleError, null, { timeout: timeoutMs });
    const error = await target.evaluate(() => window.__layoutModuleError);
    if (error) throw new Error(`${error}; network: ${(await Promise.all(failures)).join(" | ") || "no failed requests"}`);
  } finally {
    page.off("requestfailed", requestFailed);
    page.off("response", badResponse);
  }
}
