/** @vitest-environment jsdom */
// A Build reference as the address of a link with words (#483):
// `[first version](#469/c/tc-…)` shows the words and goes where the bare
// reference goes. The bare reference is the oracle throughout: nothing here
// writes a route down.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { markdownHtml } from "../src/core/markdown.js";
import { holdReferenceSources } from "../src/core/referenceIndex.js";

const place = { deviceId: "d1", projectId: "p1" };
const REPORTED = "These apply on top of the [first version](#469/c/tc-01MAMQHN2Q8AE8N1R2JFYPTYDP). I'll post one complete";

function rendered(source, options = { place }) {
  const host = document.createElement("div");
  host.innerHTML = markdownHtml(source, options);
  return host;
}

const plain = (source) => markdownHtml(source, { place, mode: "plain" });
const only = (host, selector) => {
  const found = [...host.querySelectorAll(selector)];
  expect(found).toHaveLength(1);
  return found[0];
};

beforeEach(() => holdReferenceSources({
  feed: {
    projects: [{ id: "p1", deviceId: "d1", projectKey: "d1/p1", name: "Build" }],
    workspaces: [{ id: "ws-1", workspace_id: "ws-1", deviceId: "d1", projectId: "p1", projectKey: "d1/p1", name: "board" }],
    items: [],
  },
  tasks: { "d1/p1": [
    { id: "task-42", number: 42, title: "Rebuild (the] shell" },
    { id: "task-469", number: 469, title: "Rehearse" },
  ] },
}));
afterEach(() => holdReferenceSources({}));

describe("a link with words to something in Build", () => {
  it("renders the reported message as a link called by its words", () => {
    const host = rendered(REPORTED);
    const link = only(host, "a");
    expect(link.className).toBe("md-ref");
    expect(link.textContent).toBe("first version");
    expect(link.getAttribute("href")).toContain("tc-01MAMQHN2Q8AE8N1R2JFYPTYDP");
    expect(link.title).toContain("#469/c/tc-01MAMQHN2Q8AE8N1R2JFYPTYDP");
    expect(host.textContent).toBe("These apply on top of the first version. I'll post one complete");
  });

  const identities = { "agent-7": { agent_id: "agent-7", available: true, name: "Ada", workspace_id: "ws-1" } };
  it.each([
    "#42", "#42/c/tc-7", "@workspace:board", "@agent:agent-7", "@project:Build",
    "[[board:src/a.js#L10]]", "[[board:src/(app)/a b.js]]", "[[board:commit:b8ce4ee9]]",
    "[[board:commit:b8ce4ee9:src/a.js#old-L4]]", "[[#42:r3:all:src/a.js#L2]]",
  ])("goes exactly where a bare %s goes", (reference) => {
    const bare = only(rendered(`see ${reference} now`, { place, identities }), "a.md-ref");
    const host = rendered(`see [the words](${reference}) now`, { place, identities });
    const link = only(host, "a");
    expect(link.className).toBe("md-ref");
    expect(link.getAttribute("href")).toBe(bare.getAttribute("href"));
    expect(link.title).toBe(bare.title);
    expect(host.textContent).toBe("see the words now");
  });

  it("works on one line, in a list, a table and a heading", () => {
    for (const source of ["- [words](#42)", "| a |\n|---|\n| [words](#42) |", "## [words](#42)"]) {
      expect(only(rendered(source), "a.md-ref").textContent).toBe("words");
    }
    expect(only(rendered("[words](#42)", { place, mode: "inline" }), "a.md-ref").textContent).toBe("words");
  });

  it("carries the author's title, with the reference still on the hover", () => {
    const link = only(rendered('[words](#42 "Why <it> matters")'), "a.md-ref");
    expect(link.title).toBe("Why <it> matters — #42");
  });

  it("is named by the target when it has no words", () => {
    expect(only(rendered("[](#469)"), "a.md-ref").textContent).toBe("#469 Rehearse");
  });
});

describe("the words", () => {
  it("hold bold, code and emphasis", () => {
    const link = only(rendered("[**bold** `code` *em*](#42)"), "a.md-ref");
    expect(link.innerHTML).toBe("<strong>bold</strong> <code>code</code> <em>em</em>");
  });

  it("are escaped", () => {
    for (const number of [42, 999]) {
      const host = rendered(`[<img src=x onerror=alert(1)> "&](#${number})`);
      expect(host.querySelector("img")).toBeNull();
      expect(host.textContent).toBe('<img src=x onerror=alert(1)> "&');
    }
  });

  it.each([42, 999])("never hold a second link (to #%i)", (number) => {
    for (const words of ["see #469 there", "https://a.test/x", "<https://a.test/x>", "@workspace:board"]) {
      const host = rendered(`[${words}](#${number})`);
      expect(host.querySelectorAll("a")).toHaveLength(number === 42 ? 1 : 0);
      expect(host.textContent).toBe(words);
    }
  });
});

describe("a number that could be a heading", () => {
  it("is the task", () => {
    expect(only(rendered("[words](#42)\n\n## Another"), "a").className).toBe("md-ref");
  });

  it.each(["[words](#42)\n\n## 42", "## 42\n\n[words](#42)"])("is the heading when the text has it: %j", (source) => {
    const link = only(rendered(source), "a");
    expect(link.className).toBe("md-anchor");
    expect(link.getAttribute("href")).toBe("#42");
  });

  it("stays the task beside a heading with another number", () => {
    const links = [...rendered("[a](#42) [b](#469)\n\n## 469").querySelectorAll("a")];
    expect(links.map((link) => link.className)).toEqual(["md-ref", "md-anchor"]);
  });

  it("records each checklist item once when the heading is found late", () => {
    const taskMarkers = [];
    markdownHtml("- [ ] [words](#42)\n\n## 42", { place, taskMarkers });
    expect(taskMarkers).toHaveLength(1);
  });
});

describe("a reference with nowhere to go", () => {
  it("shows the words with the bare reference's missing treatment", () => {
    for (const reference of ["@workspace:gone", "[[gone:a.js]]"]) {
      const bare = only(rendered(`see ${reference}`), ".md-ref-missing");
      const host = rendered(`see [the **words**](${reference})`);
      const missing = only(host, ".md-ref-missing");
      expect(missing.title).toBe(bare.title);
      expect(missing.innerHTML).toBe("the <strong>words</strong>");
      expect(host.textContent).toBe("see the words");
    }
  });

  // Nothing here can say yet: no project to read the number in.
  it("shows the words alone while nothing can answer", () => {
    const host = rendered("see [the words](#42/c/tc-7)", {});
    expect(host.querySelector("a, .md-ref-missing")).toBeNull();
    expect(host.textContent).toBe("see the words");
    expect(only(host, "span").title).toBe("#42/c/tc-7");
  });

  it("keeps an address in the path out of the markup", () => {
    const host = rendered("[words]([[gone:https://a.test/x]]) [more]([[board:https://a.test/x]])");
    expect(host.textContent).toBe("words more");
    expect(host.querySelectorAll("a")).toHaveLength(1);
  });
});

describe("what stays as typed", () => {
  it.each([
    "[x](javascript:alert(1))", "[x](//evil.test)", "[x](src/a.js)", "[x](/a)", "[x](#/task/1)",
    "[x](#42/)", "[x](#42/c/)", "[x](#42/c/tc-7/more)", "[x](x#42)", "[x](#42,#469)",
    "[x](@agent:)", "[x](@anthropic-ai/sdk)", "[x]([[board]])", "[x]([[board:commit:zz]])",
    "[x](#42", "[x](#42/c/tc-7", "[x]([[board:a.js]", "[x]", "![x](#42/c/tc-7)",
  ])("%s", (source) => {
    const host = rendered(source);
    expect(host.textContent.replace(/ Rebuild \(the\] shell( · comment)?/, source.includes("/c/") ? "/c/tc-7" : "")).toBe(source);
    expect([...host.querySelectorAll("a")].filter((link) => link.textContent === "x")).toHaveLength(0);
  });

  it("code spans and fences", () => {
    for (const source of ["`[x](#42)`", "```\n[x](#42)\n```"]) {
      const host = rendered(source);
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent.trim()).toBe("[x](#42)");
    }
  });
});

describe("a one-line preview", () => {
  it("shows just the words", () => {
    expect(plain(REPORTED)).toBe("These apply on top of the first version. I'll post one complete");
    expect(plain("[a](#42) [b](#999) [c](@workspace:board) [d]([[board:src/(a.js]]) [e](#42 \"title\")")).toBe("a b c d e");
  });

  it("reads no reference inside the words, and takes their marks off", () => {
    expect(plain("[see #469 **now** `a[0]`](#42)")).toBe("see #469 now a[0]");
  });

  it("still names a bare reference beside one, and leaves code alone", () => {
    expect(plain("[a](#42) then #469 and `[x](#42)`")).toContain("a then #469 Rehearse and");
  });
});

it("reads long runs in linear time, whole and malformed", () => {
  for (const shape of ["[a](#42) ", "[a]([[b:", "[a]([[", "[`", '[a](#1 "', "[a]([[board:b]]) "]) {
    const source = shape.repeat(Math.ceil(100_000 / shape.length));
    for (const mode of ["block", "plain"]) {
      const started = performance.now();
      markdownHtml(source, { place, mode });
      expect(performance.now() - started, `${mode} ${shape}`).toBeLessThan(2000);
    }
  }
});
