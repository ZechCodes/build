import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* The unread count on the inbox opener (#1671). An entry animation on the count
   ran every time its rule began to apply to a drawn box: on first paint, when
   the cache brought the count, and when a restored layout un-hid the opener
   (`hidden` is `display:none`, and a box that comes back restarts its
   animation). None of those is news to the reader, so the count is drawn where
   it stands and nothing moves it. */

const sheet = readFileSync(fileURLToPath(new URL("../src/styles/shell.css", import.meta.url)), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");

const closingBrace = (source, open) => {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === "{") depth += 1;
    if (source[at] === "}") depth -= 1;
    if (depth === 0) return at;
  }
  throw new Error("unbalanced braces in shell.css");
};

const declarationsOf = (body) => Object.fromEntries(body.split(";")
  .map((declaration) => declaration.split(/:(.*)/s).slice(0, 2).map((part) => part.trim()))
  .filter(([property, value]) => property && value !== undefined));

/** Every style rule in the sheet, with the at-rule it sits under (or ""). */
function rulesOf(source, under = "") {
  const rules = [];
  let at = 0;
  while (source.indexOf("{", at) !== -1) {
    const open = source.indexOf("{", at);
    const close = closingBrace(source, open);
    const prelude = source.slice(at, open).trim();
    const body = source.slice(open + 1, close);
    if (prelude.startsWith("@")) rules.push({ atRule: prelude }, ...rulesOf(body, prelude));
    else rules.push({ under, selectors: prelude.split(",").map((selector) => selector.trim()), declarations: declarationsOf(body) });
    at = close + 1;
  }
  return rules;
}

const rules = rulesOf(sheet);
const styleRules = rules.filter((rule) => rule.selectors);
const paintsTheCount = (rule) => rule.selectors.some((selector) => /\.inbox-open-count(?![\w-])/.test(selector));
const countRules = styleRules.filter(paintsTheCount);
const isReducedMotion = (rule) => /prefers-reduced-motion:\s*reduce/.test(rule.under);
const declared = (rule, property) => rule.declarations[property] ?? "";
const atRest = (value) => value === "" || /^none(?:\s*!important)?$/.test(value);

describe("the unread count on the inbox opener", () => {
  it("is found by this reading of the sheet, in the rules that draw it", () => {
    expect(countRules.length).toBeGreaterThanOrEqual(3);
    expect(countRules.some((rule) => rule.selectors.includes("#inbox-open.has-attention .inbox-open-count"))).toBe(true);
  });

  it("plays no animation when its rule starts to apply: first paint, a cache update, a restored layout", () => {
    const animated = countRules.filter((rule) => !atRest(declared(rule, "animation")) || !atRest(declared(rule, "animation-name")));
    expect(animated.map((rule) => `${rule.selectors.join(", ")} { animation:${declared(rule, "animation")} }`)).toEqual([]);
    expect(rules.filter((rule) => rule.atRule?.startsWith("@keyframes inbox-count")).map((rule) => rule.atRule)).toEqual([]);
  });

  it("does not ease in when the count arrives after the opener is drawn", () => {
    const eased = countRules.filter((rule) => !atRest(declared(rule, "transition")) || !atRest(declared(rule, "transition-property")));
    expect(eased.map((rule) => `${rule.selectors.join(", ")} { transition:${declared(rule, "transition")} }`)).toEqual([]);
  });

  it("stands fully drawn on the opener while something waits", () => {
    const shown = styleRules.find((rule) => rule.selectors.includes("#inbox-open.has-attention .inbox-open-count"));
    expect(shown.under).toBe("");
    expect(declared(shown, "opacity")).toBe("1");
    expect(declared(shown, "transform")).toBe("none");
    expect(declared(shown, "display")).toBe("");
    expect(declared(shown, "visibility")).toBe("");
  });

  it("keeps the opener and its icon still under reduced motion", () => {
    const reduced = styleRules.filter((rule) => isReducedMotion(rule)
      && ["#inbox-open", ".inbox-open-icon"].every((selector) => rule.selectors.includes(selector)));
    expect(reduced).toHaveLength(1);
    expect(declared(reduced[0], "transition")).toBe("none");
    expect(declared(reduced[0], "animation")).toBe("none !important");
  });
});
