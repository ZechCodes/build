import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const styles = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
const themeBlocks = {
  light: styles.match(/:root \{([^}]+)\}/)?.[1],
  dark: styles.match(/:root\[data-theme="dark"\] \{([^}]+)\}/)?.[1],
};
const tokensIn = (block) => Object.fromEntries(
  [...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map((match) => [match[1], match[2]]),
);

function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map((part) => Number.parseInt(part, 16) / 255);
  const [red, green, blue] = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function contrast(one, two) {
  const [lighter, darker] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("chat bubble colours", () => {
  it.each(["light", "dark"])("keeps every user bubble ink at WCAG AA contrast in %s", (theme) => {
    const tokens = tokensIn(themeBlocks[theme]);
    const background = tokens["user-bubble"];
    expect(background).toBeTruthy();
    for (const name of ["user-bubble-ink", "user-bubble-link", "user-bubble-muted", "user-bubble-warn", "user-bubble-error"]) {
      const foreground = tokens[name];
      expect(foreground, name).toBeTruthy();
      expect(contrast(background, foreground), name).toBeGreaterThanOrEqual(4.5);
    }
  });

});

/// Whether the text at `at` opens a rule: it starts the sheet or a line, or
/// follows the rule before it.
const opensRule = (at) => at === 0 || /[}\n][ \t]*$/.test(styles.slice(0, at));

/// The declarations of the one rule whose selector is exactly `selector`.
function ruleOf(selector) {
  const opening = `${selector} {`;
  let at = styles.indexOf(opening);
  while (at >= 0 && !opensRule(at)) at = styles.indexOf(opening, at + 1);
  if (at < 0) return null;
  const from = at + opening.length;
  return styles.slice(from, styles.indexOf("}", from));
}

describe("the conversation's rows", () => {
  it("puts nobody's words in a bubble", () => {
    expect(styles).toMatch(/^\.thread-comment-card \{[^}]+border-radius:0; background:transparent/m);
    expect(styles).not.toMatch(/\.thread-message[^{}]*\{[^}]*var\(--user-bubble/);
    expect(styles).not.toMatch(/\.thread-message\.user[^{}]*\{[^}]*align-self:flex-end/);
    expect(styles).not.toMatch(/\.thread-message[^{}]*\{[^}]*width:min\(/);
    expect(styles).not.toMatch(/\.thread-message:is\([^)]*\.(?:user|agent)[^)]*\) \.thread-comment-card/);
    expect(styles).not.toMatch(/\.thread-message\.(?:user|agent) \.thread-comment-card/);
  });

  it("stands a face in a gutter beside the head and the words", () => {
    expect(ruleOf(".chat-msg")).toMatch(/display:grid; grid-template-columns:var\(--chat-gutter\) minmax\(0, 1fr\)/);
    expect(ruleOf(".chat-msg > *")).toMatch(/grid-column:2/);
    expect(ruleOf(".chat-msg > .chat-avatar")).toMatch(/grid-column:1/);
    expect(ruleOf(".chat-avatar")).toMatch(/width:28px; height:28px/);
    expect(styles).toMatch(/\.thread-timeline \{[^}]*--chat-gutter:40px/);
    expect(styles).not.toMatch(/\.thread-avatar \{ display:none/);
  });

  it("drops the face and the head of a speaker going on", () => {
    expect(ruleOf(".chat-msg.thread-continues > :is(.chat-avatar, .chat-msg-head)")).toMatch(/display:none/);
    expect(ruleOf(".thread-timeline > .chat-msg.thread-continues"))
      .toMatch(/margin-top:calc\(8px - var\(--thread-gap\)\)/);
  });

  it("starts every other row on the edge the words start on", () => {
    expect(ruleOf(".thread-timeline > :is(.thread-quiet-row, .thread-sent, .thread-event)"))
      .toMatch(/margin-left:var\(--chat-gutter\)/);
  });

  it("keeps what another agent sent in as a ruled card", () => {
    expect(ruleOf(".thread-message.from-agent .thread-comment-card"))
      .toMatch(/border:1px solid var\(--line\); border-radius:10px; background:var\(--input, var\(--panel2\)\)/);
  });

  it("names a day on a hairline and rules Unread in the accent", () => {
    expect(ruleOf(".chat-divider::before, .chat-divider::after")).toMatch(/height:1px; background:var\(--line\)/);
    expect(ruleOf(".chat-divider-unread")).toMatch(/color:var\(--accent\)/);
    expect(ruleOf(".chat-divider-unread::after")).toMatch(/display:none/);
    expect(styles).not.toMatch(/\.(?:chat-divider|thread-unread-line)[^{}]*\{[^}]*text-transform:uppercase/);
  });

  it("reads its colours from the theme's names and never from the dim one", () => {
    const chatRules = [...styles.matchAll(/^\.chat-[^{]*\{[^}]*\}/gm)].map((match) => match[0]);
    expect(chatRules.length).toBeGreaterThan(8);
    for (const rule of chatRules) {
      expect(rule).not.toMatch(/var\(--dim\)/);
      expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(rule).not.toMatch(/accent-fill/);
    }
  });
});
