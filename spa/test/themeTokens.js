// Reads the two theme blocks out of styles.css the way the browser resolves
// them: dark is light with its own declarations laid over the top, and a token
// that names another (`--bg:var(--app)`) takes that token's value in each theme.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const spaRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where a path written from spa/ is on disk. */
export const spaPath = (path) => resolve(spaRoot, path);

/** A file of the SPA package as text, by its path from spa/. */
export const spaFile = (path) => readFileSync(spaPath(path), "utf8");

export const withoutComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const declarations = (block) => Object.fromEntries(
  [...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
);

function block(css, selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`styles.css has no ${selector} block`);
  return css.slice(start + selector.length + 2, css.indexOf("}", start));
}

function resolved(tokens) {
  const value = (name, seen = []) => {
    if (seen.includes(name)) throw new Error(`${name} refers to itself`);
    return (tokens[name] ?? "").replace(/var\((--[\w-]+)\)/g, (_, inner) => value(inner, [...seen, name]));
  };
  return Object.fromEntries(Object.keys(tokens).map((name) => [name, value(name).toLowerCase()]));
}

/** `{ light, dark }`, each a map of every theme token to its resolved value. */
export function themeTokens(css = spaFile("src/styles.css")) {
  const plain = withoutComments(css);
  const light = declarations(block(plain, "\n:root"));
  const dark = { ...light, ...declarations(block(plain, '\n:root[data-theme="dark"]')) };
  return { light: resolved(light), dark: resolved(dark) };
}

function luminance(hex) {
  const [red, green, blue] = hex.slice(1).match(/../g)
    .map((part) => Number.parseInt(part, 16) / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

/** WCAG contrast ratio of two six-digit hex colours. */
export function contrast(one, two) {
  const [lighter, darker] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}
