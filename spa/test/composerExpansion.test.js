// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLAPSE_DELAY_MS, mountComposerExpansion } from "../src/core/composerExpansion.js";

let root, box, input, inside, outside, fit, expansion;
const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
const press = (target) => target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
const fire = (target, type) => target.dispatchEvent(new Event(type, { bubbles: true }));
const write = (text) => { input.value = text; expansion.fit(); };

const SHAPES = { "is-expanded is-stacked": "open", "is-stacked": "one line", "": "row" };
const shape = () => SHAPES[["is-expanded", "is-stacked"].filter((name) => box.classList.contains(name)).join(" ")];

const mount = () => mountComposerExpansion(root, { box, input, fit });

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div id="root"><div class="composer"><textarea></textarea><button id="in">m</button></div></div><button id="out">o</button><p id="text">Read me</p>`;
  document.body.removeAttribute("tabindex");
  root = document.querySelector("#root");
  box = root.querySelector(".composer");
  input = root.querySelector("textarea");
  inside = document.querySelector("#in");
  outside = document.querySelector("#out");
  fit = vi.fn();
  expansion = mount();
});
afterEach(() => {
  expansion.dispose();
  document.getSelection().removeAllRanges();
  vi.useRealTimers();
});

/** Nothing moves until the last moment of the delay, and then it takes `end`. */
async function expectCollapse(end = "row") {
  await wait(COLLAPSE_DELAY_MS - 1);
  expect(shape()).toBe("open");
  await wait(1);
  expect(shape()).toBe(end);
}

describe("composer expansion", () => {
  it("waits 15 seconds", () => expect(COLLAPSE_DELAY_MS).toBe(15_000));

  it("starts collapsed and expands when the message input is focused", () => {
    expect(shape()).toBe("row");
    input.focus();
    expect(shape()).toBe("open");
    expect(fit).toHaveBeenCalled();
  });

  it("stays collapsed when only another control is focused", async () => {
    inside.focus();
    await wait(COLLAPSE_DELAY_MS);
    expect(shape()).toBe("row");
  });

  it("keeps the same input, its text and its selection through both changes", async () => {
    input.value = "half a thought";
    input.focus();
    input.setSelectionRange(5, 9);
    outside.focus();
    await settle();
    await expectCollapse("one line");
    expect(root.querySelector("textarea")).toBe(input);
    input.focus();
    expect(shape()).toBe("open");
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["half a thought", 5, 9]);
  });

  it("stays open while focus moves to its own controls", async () => {
    input.focus();
    inside.focus();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
  });

  // Safari gives a pressed button no focus, so the field just loses it.
  it("stays open when a press inside takes focus nowhere, until a press outside", async () => {
    input.focus();
    press(inside);
    input.blur();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
    press(outside);
    await settle();
    await expectCollapse();
  });

  // Or Safari focuses the nearest ancestor that takes focus, which holds the
  // composer too: the conversation host (#369).
  it("stays open when a press inside moves focus to an ancestor", async () => {
    document.body.tabIndex = -1;
    input.focus();
    press(inside);
    document.body.focus();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
    outside.focus();
    await settle();
    await expectCollapse();
  });

  it("stays open while something holds it, and collapses after release", async () => {
    expansion.expand();
    const release = expansion.hold();
    outside.focus();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
    release();
    release();
    await settle();
    await expectCollapse();
  });

  it("does not open for a popover held from the collapsed row, or from one line", async () => {
    expansion.hold()();
    await settle();
    expect(shape()).toBe("row");
    write("draft");
    expansion.hold()();
    await settle();
    expect(shape()).toBe("one line");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expands with the caret at the end for a restored draft", () => {
    input.value = "restored";
    expansion.focus();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(8);
    expect(shape()).toBe("open");
  });
});

describe("the wait before it collapses", () => {
  const leave = async () => { input.focus(); outside.focus(); await settle(); };

  it.each([
    ["the field is focused", () => input.focus(), () => outside.focus()],
    ["another control is focused", () => inside.focus(), () => outside.focus()],
    ["a control is pressed", () => press(inside), () => press(outside)],
    ["a popover holds it", () => { release = expansion.hold(); }, () => release()],
  ])("starts again in full once %s", async (_use, use, stop) => {
    await leave();
    await wait(COLLAPSE_DELAY_MS - 1);
    use();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
    stop();
    await settle();
    await expectCollapse();
  });
  let release;

  it("is not put off by what happens elsewhere", async () => {
    await leave();
    await wait(COLLAPSE_DELAY_MS - 1);
    press(outside);
    outside.blur();
    await wait(1);
    expect(shape()).toBe("row");
  });

  it.each([
    ["scrolling", () => { fire(document.querySelector("#text"), "touchstart"); }, () => fire(document.querySelector("#text"), "touchend")],
    ["dragging the mouse", () => {
      document.querySelector("#text").dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true }), { pointerType: "mouse" }));
    }, () => fire(document.querySelector("#text"), "pointerup")],
    ["holding selected text", () => document.getSelection().selectAllChildren(document.querySelector("#text")),
      () => document.getSelection().removeAllRanges()],
  ])("lets a reader who is %s finish", async (_what, start, stop) => {
    await leave();
    start();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(shape()).toBe("open");
    stop();
    await wait(1000);
    expect(shape()).toBe("row");
  });

  it("leaves nothing running once disposed", async () => {
    await leave();
    expect(vi.getTimerCount()).toBe(1);
    expansion.dispose();
    expect(vi.getTimerCount()).toBe(0);
    input.focus();
    outside.focus();
    await wait(2 * COLLAPSE_DELAY_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(shape()).toBe("open");
  });

  it("starts nothing when it is disposed as the focus leaves", async () => {
    input.focus();
    outside.focus();
    expansion.dispose();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a draft in the collapsed composer", () => {
  it("starts at one line when the draft is there first", () => {
    expansion.dispose();
    input.value = "saved";
    expansion = mount();
    expect(shape()).toBe("one line");
  });

  it("takes its shape at once as text comes and goes", () => {
    write("dictated");
    expect(shape()).toBe("one line");
    write("");
    expect(shape()).toBe("row");
    input.value = "typed by another tool";
    fire(input, "input");
    expect(shape()).toBe("one line");
  });

  it("counts spaces and line breaks as no text", async () => {
    write(" \n\t\n ");
    expect(shape()).toBe("row");
    input.focus();
    outside.focus();
    await settle();
    await expectCollapse("row");
  });

  it("does not close an open composer when its text goes", async () => {
    input.value = "sent";
    input.focus();
    write("");
    expect(shape()).toBe("open");
    outside.focus();
    await settle();
    await expectCollapse("row");
  });

  it("shows the start of a long draft", async () => {
    input.value = "one\n".repeat(40);
    input.focus();
    input.scrollTop = 300;
    outside.focus();
    await settle();
    await expectCollapse("one line");
    expect(input.scrollTop).toBe(0);
  });
});
