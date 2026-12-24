import assert from "node:assert/strict";
import test from "node:test";
import { createAccessTokens } from "../src/access-tokens.mjs";

function clock() {
  let time = 1_000_000;
  const tokens = createAccessTokens({ now: () => time });
  const holds = () => [tokens.current, tokens.previous];
  return { tokens, holds, pass(seconds) { time += seconds * 1000; } };
}
const routine = { routine: true };

test("a routine refresh keeps the replaced token until it expires", () => {
  const { tokens, holds, pass } = clock();
  assert.deepEqual(tokens.replace("one", 900, routine), []);
  assert.deepEqual(holds(), ["one", null]);
  pass(840);
  assert.deepEqual(tokens.replace("two", 900, routine), []);
  assert.deepEqual(holds(), ["two", "one"]);
  pass(59);
  assert.equal(tokens.previous, "one");
  pass(1);
  assert.equal(tokens.previous, null);
  pass(780);
  assert.deepEqual(tokens.replace("three", 900, routine), []);
  assert.deepEqual(holds(), ["three", "two"]);
});

test("a refresh that is not routine abandons the old token", () => {
  const { tokens, holds } = clock();
  tokens.replace("one", 900, routine);
  assert.deepEqual(tokens.replace("two", 900, { routine: false }), ["one"]);
  assert.deepEqual(holds(), ["two", null]);
});

test("a refresh that finishes after the old token expired abandons it", () => {
  const { tokens, holds, pass } = clock();
  tokens.replace("one", 900, routine);
  pass(900);
  assert.deepEqual(tokens.replace("two", 900, routine), ["one"]);
  assert.deepEqual(holds(), ["two", null]);
});

test("a third token while one is still held abandons both older tokens", () => {
  const { tokens, holds } = clock();
  tokens.replace("one", 900, routine);
  tokens.replace("two", 900, routine);
  assert.deepEqual(tokens.replace("three", 900, routine), ["two", "one"]);
  assert.deepEqual(holds(), ["three", null]);
});

test("the same token again changes nothing", () => {
  const { tokens, holds } = clock();
  tokens.replace("one", 900, routine);
  tokens.replace("two", 900, routine);
  assert.deepEqual(tokens.replace("two", 900, { routine: false }), []);
  assert.deepEqual(holds(), ["two", "one"]);
});

test("signing out hands over every live token once", () => {
  const { tokens, holds, pass } = clock();
  tokens.replace("one", 900, routine);
  pass(840);
  tokens.replace("two", 900, routine);
  assert.deepEqual(tokens.abandon(), ["two", "one"]);
  assert.deepEqual(holds(), [null, null]);
  assert.deepEqual(tokens.abandon(), []);
});
