// @vitest-environment jsdom
// The shared motion contract (#1661): two durations and one curve, declared
// once in styles.css, zero under reduced motion, and read back by script so a
// JS animation and a CSS transition can never disagree about how long a control
// or a panel takes.

import { afterEach, describe, expect, it } from "vitest";
import { motionEase, motionMs, motionTiming } from "../src/core/motionTokens.js";
import { spaFile, themeTokens, withoutComments } from "./themeTokens.js";

const styles = withoutComments(spaFile("src/styles.css"));
const tokens = themeTokens();
const root = document.documentElement;

const reducedMotion = (matches) => {
  globalThis.matchMedia = (query) => ({ matches: matches && query === "(prefers-reduced-motion: reduce)" });
};

afterEach(() => {
  for (const name of ["--motion-fast", "--motion-panel", "--motion-ease"]) root.style.removeProperty(name);
  delete globalThis.matchMedia;
});

describe("motion tokens in the stylesheet", () => {
  it.each(["light", "dark"])("declares the control and panel durations and the curve in %s", (theme) => {
    expect(tokens[theme]["--motion-fast"]).toBe("120ms");
    expect(tokens[theme]["--motion-panel"]).toBe("190ms");
    expect(tokens[theme]["--motion-ease"]).toBe("cubic-bezier(.2,0,0,1)");
  });

  it("sets every duration token to 0ms under reduced motion, after the themes", () => {
    const reduced = styles.match(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{([^}]+)\}/);
    expect(reduced, "a :root block under prefers-reduced-motion").toBeTruthy();
    const zeroed = Object.fromEntries(
      [...reduced[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
    );
    const durations = Object.keys(tokens.light).filter((name) => /^--motion-(?!ease)/.test(name));
    expect(durations).toEqual(expect.arrayContaining(["--motion-fast", "--motion-panel"]));
    expect(zeroed).toEqual(Object.fromEntries(durations.map((name) => [name, "0ms"])));
    expect(reduced.index).toBeGreaterThan(styles.indexOf(':root[data-theme="dark"] {'));
  });
});

describe("motion tokens in script", () => {
  it("falls back to the declared values where the stylesheet cannot be read", () => {
    expect(motionMs("fast")).toBe(Number.parseInt(tokens.light["--motion-fast"], 10));
    expect(motionMs("panel")).toBe(Number.parseInt(tokens.light["--motion-panel"], 10));
    expect(motionEase()).toBe(tokens.light["--motion-ease"]);
  });

  it("reads the page's own values, in milliseconds or seconds", () => {
    root.style.setProperty("--motion-fast", "90ms");
    root.style.setProperty("--motion-panel", ".25s");
    root.style.setProperty("--motion-ease", "linear");
    expect(motionMs("fast")).toBe(90);
    expect(motionMs("panel")).toBe(250);
    expect(motionEase()).toBe("linear");
  });

  it("reads a stylesheet's 0ms as zero rather than falling back", () => {
    root.style.setProperty("--motion-panel", "0ms");
    expect(motionMs("panel")).toBe(0);
  });

  it("is zero under reduced motion whatever the stylesheet says", () => {
    root.style.setProperty("--motion-fast", "120ms");
    reducedMotion(true);
    expect(motionMs("fast")).toBe(0);
    expect(motionMs("panel")).toBe(0);
    expect(motionTiming("panel")).toEqual({ duration: 0, easing: tokens.light["--motion-ease"] });
  });

  it("hands element.animate a duration and the shared curve", () => {
    reducedMotion(false);
    expect(motionTiming("fast")).toEqual({ duration: 120, easing: "cubic-bezier(.2,0,0,1)" });
    expect(motionTiming("panel")).toEqual({ duration: 190, easing: "cubic-bezier(.2,0,0,1)" });
  });

  it("refuses a duration the contract does not name", () => {
    expect(() => motionMs("slow")).toThrow(RangeError);
  });
});
