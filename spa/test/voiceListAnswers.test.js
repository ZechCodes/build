import { expect, it } from "vitest";
import { ANSWER_BYTES, packedChoices, packedList } from "../src/core/voiceAgent/listAnswers.js";

const size = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
const rows = (count, name = "Row") => Array.from({ length: count }, (_, at) => ({ name: `${name} ${at + 1}` }));

it("returns a whole short list with its total and nothing about more", () => {
  expect(packedList(rows(8))).toEqual({ status: "looked_up", total: 8, rows: rows(8) });
  expect(packedList([])).toEqual({ status: "looked_up", total: 0, rows: [] });
});

it("fills the result, then says how many are left and how to get them", () => {
  const all = rows(90, "🌱 A project with a long and leafy name");
  const seen = [];
  let at = 0;
  do {
    const answer = packedList(all, { at, notes: ["Build has not loaded Beast yet."] });
    expect(size(answer)).toBeLessThanOrEqual(ANSWER_BYTES);
    expect(answer.total).toBe(90);
    seen.push(...answer.rows);
    if (answer.next_offset) {
      expect(size(answer)).toBeGreaterThan(ANSWER_BYTES * 0.9);
      expect(answer.note).toMatch(new RegExp(`${90 - answer.next_offset} more.*offset ${answer.next_offset}`, "u"));
    }
    expect(answer.note).toContain("not loaded Beast");
    at = answer.next_offset;
  } while (at);
  expect(seen).toEqual(all);
});

it("says so when an offset is past the end", () => {
  expect(packedList(rows(3), { at: 9 })).toMatchObject({ total: 3, rows: [], note: expect.stringMatching(/only 3/iu) });
});

it("fits choices beside their explanation and says how many it left out", () => {
  const refusal = { error: "ambiguous", hint: "Ask which one." };
  expect(packedChoices(refusal, rows(4))).toEqual({ ...refusal, choices: rows(4) });
  const cut = packedChoices(refusal, rows(200, "A long enough name to fill it"));
  expect(size(cut)).toBeLessThanOrEqual(ANSWER_BYTES);
  expect(cut.hint).toMatch(new RegExp(`${200 - cut.choices.length} more`, "u"));
});
