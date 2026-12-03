// @vitest-environment jsdom
import { expect, it } from "vitest";
import { retainMarkup } from "../src/core/retainedMarkup.js";

it("retains mixed text and comment leaves across changes in node count and content", () => {
  const host = document.createElement("div");
  const render = retainMarkup(host);
  render("<p>Original</p>");
  const paragraph = host.firstChild;

  render("<p>First<!-- marker -->Second</p>");
  expect(host.firstChild).toBe(paragraph);
  expect(paragraph.innerHTML).toBe("First<!-- marker -->Second");
  const [first, comment, second] = paragraph.childNodes;

  render("<p>Updated<!-- new marker -->Last</p>");
  expect(paragraph.innerHTML).toBe("Updated<!-- new marker -->Last");
  expect(paragraph.childNodes[0]).toBe(first);
  expect(paragraph.childNodes[1]).toBe(comment);
  expect(paragraph.childNodes[2]).toBe(second);

  render("<p><!-- final marker --></p>");
  expect(host.firstChild).toBe(paragraph);
  expect(paragraph.innerHTML).toBe("<!-- final marker -->");
});
