import { build } from "vite";

/** The app's own stylesheets as a release links them, in its order. The source
 *  fixtures add shell.css and each module's sheet after styles.css, which hides
 *  a rule that loses only in the build. */
export async function buildProductionCss() {
  const bundle = await build({ logLevel: "silent", build: { write: false } });
  const assets = new Map(bundle.output.filter((asset) => asset.type === "asset")
    .map((asset) => [asset.fileName, asset.source]));
  return [...String(assets.get("index.html")).matchAll(/<link[^>]+href="\/app\/static\/([^"]+\.css)"/g)]
    .map(([, name]) => assets.get(name)).join("\n");
}

/** Dress a mounted fixture in those sheets alone. */
export const wearProductionCss = (page, css) => page.evaluate((text) => {
  document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => node.remove());
  const sheet = document.createElement("style");
  sheet.textContent = text;
  document.head.appendChild(sheet);
}, css);
