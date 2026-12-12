/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownHtml } from "../src/core/markdown.js";
import { installMarkdownNavigation } from "../src/core/markdownNavigation.js";

let remove;
afterEach(() => { remove?.(); document.body.innerHTML = ""; });
const mount = () => {
  document.body.innerHTML = markdownHtml("Text[^a]\n\n[^a]: Note", { taskLabelScope: "nav" });
  window.history.replaceState(null, "", "#/projects/p/tasks/1");
  remove = installMarkdownNavigation(document);
};

describe("footnote navigation within a routed SPA", () => {
  it("scrolls and focuses a note and its backlink without changing the route", () => {
    mount();
    for (const selector of [".md-footnote-ref a", ".md-footnote-backref"]) {
      const anchor = document.querySelector(selector);
      const target = document.getElementById(anchor.getAttribute("href").slice(1));
      target.scrollIntoView = vi.fn();
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      anchor.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(location.hash).toBe("#/projects/p/tasks/1");
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      expect(document.activeElement).toBe(target);
    }
  });
  it("leaves ordinary links alone and prevents a missing note from navigating", () => {
    mount();
    const anchor = document.querySelector(".md-footnote-ref a");
    document.getElementById(anchor.hash.slice(1)).remove();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchor.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const normal = document.createElement("a");
    normal.href = "#/projects";
    document.body.append(normal);
    const normalEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    normal.dispatchEvent(normalEvent);
    expect(normalEvent.defaultPrevented).toBe(false);
  });
  it("returns cleanup and locates duplicate fallback IDs in the nearest rendered document", () => {
    const html = markdownHtml("Text[^a]\n\n[^a]: Note");
    document.body.innerHTML = `<article>${html}</article><article>${html}</article>`;
    remove = installMarkdownNavigation(document);
    const second = document.querySelectorAll("article")[1];
    const target = second.querySelector(".md-footnotes li");
    target.scrollIntoView = vi.fn();
    second.querySelector(".md-footnote-ref a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(target);
    remove();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    second.querySelector(".md-footnote-ref a").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("heading navigation within a routed SPA", () => {
  it("uses only the clicked document, including when the fragment exists in another document", () => {
    const shared = markdownHtml("[Jump](#shared)\n\n## Shared");
    const missing = markdownHtml("[Missing](#shared)");
    document.body.innerHTML = `<article>${shared}</article><article>${shared}</article><article>${missing}</article>`;
    window.history.replaceState(null, "", "#/projects/p/tasks/1");
    remove = installMarkdownNavigation(document);
    const [first, second, third] = document.querySelectorAll("article");
    const heading = second.querySelector("h2");
    const firstHeading = first.querySelector("h2");
    expect(heading.id).toBe("");
    expect(firstHeading.id).toBe("");
    for (const [article, active] of [[second, heading], [third, heading], [first, firstHeading]]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      article.querySelector("a").dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(active);
      expect(location.hash).toBe("#/projects/p/tasks/1");
    }
  });

  it("resolves GitHub fragments through rendered heading text and reserves duplicate and literal slugs", () => {
    const fragments = ["whats-new--api_v2-θ", "notes", "notes-1", "notes-2", "notes-1-1"];
    const headings = ["What's new  [API_v2](https://example.test) `Θ`? ##", "Notes", "Notes-1", "Notes", "Notes-1"];
    const links = fragments.map((fragment) => `[Jump](#${encodeURI(fragment)})`).join(" ");
    document.body.innerHTML = markdownHtml(`${links}\n\n${headings.map((title) => `## ${title}`).join("\n")}`);
    remove = installMarkdownNavigation(document);
    const targets = document.querySelectorAll("h2");
    const anchors = document.querySelectorAll("p a");
    expect(anchors).toHaveLength(headings.length);
    for (const [index, anchor] of [...anchors].entries()) {
      anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(targets[index]);
    }
  });
});
