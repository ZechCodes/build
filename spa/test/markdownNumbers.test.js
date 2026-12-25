/** @vitest-environment jsdom */
// A line with room for one line (#630): its task numbers are links, and still
// only numbers.

import { afterEach, describe, expect, it } from "vitest";
import { markdownHtml } from "../src/core/markdown.js";

const place = { deviceId: "dev-1", projectId: "p-1" };
const ownTask = { task_id: "task-7", number: 7, title: "A <title>" };
const draw = (text, options) => {
  document.body.innerHTML = markdownHtml(text, { mode: "numbers", place, ...options });
  return document.body;
};
afterEach(() => { document.body.innerHTML = ""; });

describe("the numbers in one plain line", () => {
  it("links the task the words came with, showing the number and keeping its title on hover", () => {
    const link = draw("#7's agent went idle", { ownTask }).querySelector("a");
    expect(link.hash).toBe("#/device/dev-1/project/p-1/tasks/task-7");
    expect(link.textContent).toBe("#7");
    expect(link.title).toBe("Task #7 — A <title>");
    expect(document.body.textContent).toBe("#7's agent went idle");
  });

  it("leaves a number nothing here knows, part of a word, or without a project, as text", () => {
    expect(draw("#8 and a#7 and #77", { ownTask }).innerHTML).toBe("#8 and a#7 and #77");
    expect(draw("#7", { ownTask, place: null }).innerHTML).toBe("#7");
    expect(draw("#7").innerHTML).toBe("#7");
  });

  it("escapes the words and reads no markup in them", () => {
    expect(draw("<img src=x> **#8**").innerHTML).toBe("&lt;img src=x&gt; **#8**");
  });
});
