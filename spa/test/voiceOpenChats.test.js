import { expect, it } from "vitest";
import { createOpenChats } from "../src/core/voiceAgent/openChats.js";

function screen(first) {
  let time = 0;
  let open = first;
  const chats = createOpenChats(() => open, () => time);
  return { since: (when) => chats.since(when), at(when, key) { time = when; open = key; chats.note(); } };
}

it("means the open chat when it was open all the while", () => {
  const { since, at } = screen("harbor");
  at(10, "lantern");
  expect(since(20)).toEqual({ changed: false, chats: ["lantern"] });
  expect(since(5)).toEqual({ changed: true, chats: ["harbor", "lantern"] });
});

it("counts a chat opened or closed since then as a change, but not a page with no chat in between", () => {
  const { since, at } = screen(null);
  at(10, "harbor");
  expect(since(5)).toMatchObject({ changed: true, chats: ["harbor"] });
  at(20, null);
  expect(since(15)).toMatchObject({ changed: true });
  at(30, "harbor");
  expect(since(15)).toEqual({ changed: false, chats: ["harbor"] });
});

it("treats an unknown time as before everything it remembers", () => {
  const { since, at } = screen("harbor");
  at(10, "lantern");
  expect(since(undefined).changed).toBe(true);
});
