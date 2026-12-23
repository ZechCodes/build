// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountComposerExpansion } from "../src/core/composerExpansion.js";

let root, box, input, inside, outside, expansion;
const settle = () => new Promise((resolve) => setTimeout(resolve));
const press = (target) => target.dispatchEvent(new Event("pointerdown", { bubbles: true }));

beforeEach(() => {
  document.body.innerHTML = `<div id="root"><div class="composer"><textarea></textarea><button id="in">m</button></div></div><button id="out">o</button>`;
  root = document.querySelector("#root");
  box = root.querySelector(".composer");
  input = root.querySelector("textarea");
  inside = document.querySelector("#in");
  outside = document.querySelector("#out");
  expansion = mountComposerExpansion(root, { box, input });
});
afterEach(() => expansion.dispose());

const expanded = () => box.classList.contains("is-expanded");

describe("composer expansion", () => {
  it("starts collapsed and expands when the message input is focused", () => {
    expect(expanded()).toBe(false);
    input.focus();
    expect(expanded()).toBe(true);
  });

  it("stays collapsed when only another control is focused", async () => {
    inside.focus();
    await settle();
    expect(expanded()).toBe(false);
  });

  it("keeps the same input, its text and its selection through both changes", async () => {
    input.value = "half a thought";
    input.focus();
    input.setSelectionRange(5, 9);
    outside.focus();
    await settle();
    expect(expanded()).toBe(false);
    expect(root.querySelector("textarea")).toBe(input);
    input.focus();
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["half a thought", 5, 9]);
  });

  it("stays open while focus moves to its own controls", async () => {
    input.focus();
    inside.focus();
    await settle();
    expect(expanded()).toBe(true);
  });

  // Safari gives a pressed button no focus, so the field just loses it.
  it("stays open when a press inside takes focus nowhere, until a press outside", async () => {
    input.focus();
    press(inside);
    input.blur();
    await settle();
    expect(expanded()).toBe(true);
    press(outside);
    await settle();
    expect(expanded()).toBe(false);
  });

  // Or Safari focuses the nearest ancestor that takes focus, which holds the
  // composer too: the conversation host (#369).
  it("stays open when a press inside moves focus to an ancestor", async () => {
    document.body.tabIndex = -1;
    input.focus();
    press(inside);
    document.body.focus();
    await settle();
    expect(expanded()).toBe(true);
    outside.focus();
    await settle();
    expect(expanded()).toBe(false);
  });

  it("collapses when focus leaves", async () => {
    input.focus();
    outside.focus();
    await settle();
    expect(expanded()).toBe(false);
  });

  it("stays open while something holds it, and collapses on release", async () => {
    expansion.expand();
    const release = expansion.hold();
    outside.focus();
    await settle();
    expect(expanded()).toBe(true);
    release();
    release();
    await settle();
    expect(expanded()).toBe(false);
  });

  it("does not open for a popover held from the collapsed row", () => {
    expansion.hold()();
    expect(expanded()).toBe(false);
  });

  it("expands with the caret at the end for a restored draft", () => {
    input.value = "restored";
    expansion.focus();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(8);
    expect(expanded()).toBe(true);
  });

  it("listens to nothing once disposed", () => {
    expansion.dispose();
    input.focus();
    expect(expanded()).toBe(false);
  });
});
