// @vitest-environment jsdom
// What is written for an agent the rail has not read yet (#296).
import { beforeEach, describe, expect, it } from "vitest";
import { composerHtml } from "../src/core/composer.js";
import { handOverAwaitedWords, mountAwaitedComposer, resetAwaitedWords } from "../src/core/awaitedComposer.js";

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
const controllerWithSaved = (body) => {
  let loaded;
  const ready = new Promise((resolve) => { loaded = resolve; });
  return { draftLoaded: () => ready, readDraft: () => ({ body }), loaded: () => loaded() };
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

  it("puts the words after the agent's saved draft and keeps the caret in them", async () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    const handedOver = handOverAwaitedWords(box(), { agentKey: "scope:run-1", caret: { start: 2, end: 2 }, controller });
    expect(box().value).toBe("hello");
    controller.loaded();
    await handedOver;
    expect(box().value).toBe("earlier\n\nhello");
    expect(box().selectionStart).toBe("earlier\n\n".length + 2);
    expect(document.activeElement).toBe(box());
  });

  it("puts what is typed before the saved draft is read after it, once", async () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("earlier");
    const handedOver = handOverAwaitedWords(box(), { agentKey: "scope:run-1", caret: null, controller });
    write("hello there");
    controller.loaded();
    await handedOver;
    expect(box().value).toBe("earlier\n\nhello there");
  });

  it("still holds the words for the next composer when this one is replaced first", async () => {
    holdWords("hello");
    panelWithComposer();
    const first = controllerWithSaved("");
    const lost = handOverAwaitedWords(box(), { agentKey: "scope:run-1", caret: null, controller: first });
    panelWithComposer();
    first.loaded();
    await lost;
    const next = controllerWithSaved("");
    next.loaded();
    await handOverAwaitedWords(box(), { agentKey: "scope:run-1", caret: null, controller: next });
    expect(box().value).toBe("hello");
  });

  it("offers them to no other agent", async () => {
    holdWords("hello");
    panelWithComposer();
    const controller = controllerWithSaved("");
    controller.loaded();
    await handOverAwaitedWords(box(), { agentKey: "scope:run-2", caret: null, controller });
    expect(box().value).toBe("");
  });
});
