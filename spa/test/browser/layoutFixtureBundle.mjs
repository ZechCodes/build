import { isAbsolute, relative } from "node:path";
import { build } from "vite";

export async function buildLayoutFixture(root, config, plugins, groups) {
  const entries = new Map();
  const sources = new Map();
  const input = {};
  for (const [index, paths] of groups.entries()) {
    const name = `fixture-${index}`;
    const id = `\0layout-fixture:${name}`;
    input[name] = id;
    entries.set(JSON.stringify(paths), `${config.base}__layout-fixture/${name}.js`);
    sources.set(id, paths.map((path, index) =>
      `export * as module${index} from ${JSON.stringify(`/${path}`)};`).join("\n"));
  }
  const fixture = {
    name: "layout-fixture-entries",
    enforce: "pre",
    async resolveId(source, importer) {
      if (sources.has(source)) return source;
      // Keep Vite's dev stylesheet injection, including its position in the
      // document's cascade, when a bundled renderer imports a style module.
      if (!source.endsWith(".css")) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved || !isAbsolute(resolved.id)) return null;
      const path = relative(root, resolved.id);
      return { id: `${config.base}${path.startsWith("../") ? `@fs${resolved.id}` : path}`, external: true };
    },
    load(id) { return sources.get(id); },
  };
  const result = await build({
    root, mode: config.mode, logLevel: "silent", plugins: [fixture, ...plugins],
    build: {
      write: false, emptyOutDir: false, copyPublicDir: false,
      minify: false, reportCompressedSize: false, modulePreload: false,
      rolldownOptions: {
        input, preserveEntrySignatures: "strict",
        output: {
          entryFileNames: "__layout-fixture/[name].js",
          chunkFileNames: "__layout-fixture/[name]-[hash].js",
        },
      },
    },
  });
  const scripts = new Map(result.output.filter(({ type }) => type === "chunk")
    .map(({ fileName, code }) => [`${config.base}${fileName}`, code]));
  return { entries, scripts };
}
