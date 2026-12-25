import { extname, isAbsolute, relative } from "node:path";
import { build } from "vite";

const bundleDirectory = "__layout-fixture";
const contentTypes = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

export async function buildLayoutFixture(root, config, plugins, groups) {
  const entries = new Map();
  const entryFiles = new Map();
  const sources = new Map();
  const input = {};
  for (const [index, paths] of groups.entries()) {
    const name = `fixture-${index}`;
    const id = `\0layout-fixture:${name}`;
    // Preserve the URL watched by the style matrices' one-app-load checks.
    const file = paths.length === 1 && paths[0] === "src/app.js" ? paths[0] : `${bundleDirectory}/${name}.js`;
    input[name] = id;
    entries.set(JSON.stringify(paths), `${config.base}${file}`);
    entryFiles.set(name, file);
    sources.set(id, paths.map((path, index) =>
      `export * as module${index} from ${JSON.stringify(`/${path}`)};`).join("\n"));
  }
  const fixture = {
    name: "layout-fixture-entries",
    enforce: "pre",
    async resolveId(source, importer) {
      if (sources.has(source)) return source;
      // Use Vite's dev stylesheet injection for stylesheet module imports.
      if (!source.endsWith(".css")) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved || !isAbsolute(resolved.id)) return null;
      const path = relative(root, resolved.id);
      return { id: `${config.base}${path.startsWith("../") ? `@fs${resolved.id}` : path}`, external: true };
    },
    load(id) { return sources.get(id); },
  };
  const result = await build({
    root, configFile: config.configFile, mode: config.mode, base: config.base,
    logLevel: "silent", plugins: [fixture, ...plugins],
    build: {
      write: false, emptyOutDir: false, copyPublicDir: false,
      minify: false, reportCompressedSize: false, modulePreload: false,
      assetsDir: bundleDirectory,
      rolldownOptions: {
        input, preserveEntrySignatures: "strict",
        output: {
          entryFileNames: ({ name }) => entryFiles.get(name),
          chunkFileNames: `${bundleDirectory}/[name]-[hash].js`,
        },
      },
    },
  });
  const assets = new Map();
  const entryLocations = new Set(entryFiles.values());
  for (const file of result.output) {
    if (!entryLocations.has(file.fileName) && !file.fileName.startsWith(`${bundleDirectory}/`)) continue;
    const body = file.type === "chunk" ? file.code : file.source;
    assets.set(`${config.base}${file.fileName}`, {
      contentType: contentTypes[extname(file.fileName)] ?? "application/octet-stream",
      body: typeof body === "string" ? body : Buffer.from(body),
    });
  }
  return { entries, assets };
}
