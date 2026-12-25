// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { agentStanding } from "../src/core/agentStanding.js";
import { markdownHtml } from "../src/core/markdown.js";

/** The one renderer's plain mode (#229), which is what #186's preview became. */
const plainPreview = (text, limit) => markdownHtml(text, { mode: "plain", ...(limit === undefined ? null : { limit }) });

describe("plainPreview (#186)", () => {
  it("turns a markdown table into its words, rule row and pipes gone", () => {
    expect(plainPreview("| Issue | Verdict | Evidence / remaining work |\n|---|:---:|---|\n| #183 | **Done** | fixed |"))
      .toBe("Issue Verdict Evidence / remaining work #183 Done fixed");
  });

  it("takes headings, emphasis, code, links, quotes and list marks off and keeps the words", () => {
    expect(plainPreview("## Report\n\n- **Bold** and _em_ and `code`\n> quoted\n1. [a link](https://x.test) ![alt](i.png)\n---\nsnake_case_name stays"))
      .toBe("Report Bold and em and code quoted a link alt snake_case_name stays");
  });

  it("drops fenced code and html, and folds whitespace onto one line", () => {
    expect(plainPreview("Before\n\n```js\nconst x = 1;\n```\n\n<b>after</b>   \t the   fence\n")).toBe("Before after the fence");
    expect(plainPreview("")).toBe("");
    expect(plainPreview(null)).toBe("");
  });

  it("keeps the address of an autolink, and drops a tilde fence like a backtick one", () => {
    expect(plainPreview("See <https://example.test> and <zech@example.test>")).toBe("See https://example.test and zech@example.test");
    expect(plainPreview("See <https://example.test/a?b=1&c=2>.")).toBe("See https://example.test/a?b=1&c=2.");
    expect(plainPreview("Before\n\n~~~js\nconst x = 1;\n~~~\n\nafter")).toBe("Before after");
    expect(plainPreview("Before\n\n~~~\nconst x = 1;\n```\nnot closed by that\n~~~\nafter")).toBe("Before after");
    expect(plainPreview("~~gone~~ kept")).toBe("gone kept");
    expect(plainPreview("[Foo (bar)](https://w.test/Foo_(bar)) and ![shot (2)](a_(1).png) end")).toBe("Foo (bar) and shot (2) end");
    expect(plainPreview("an unclosed <a and a < b comparison and a 2 > 1 one")).toBe("an unclosed <a and a < b comparison and a 2 > 1 one");
  });

  it("takes no longer on a malformed 200 KB body than on a short one", () => {
    // Unclosed marks must not send a pattern scanning to the end of the body
    // from every opener: a preview is 240 characters, and the panel waits on it.
    const bodies = {
      tags: "<a ".repeat(70000),
      fence: `\`\`\`js\n${"const x = 1;\n".repeat(16000)}`,
      autolinks: "<https:".repeat(30000),
      links: "[a](".repeat(50000),
      emphasis: "**a __b ".repeat(25000),
    };
    for (const [name, body] of Object.entries(bodies)) {
      expect(body.length).toBeGreaterThanOrEqual(200000);
      const started = performance.now();
      const preview = plainPreview(body);
      const took = performance.now() - started;
      expect(took, `${name} took ${Math.round(took)} ms`).toBeLessThan(500);
      expect(preview.length).toBeLessThanOrEqual(240);
    }
    expect(plainPreview(bodies.fence)).toBe("");
  });

  it("never splits a surrogate pair, at the scan bound or at the cut", () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // 4095 units of tags put the emoji's two units across the 4096-unit scan bound.
    const atScanBound = plainPreview(`${"<b>".repeat(1365)}😀 is the answer`);
    expect(atScanBound).not.toMatch(lone);
    expect(atScanBound).toBe("");
    // 238 letters put the emoji across the 239-unit cut before the ellipsis.
    const atCut = plainPreview(`${"a".repeat(238)}😀 more`, 240);
    expect(atCut).not.toMatch(lone);
    expect(atCut).toBe(`${"a".repeat(238)}…`);
    // A pair that fits whole stays whole.
    expect(plainPreview(`${"a".repeat(237)}😀 more`, 240)).toBe(`${"a".repeat(237)}😀…`);
  });

  it("cuts a long body with an ellipsis", () => {
    const long = "word ".repeat(100).trim();
    const cut = plainPreview(long, 40);
    expect(cut.length).toBeLessThanOrEqual(40);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("agentStanding", () => {
  it("ranks a failed start over a failed run over working over unread over starting over idle", () => {
    expect(agentStanding({ start_error: "boom", working: true, unread_count: 1 }).state).toBe("error");
    expect(agentStanding({ unread_count: 1, unread_reason: "run_failed" })).toMatchObject({ state: "error", word: "Failed" });
    expect(agentStanding({ unread_count: 1, unread_reason: "run_failed", working: true })).toMatchObject({ state: "error", word: "Failed" });
    expect(agentStanding({ unread_count: 1, unread_reason: "blocked", working: true })).toMatchObject({ state: "working", word: "Working" });
    expect(agentStanding({ unread_count: 1, unread_reason: "blocked" })).toMatchObject({ state: "waiting", word: "Blocked" });
    expect(agentStanding({ unread_count: 2 })).toMatchObject({ state: "waiting", word: "Unread", detail: "2 unread" });
    expect(agentStanding({ working: true })).toMatchObject({ state: "working", word: "Working" });
    expect(agentStanding({ state: "starting" })).toMatchObject({ state: "starting", word: "Starting" });
    expect(agentStanding({ state: "live" })).toMatchObject({ state: "idle", word: "Idle" });
  });

  // A working agent's unread is from before the run in flight: its word must
  // not read over the live work (#201). Failures still come first.
  it("says Working, not the word its unread had before this run", () => {
    for (const reason of ["done", "agent_message", "blocked", "idle_unreported", "interrupted"]) {
      expect(agentStanding({ working: true, unread_count: 1, unread_reason: reason }).word).toBe("Working");
    }
    expect(agentStanding({ working: true, unread_count: 1, start_error: "no binary" }).word).toBe("Failed to start");
  });

  // #216: an agent whose own loop waits while agents in its panel run works.
  it("counts the agents running for a waiting one as its work", () => {
    expect(agentStanding({ agents_running: 2 })).toMatchObject({ state: "working", word: "Working", detail: "2 agents running" });
    expect(agentStanding({ agents_running: 1 }).detail).toBe("1 agent running");
  });
});
