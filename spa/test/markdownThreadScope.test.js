/** @vitest-environment jsdom */
import { expect, it } from "vitest";
import { installMarkdownNavigation } from "../src/core/markdownNavigation.js";
import { threadHtml } from "../src/core/thread.js";

it("gives identical notes in separate messages distinct stable document ids", () => {
  const body = "The result[^note].\n\n[^note]: More detail.";
  const thread = { id: "thread-one", items: ["message-a", "message-b"].map((id, sequence) => ({
    type: "message", data: { id, sequence: sequence + 1, role: "agent", body },
  })) };
  const html = threadHtml(thread);
  const host = document.createElement("div");
  host.innerHTML = html;
  const notes = [...host.querySelectorAll(".md-footnotes li")];
  expect(notes).toHaveLength(2);
  expect(new Set(notes.map((note) => note.id)).size).toBe(2);
  expect(threadHtml(thread)).toBe(html);
  for (const message of host.querySelectorAll(".thread-message")) {
    const reference = message.querySelector(".md-footnote-ref a");
    expect(reference.getAttribute("href")).toBe(`#${message.querySelector(".md-footnotes li").id}`);
  }
});

it("keeps heading jumps in the thread message that owns the link", () => {
  const body = "[Jump](#notes)\n\n## Notes";
  const thread = { id: "thread-two", items: ["message-c", "message-d"].map((id, sequence) => ({
    type: "message", data: { id, sequence: sequence + 1, role: "agent", body },
  })) };
  const host = document.createElement("div");
  host.innerHTML = threadHtml(thread);
  document.body.append(host);
  const remove = installMarkdownNavigation(host);
  try {
    const [first, second] = host.querySelectorAll(".thread-message");
    second.querySelector(".md-anchor").click();
    expect(document.activeElement).toBe(second.querySelector("h2"));
    first.querySelector(".md-anchor").click();
    expect(document.activeElement).toBe(first.querySelector("h2"));
  } finally {
    remove();
    host.remove();
  }
});
