// @vitest-environment jsdom
import { expect, it } from "vitest";
import { replyQuoteHtml } from "../src/core/replyQuote.js";

const render = (options) => {
  const host = document.createElement("div");
  host.innerHTML = replyQuoteHtml(options);
  return host.firstElementChild;
};

it("names the author, quotes only text and points to the exact message", () => {
  const quote = render({ author: "You & I", excerpt: "Hello\n<img src=x>", target: 'a"b' });
  expect(quote.type).toBe("button");
  expect(quote.dataset.quoteJump).toBe('a"b');
  expect(quote.textContent).toBe("↩ You & I: Hello <img src=x>");
  expect(quote.querySelector("img")).toBeNull();
});

it("keeps a quote readable without a target", () => {
  const quote = render({ author: "Ada", excerpt: "Start" });
  expect(quote.textContent).toBe("↩ Ada: Start");
  expect(quote.matches("button, a, [tabindex], [data-quote-jump]")).toBe(false);
});
