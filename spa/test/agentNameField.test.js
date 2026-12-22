// @vitest-environment jsdom
// The limits on an agent's name and the note every name input shows them in.

import { describe, expect, it } from "vitest";
import { agentNameLength, agentNameRefusal, normalizedAgentName } from "../src/core/agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, wireAgentNameField } from "../src/core/agentNameField.js";

const TOO_SHORT = "Too short. Use 2–24 characters.";
const TOO_LONG = "Too long. Use 2–24 characters.";

describe("the agent name limits", () => {
  it.each([
    ["nothing", "", 0, ""],
    ["only whitespace", " \t\u00a0\u3000 ", 0, ""],
    ["one character", "a", 1, TOO_SHORT],
    ["two characters", "ab", 2, ""],
    ["24 characters", "a".repeat(24), 24, ""],
    ["25 characters", "a".repeat(25), 25, TOO_LONG],
    ["a name with a symbol", "Prompt & tool polish", 20, ""],
    ["any number of words", "a b c d e f g", 13, ""],
    ["one emoji", "🦀", 1, TOO_SHORT],
    ["24 emoji", "🦀".repeat(24), 24, ""],
    ["25 emoji", "🦀".repeat(25), 25, TOO_LONG],
    ["an emoji joined from several code points", "👩‍💻", 3, ""],
    ["24 characters inside padding", `  ${"a".repeat(24)}  `, 24, ""],
  ])("counts %s", (_what, value, length, refusal) => {
    expect(agentNameLength(value)).toBe(length);
    expect(agentNameRefusal(value)).toBe(refusal);
  });

  it("collapses and trims the whitespace Rust's split_whitespace does", () => {
    const whitespace = "\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
    for (const space of whitespace) expect(normalizedAgentName(`${space}Rail${space}${space}scroll${space}`)).toBe("Rail scroll");
    // JavaScript's own trim() takes the byte order mark; Unicode does not call it whitespace.
    expect(agentNameLength("\ufeffa\u200b")).toBe(3);
  });

  it("reads an absent name as blank", () => {
    expect([undefined, null].map(normalizedAgentName)).toEqual(["", ""]);
  });
});

describe("the name input's note", () => {
  const mount = (value = "") => {
    document.body.innerHTML = `<label for="who">Name</label><input type="text" ${agentNameInputAttributes("who", value)}>${agentNameNoteHtml("who", value)}`;
    const input = document.querySelector("#who");
    wireAgentNameField(input);
    return input;
  };
  const said = (input) => input.getAttribute("aria-describedby").split(" ").map((id) => document.getElementById(id).textContent);
  const type = (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  it("states the limits before anything is typed", () => {
    const input = mount();
    expect(said(input)).toEqual(["2–24 characters", "0 of 24"]);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(input.hasAttribute("maxlength")).toBe(false);
    expect(input.required).toBe(false);
  });

  it("describes a restored name at once, and escapes it", () => {
    const value = `"><b>${"x".repeat(30)}`;
    const input = mount(value);
    expect(input.value).toBe(value);
    expect(said(input)).toEqual([TOO_LONG, "35 of 24"]);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("follows every edit without touching what was typed", () => {
    const input = mount();
    type(input, "a");
    expect(said(input)).toEqual([TOO_SHORT, "1 of 24"]);
    type(input, `  ${"🦀".repeat(25)} `);
    expect(said(input)).toEqual([TOO_LONG, "25 of 24"]);
    expect(input.value).toBe(`  ${"🦀".repeat(25)} `);
    type(input, " Prompt  &  tool polish ");
    expect(said(input)).toEqual(["2–24 characters", "20 of 24"]);
    expect(input.getAttribute("aria-invalid")).toBe("false");
  });

  it("announces the verdict, not every count", () => {
    const input = mount();
    const live = [...document.querySelectorAll('[role="status"]')].map((node) => node.id);
    expect(live).toEqual([input.getAttribute("aria-describedby").split(" ")[0]]);
  });
});
