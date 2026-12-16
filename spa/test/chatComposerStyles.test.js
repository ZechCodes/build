// The agent conversation's composer: its fill, and the line that says whether
// the reader's place goes with the message (#1664).
//
// The glass itself is shared with task comments and pinned where it is
// declared (agentRailDom.test.js), so the conversation's fill is laid over it
// from the conversation's own stylesheet and the shared rule stays as it was.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(resolve(process.cwd(), path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const chat = read("src/styles/chat.css");
const ruleFor = (selector) => {
  const at = chat.indexOf(`\n${selector} {`);
  return at < 0 ? "" : chat.slice(at, chat.indexOf("}", at) + 1);
};

describe("the conversation composer's fill", () => {
  const fill = ruleFor(".rail-composer .composer-glass::before");

  it("is the theme's input colour, with the panel's own as the name it replaces", () => {
    expect(fill).toContain("background:var(--input, var(--panel2));");
  });

  it("stays glass: the same opacity the shared surface uses, over the same blur", () => {
    expect(fill).toContain("color-mix(in srgb, var(--input, var(--panel2)) var(--chat-glass-opacity), transparent)");
    // The blur is the shared rule's; saying it again here would let the two drift.
    expect(fill).not.toContain("backdrop-filter");
  });

  it("leaves the shared glass rule alone", () => {
    const shared = read("src/styles.css").match(/\n\.composer-glass::before \{[^}]*\}/)?.[0] || "";
    expect(shared).toContain("color-mix(in srgb, var(--panel) var(--chat-glass-opacity), transparent)");
  });
});

describe("the composer's context line", () => {
  const gate = ruleFor(".composer-context-gate");

  it("reads as a caption: small, in the secondary colour, on one line", () => {
    expect(gate).toContain("font-size:12px");
    expect(gate).toContain("color:var(--secondary, var(--ink2))");
    expect(gate).toContain("white-space:nowrap");
  });

  it("sizes its mark from the stylesheet", () => {
    expect(ruleFor(".composer-context-gate svg")).toMatch(/width:14px; height:14px/);
  });

  it("says the words in the text colour and the reason beside them more quietly", () => {
    expect(ruleFor(".composer-context-label")).toContain("color:var(--text, var(--ink))");
    expect(ruleFor(".composer-context-why")).not.toMatch(/color:/);
  });
});

describe("the conversation's stylesheet", () => {
  it("names no colour the themes retire and declares no token of its own", () => {
    expect(chat).not.toContain("var(--dim");
    expect(chat).not.toMatch(/:root\s*\{/);
  });
});
