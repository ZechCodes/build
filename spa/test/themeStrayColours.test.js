// A colour written outside the two theme blocks is a colour that only works in
// one theme, and a token nothing defines is a rule that silently does nothing.
// Both are kept out of every stylesheet the client ships.

import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { spaFile, spaPath, themeTokens, withoutComments } from "./themeTokens.js";

const tokens = themeTokens();

describe("colour outside the theme blocks", () => {
  const stylesheets = readdirSync(spaPath("src"), { recursive: true })
    .filter((path) => path.endsWith(".css")).map((path) => `src/${path}`).sort();

  // Media always sits on black or white whatever the theme: an HTML preview and
  // a PDF are pages of their own, and video, lightbox and alpha masks are not chrome.
  const FIXED = {
    "src/styles.css": ["#fff", "#111", "#000"], "src/styles/shell.css": ["#000"], "src/styles/pdfPreview.css": ["#fff", "#111"],
    "src/styles/inboxGroups.css": ["#000"],
  };

  it("finds the stylesheets", () => {
    expect(stylesheets).toContain("src/styles.css");
    expect(stylesheets.length).toBeGreaterThan(20);
  });

  it("hard-codes no hex colour in any rule", () => {
    const stray = [];
    for (const path of stylesheets) {
      const css = withoutComments(spaFile(path)).replace(/:root(\[data-theme="dark"\])? \{[^}]*\}/g, "");
      for (const [hex] of css.matchAll(/#[0-9a-f]{3,8}\b(?=[^{}]*\})/gi))
        if (!FIXED[path]?.includes(hex.toLowerCase())) stray.push(`${path} ${hex}`);
    }
    expect(stray).toEqual([]);
  });

  it("references no colour token that nothing defines", () => {
    const sheets = stylesheets.map((path) => withoutComments(spaFile(path)));
    const used = new Set(sheets.flatMap((css) => [...css.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1])));
    for (const name of ["--muted", "--fg", "--danger", "--border"]) expect(used.has(name), name).toBe(false);
    for (const name of ["--hover", "--raised", "--selected"]) expect(tokens.light[name], name).toBeTruthy();
  });
});
