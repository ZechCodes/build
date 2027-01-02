import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/* A rule that asks `:has()` about one element and then styles a bare tag below
   it (`.card:has(input) svg`) made opening a page slow (#2026). Three such rules
   were most of the style work of opening a task. The element styled has to be
   named by a class, an id or an attribute. */

const folder = fileURLToPath(new URL("../src/styles/", import.meta.url));
const sheets = readdirSync(folder).filter((name) => name.endsWith(".css"));

/** Split at each separator that is outside brackets. */
function splitOutside(text, separator, keepSeparator = false) {
  const parts = [""];
  let depth = 0;
  for (const char of text) {
    if ("([".includes(char)) depth += 1;
    if (")]".includes(char)) depth -= 1;
    if (depth === 0 && separator.test(char)) parts.push(keepSeparator ? char : "");
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

const selectorsOf = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{/g)]
  .map(([, prelude]) => prelude.trim())
  .filter((prelude) => !prelude.startsWith("@"))
  .flatMap((prelude) => splitOutside(prelude, /,/));

/** Whether a compound carries a class, id or attribute of its own: what
 *  `:not()` leaves out does not name it. */
function isNamed(compound) {
  return splitOutside(compound, /:/, true).some((part) => {
    if (!part.startsWith(":")) return /[.#[]/.test(part);
    const alternatives = /^:(?:is|where)\(([\s\S]*)\)$/.exec(part)?.[1];
    return alternatives !== undefined && splitOutside(alternatives, /,/)
      .every((selector) => isNamed(splitOutside(selector, /[\s>+~]/).at(-1)));
  });
}

function stylesUnnamedBelowHas(selector) {
  const compounds = splitOutside(selector, /[\s>+~]/);
  const subject = compounds.pop();
  return compounds.some((compound) => compound.includes(":has(")) && !isNamed(subject);
}

it.each([
  [".card:has(input) svg", true],
  [".card:has(> .open) > :not(.open)", true],
  [".card:has(.menu:not([hidden])) > button", true],
  [".card:has(input) .mark", false],
  [".card:has(input) > :is(.btn, .chip)", false],
  [".card:has(input) :is(.btn, .entry a)", true],
  [".card:has(input) :where(.btn, .entry a[data-open])", false],
  [".card:has(input) .mark:not(.open)", false],
  [".card:has(input)", false],
  [".card svg", false],
])("reads %s", (selector, expected) => {
  expect(stylesUnnamedBelowHas(selector)).toBe(expected);
});

it("names what a rule styles below :has()", () => {
  const found = sheets.flatMap((name) => selectorsOf(readFileSync(folder + name, "utf8"))
    .filter(stylesUnnamedBelowHas)
    .map((selector) => `${name}: ${selector.replace(/\s+/g, " ")}`));
  expect(sheets.length).toBeGreaterThan(20);
  expect(found).toEqual([]);
});
