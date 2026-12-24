/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownHtml } from "../src/core/markdown.js";
import { installCopyControls } from "../src/core/copyControls.js";
import { messageCopyButtonHtml } from "../src/core/copyButton.js";
import { patchInnerHtml } from "../src/core/domPatch.js";

const memoryStorage = (held = {}) => ({
  held,
  getItem: (key) => held[key] ?? null,
  setItem: (key, value) => { held[key] = value; },
});

let dispose;
let clipboard;
let storage;
let refused;
const install = () => {
  dispose?.();
  dispose = installCopyControls(document, { clipboard: () => clipboard, storage, onRefused: refused });
};
const show = (source) => {
  document.querySelector(".markdown")?.remove();
  document.body.insertAdjacentHTML("beforeend", `<div class="markdown">${markdownHtml(source)}</div>`);
  return document.querySelector(".markdown");
};
const press = async (button) => {
  button.click();
  await vi.advanceTimersByTimeAsync(0);
};
const copied = () => clipboard.writeText.mock.calls.at(-1)?.[0];

beforeEach(() => {
  vi.useFakeTimers();
  clipboard = { writeText: vi.fn(async () => {}) };
  storage = memoryStorage();
  refused = vi.fn();
  install();
});
afterEach(() => {
  dispose?.();
  dispose = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("copying a code block", () => {
  it("copies the exact code, without its label, highlighted or not", async () => {
    for (const fence of ["```js", "```", "~~~unknown"]) {
      const code = 'const a = "<b>&amp;";\n\n  a.go( );  ';
      const host = show(`${fence}\n${code}\n${fence.slice(0, 3)}`);
      await press(host.querySelector(".md-code-copy"));
      expect(copied()).toBe(code);
    }
  });

  it("keeps blank lines the code ends in", async () => {
    await press(show("```\none\n\n\n```").querySelector(".md-code-copy"));
    expect(copied()).toBe("one\n\n");
  });

  it("copies what a block says now, while its message is still being written", async () => {
    const host = show("```js\none");
    const button = host.querySelector(".md-code-copy");
    button.focus();
    patchInnerHtml(host, markdownHtml("```js\none\ntwo\n```\n\nafter"));
    expect(host.querySelector(".md-code-copy")).toBe(button);
    expect(document.activeElement).toBe(button);
    await press(button);
    expect(copied()).toBe("one\ntwo");
  });
});

describe("copying a quote", () => {
  it("copies the text as written, without the marks", async () => {
    await press(show("> one **two**\n>\n> - three\n>    four").querySelector(".md-quote-copy"));
    expect(copied()).toBe("one **two**\n\n- three\n   four");
  });

  it("copies a note without its marks or its kind", async () => {
    await press(show("> [!WARNING]\n> Mind <the> \"gap\"").querySelector(".md-alert > .md-quote-copy"));
    expect(copied()).toBe('Mind <the> "gap"');
  });

  it("gives a code block inside a quote its own button", async () => {
    const host = show("> before\n>\n> ```js\n> code()\n> ```");
    expect(host.querySelectorAll(".copy-button:not(.md-code-wrap)")).toHaveLength(2);
    await press(host.querySelector(".md-code-copy"));
    expect(copied()).toBe("code()");
    await press(host.querySelector(".md-quote-copy"));
    expect(copied()).toBe("before\n\n```js\ncode()\n```");
  });

  it("copies only the inner quote from the inner quote's button", async () => {
    const host = show("> outer\n>\n> > inner");
    await press(host.querySelector(".md-quote .md-quote > .md-quote-copy"));
    expect(copied()).toBe("inner");
  });
});

describe("copying a message", () => {
  it("copies the Markdown that was written", async () => {
    const source = '# Title\n\n**bold** "quoted" <img src=x onerror=alert(1)>\n\n> [!NOTE]\n> x';
    document.body.innerHTML = messageCopyButtonHtml(source);
    expect(document.querySelector("img")).toBeNull();
    await press(document.querySelector(".message-copy"));
    expect(copied()).toBe(source);
  });

  it("offers nothing for a message with no words", () => {
    expect(messageCopyButtonHtml("")).toBe("");
    expect(messageCopyButtonHtml(undefined)).toBe("");
  });
});

describe("what a press says back", () => {
  it("shows a tick for a moment, through a repaint, and says so to a screen reader", async () => {
    const host = show("```\none\n```");
    const button = host.querySelector(".md-code-copy");
    await press(button);
    patchInnerHtml(host, markdownHtml("```\none\ntwo\n```"));
    expect(button.hasAttribute("data-copied")).toBe(true);
    expect(document.querySelector('[role="status"]').textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(2000);
    expect(button.hasAttribute("data-copied")).toBe(false);
    expect(document.querySelector('[role="status"]').textContent).toBe("");
  });

  it("says when the browser refuses the clipboard, and shows no tick", async () => {
    clipboard.writeText.mockRejectedValue(new Error("denied"));
    const button = show("```\none\n```").querySelector(".md-code-copy");
    button.focus();
    await press(button);
    expect(refused).toHaveBeenCalledOnce();
    expect(button.hasAttribute("data-copied")).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it("names every button and puts no words of its own on the page", () => {
    const host = show("```\none\n```\n\n> two");
    expect([...host.querySelectorAll("button")].map((button) => [button.type, button.getAttribute("aria-label")])).toEqual([
      ["button", "Wrap long lines"], ["button", "Copy code"], ["button", "Copy quote"],
    ]);
    for (const button of host.querySelectorAll("button")) expect(button.textContent).toBe("");
  });
});

describe("wrapping long lines", () => {
  const wrapButtons = () => [...document.querySelectorAll(".md-code-wrap")];
  const wrapped = () => document.documentElement.hasAttribute("data-code-wrap");

  it("scrolls by default, and one press wraps every block and is remembered", async () => {
    const host = show("```\none\n```\n\n```\ntwo\n```");
    expect(wrapped()).toBe(false);
    expect(wrapButtons().map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
    await press(wrapButtons()[0]);
    expect(wrapped()).toBe(true);
    expect(wrapButtons().map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "true"]);

    patchInnerHtml(host, markdownHtml("```\none\n```\n\n```\ntwo\nthree\n```\n\n```\nfour\n```"));
    expect(wrapButtons().map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "true", "true"]);

    install();
    expect(wrapped()).toBe(true);
    await press(wrapButtons()[1]);
    expect(wrapped()).toBe(false);
    install();
    expect(wrapped()).toBe(false);
  });

  it("still wraps for this visit when the browser keeps nothing", async () => {
    storage = { getItem() { throw new Error("no"); }, setItem() { throw new Error("no"); } };
    install();
    show("```\none\n```");
    await press(wrapButtons()[0]);
    expect(wrapped()).toBe(true);
  });
});
