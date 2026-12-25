// @vitest-environment jsdom
// What is written for an agent the rail has not read yet (#296).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composerHtml } from "../src/core/composer.js";
import { handOverAwaitedWords, hasAwaitedWords, mountAwaitedComposer, resetAwaitedWords } from "../src/core/awaitedComposer.js";

const ids = { input: "box", send: "send", hint: "hint" };

const panelWithComposer = () => {
  document.body.innerHTML = `<div id="panel">${composerHtml({ inputId: "box", sendId: "send", hintId: "hint", attachable: true, voice: true })}</div>`;
  return document.querySelector("#panel");
};
const box = () => document.querySelector("#box");
const write = (words) => {
  box().value = words;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};

/** A controller whose saved draft is read when the test says so. */
const controllerWithSaved = (saved) => {
  let body = "";
  let listener = () => {};
  return {
    joinDraft: (words) => { body = [body, words].filter(Boolean).join("\n\n"); return { body }; },
    onceDraftJoined: (hear) => { listener = hear; },
    type: (words) => { body = words; write(words); },
    loaded: (bothHeldFiles = false) => {
      const before = body;
      body = `${saved}\n\n${before}`;
      listener({ before, body, bothHeldFiles });
    },
  };
};

const holdWords = (words, agentKey = "scope:run-1") => {
  const held = mountAwaitedComposer(panelWithComposer(), { ids, agentKey });
  write(words);
  held.dispose();
};

describe("the composer of an agent not read yet", () => {
  beforeEach(resetAwaitedWords);

  it("takes words and holds Send, attaching and recording", () => {
    mountAwaitedComposer(panelWithComposer(), { ids, agentKey: "scope:run-1" });
    write("hello");
    expect(document.querySelector("#send").disabled).toBe(true);
    expect(document.querySelector("#boxmic").disabled).toBe(true);
    expect(box().disabled).toBe(false);
    expect(box().value).toBe("hello");
  });

  const handOver = (controller, options = {}) => handOverAwaitedWords(box(), {
    agentKey: "scope:run-1", caret: null, controller, ...options });

  it("puts the words after the agent's saved draft and keeps the caret in them", () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    handOver(controller, { caret: { start: 2, end: 2 } });
    expect(box().value).toBe("hello");
    controller.loaded();
    expect(box().value).toBe("earlier\n\nhello");
    expect(box().selectionStart).toBe("earlier\n\n".length + 2);
    expect(document.activeElement).toBe(box());
  });

  it("puts what is typed before the saved draft is read after it, once", () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    handOver(controller);
    controller.type("hello there");
    controller.loaded();
    expect(box().value).toBe("earlier\n\nhello there");
    expect(document.activeElement).not.toBe(box());
  });

  const selection = () => [box().selectionStart, box().selectionEnd, box().selectionDirection];

  it("keeps the direction of a selection made while the words were awaited", () => {
    const held = mountAwaitedComposer(panelWithComposer(), { ids, agentKey: "scope:run-1" });
    write("hello");
    box().focus();
    box().setSelectionRange(1, 4, "backward");
    const caret = held.caret();
    held.dispose();
    panelWithComposer();
    handOver(controllerWithSaved(""), { caret });
    expect(selection()).toEqual([1, 4, "backward"]);
  });

  it("keeps the direction of a selection when no words were held", () => {
    panelWithComposer();
    box().value = "saved words";
    handOver(controllerWithSaved(""), { caret: { start: 2, end: 7, direction: "backward" } });
    expect(selection()).toEqual([2, 7, "backward"]);
  });

  it("keeps the direction of a selection made before the saved draft is read", () => {
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    handOver(controller);
    controller.type("hello there");
    box().focus();
    box().setSelectionRange(2, 7, "backward");
    controller.loaded();
    const joined = "earlier\n\n".length;
    expect(selection()).toEqual([joined + 2, joined + 7, "backward"]);
  });

  it("says that files were attached on both sides, and only then", () => {
    const heard = [false, true].map((bothHeldFiles) => {
      const onFilesJoined = vi.fn();
      holdWords("hello");
      panelWithComposer();
      const controller = controllerWithSaved("earlier");
      handOver(controller, { onFilesJoined });
      controller.loaded(bothHeldFiles);
      return onFilesJoined.mock.calls.length;
    });
    expect(heard).toEqual([0, 1]);
  });

  it("gives the words to the agent's draft once, and leaves a replaced composer alone", () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    handOver(controller);
    expect(hasAwaitedWords("scope:run-1")).toBe(false);
    const replaced = box();
    panelWithComposer();
    controller.loaded();
    expect([replaced.value, box().value]).toEqual(["hello", ""]);
  });

  it("offers them to no other agent", () => {
    holdWords("hello");
    panelWithComposer();
    handOver(controllerWithSaved(""), { agentKey: "scope:run-2" });
    expect(box().value).toBe("");
    expect(hasAwaitedWords("scope:run-1")).toBe(true);
  });
});
