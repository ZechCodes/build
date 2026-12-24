// The app's own Vite config serves its real modules beside the fixture page.
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createServer } from "../../spa/node_modules/vite/dist/node/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const spaRoot = path.resolve(here, "../../spa");
const fixtureModules = new Map([
  ["/__lan_fixture__.mjs", "browser.mjs"],
  ["/__recovery_observation__.mjs", "recovery-browser.mjs"],
  ["/__arp_observation__.mjs", "arp-browser.mjs"],
  ["/__second_try_observation__.mjs", "second-try-browser.mjs"],
].map(([id, file]) => [id, path.join(here, file)]));

export function createFixtureServer(artifacts) {
  return createServer({
    root: spaRoot,
    configFile: path.join(spaRoot, "vite.config.js"),
    base: "/",
    // Each run owns its cache. Discovery would also scan the whole app, and
    // can replace a dependency while the page is importing it.
    cacheDir: path.join(artifacts, "vite"),
    optimizeDeps: { noDiscovery: true },
    server: { host: "127.0.0.1", port: 9001, strictPort: true, hmr: false, watch: null,
      fs: { allow: [path.resolve(here, "../../..")] } },
    plugins: [{ name: "lan-fixture", resolveId: (id) => fixtureModules.get(id),
      configureServer(vite) {
        vite.middlewares.use("/fixture", (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end('<script type="module" src="/__lan_fixture__.mjs"></script>');
        });
      } }],
  });
}
