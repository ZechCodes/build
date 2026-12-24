// The words of an alert (#511). A bridge takes them from the message's first
// line and stops at 200 characters, wherever that falls.
import { describe, expect, it } from "vitest";
import { alertMarkdown, alertPlain } from "../src/core/alertText.js";

const LIMIT = 200;
/** `end` as the last of 200 characters, after `start` and ordinary words. */
const cutAt = (end, start = "") => {
  const room = LIMIT - start.length - end.length;
  return start + "word ".repeat(Math.ceil(room / 5)).slice(-room) + end;
};
const shown = (text) => alertMarkdown({ text });
const plain = (text, fields = {}) => alertPlain("device", { text, ...fields });

describe("words that were not cut", () => {
  it.each([
    ["a short question", "Which **database** should it use?"],
    ["a short line with no full stop", "Deploy finished"],
    ["a sentence that ends exactly at the limit", cutAt(" to do it?")],
    ["bold words that end exactly at the limit", cutAt(" **to do it.**")],
    ["a mark that is only a mark", "2 * 3 is 6"],
  ])("leaves %s alone", (_name, text) => expect(shown(text)).toBe(text));

  it("reads a detached alert's whole message", () => {
    expect(alertMarkdown({ text: cutAt(" tes"), detached: { body: "All of **it**" } })).toBe("All of **it**");
  });
});

describe("words cut at the limit", () => {
  it("ends at a whole word", () => {
    const text = shown(cutAt(" buttons are only tes"));
    expect(text.endsWith(" buttons are only…")).toBe(true);
  });

  it("counts characters as the bridge does, so an emoji is one", () => {
    expect(shown(`🚀${cutAt(" only tes").slice(1)}`).endsWith(" only…")).toBe(true);
    expect(shown(`🚀${cutAt(" only tes").slice(2)}`).endsWith(" only tes")).toBe(true);
  });

  it.each([
    ["bold", " **so the buttons are only tes", " **so the buttons are only**…"],
    ["bold cut inside its closing mark", " **so the buttons*", " **so the**…"],
    ["emphasis inside bold", " **so *the buttons are only tes", " **so *the buttons are only***…"],
    ["struck words", " ~~so the buttons are only tes", " ~~so the buttons are only~~…"],
    ["code", " `npm run bui", " `npm run`…"],
    ["code holding a mark", " `ls ** more fil", " `ls ** more`…"],
    ["an opening mark with nothing after it", " the buttons **", " the buttons…"],
    ["bold that had closed", " **done** and tes", " **done** and…"],
    ["bold that closed at the last whole word", " **all done** tes", " **all done**…"],
    ["a sentence that had ended", " all done. Nex", " all done. …"],
    ["a comma", " all done, nex", " all done…"],
    ["a sum", " with 2*3 and mor", " with 2*3 and…"],
    ["a name with underscores", " with a_b and mor", " with a_b and…"],
  ])("closes %s", (_name, end, wanted) => expect(shown(cutAt(end)).endsWith(wanted)).toBe(true));

  it.each([
    ["words", " see [the landing pa", " see the landing…"],
    ["address", " see [the landing page](https://example.com/a/lo", " see the landing page…"],
    ["address, before it began", " see [the landing page]", " see the landing page…"],
    ["bare address", " see https://example.com/a/lo", " see…"],
    ["reference", " see [[ws-1:spa/src/ma", " see…"],
    ["words, in bold", " **see [the landing pa", " **see the landing**…"],
  ])("leaves no half link: %s", (_name, end, wanted) => expect(shown(cutAt(end)).endsWith(wanted)).toBe(true));

  it("keeps a whole link", () => {
    expect(shown(cutAt(" [the page](https://example.com/a) has mor")).endsWith(" [the page](https://example.com/a) has…")).toBe(true);
  });

  it("shows one long word as far as it goes", () => {
    expect(shown("x".repeat(LIMIT))).toBe(`${"x".repeat(LIMIT)}…`);
  });
});

describe("the same words on one plain line", () => {
  it("takes the marks off", () => {
    expect(plain("**Zech: a quick check.** See [the page](https://example.com) and `npm test`"))
      .toBe("Zech: a quick check. See the page and npm test");
  });

  it("leaves no mark behind where they were cut", () => {
    const text = plain(cutAt(" the buttons are only tes", "**Zech: "));
    expect(text).not.toContain("*");
    expect(text.endsWith(" the buttons are only…")).toBe(true);
  });
});
