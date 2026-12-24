// @vitest-environment jsdom
// A message the reader sends travels from the composer to its row, once (#418).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureOutgoingMessage, createOutgoingSends } from "../src/core/outgoingMotion.js";
import { paintThreadEntries, timelineEntries } from "../src/core/thread.js";
import { recordAnimations, stopRecordingAnimations } from "./motionRecorder.js";

let started;
let scroller;
let box;
let row;

const standAt = (element, top, height) => {
  element.getBoundingClientRect = () => ({ top, bottom: top + height, height, left: 0, right: 300, width: 300 });
};
const reduceMotion = (matches) => vi.stubGlobal("matchMedia", () => ({ matches, addEventListener() {}, removeEventListener() {} }));

beforeEach(() => {
  document.body.innerHTML = `<div id="scroller" style="overflow-y:auto"><article id="row"></article></div><div id="box"></div>`;
  [scroller, row, box] = ["scroller", "row", "box"].map((id) => document.getElementById(id));
  standAt(scroller, 0, 600);
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 600 });
  standAt(row, 400, 40);
  standAt(box, 520, 60);
  started = recordAnimations();
});

afterEach(() => {
  stopRecordingAnimations();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("an outgoing message", () => {
  it("starts on the composer's bottom edge as it stood at the press", () => {
    const sent = captureOutgoingMessage(box);
    standAt(box, 560, 20);
    sent.play(row);
    expect(started).toHaveLength(1);
    expect(started[0].element).toBe(row);
    expect(started[0].keyframes[0].transform).toBe("translateY(140px)");
    expect(started[0].options).toMatchObject({ duration: 190, easing: "cubic-bezier(.2,0,0,1)" });
    expect(started[0].options.fill).toBeUndefined();
  });

  it("plays once, and leaves no attribute on the row", () => {
    const sent = captureOutgoingMessage(box);
    row.classList.add("chat-enter");
    sent.play(row);
    sent.play(row);
    expect(started).toHaveLength(1);
    expect(row.className).toBe("");
    expect(row.hasAttribute("style")).toBe(false);
  });

  it("never reaches past the end of the list, which would grow its scroll height", () => {
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 500 });
    captureOutgoingMessage(box).play(row);
    expect(started[0].keyframes[0].transform).toBe("translateY(60px)");
  });

  it.each([
    ["no row", () => null],
    ["a row taken off the page", () => { row.remove(); return row; }],
    ["a row in a hidden panel", () => { scroller.hidden = true; return row; }],
    ["a row below what the reader sees", () => { standAt(row, 700, 40); return row; }],
    ["a row above what the reader sees", () => { standAt(row, -90, 40); return row; }],
  ])("stands still for %s", (_name, rowOf) => {
    captureOutgoingMessage(box).play(rowOf());
    expect(started).toHaveLength(0);
  });

  it("stands still where the composer was not on screen", () => {
    captureOutgoingMessage(null).play(row);
    standAt(box, 0, 0);
    captureOutgoingMessage(box).play(row);
    expect(started).toHaveLength(0);
  });

  it("stands still for a reader who asked for less motion", () => {
    reduceMotion(true);
    captureOutgoingMessage(box).play(row);
    expect(started).toHaveLength(0);
  });

  it("stands still once the press is too long ago to belong to the row", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const sent = captureOutgoingMessage(box);
    clock.mockReturnValue(1500);
    sent.play(row);
    expect(started).toHaveLength(0);
  });
});

describe("sends waiting for their rows", () => {
  const chat = {};

  it("land each on its own row, in any order", () => {
    const sends = createOutgoingSends();
    const second = row.cloneNode();
    scroller.append(second);
    standAt(second, 450, 40);
    sends.hold("one", chat, captureOutgoingMessage(box));
    sends.hold("two", chat, captureOutgoingMessage(box));
    sends.land(chat, (id) => (id === "two" ? second : null));
    sends.land(chat, (id) => (id === "one" ? row : null));
    sends.land(chat, () => row);
    expect(started.map((run) => run.element)).toEqual([second, row]);
  });

  it("land when their conversation is painted under another owner", () => {
    const sends = createOutgoingSends((one, other) => one.id === other.id);
    sends.hold("one", { id: "chat" }, captureOutgoingMessage(box));
    sends.land({ id: "chat" }, () => null);
    sends.land({ id: "chat" }, () => row);
    expect(started.map((run) => run.element)).toEqual([row]);
  });

  it("are dropped when another conversation is painted", () => {
    const sends = createOutgoingSends();
    sends.hold("one", chat, captureOutgoingMessage(box));
    sends.land({}, () => null);
    sends.land(chat, () => row);
    expect(started).toHaveLength(0);
  });
});

describe("the row of a message being sent", () => {
  const said = (sequence, over = {}) => ({ type: "message", data: { sequence, role: "agent", body: `message ${sequence}`, created_at: "2026-07-24T12:00:00Z", ...over } });
  const pending = (over = {}) => said(null, { role: "user", operation_id: "op-1", body: "mine", ...over });
  let host;
  const paint = (items) => paintThreadEntries(host, timelineEntries(items, "Claude", "thread-1", []));
  const mine = () => [...host.querySelectorAll(".chat-msg.user")];

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    paint([said(1), said(2)]);
    paint([said(1), said(2), pending()]);
  });

  it.each([
    ["its acknowledgement", [said(1), said(2), pending({ sequence: 3 })]],
    ["an acknowledgement after a reply overtook it", [said(1), said(2), said(3), pending({ sequence: 4 })]],
    ["a reply landing before it is acknowledged", [said(1), said(2), said(3), pending()]],
  ])("is the same element through %s", (_name, items) => {
    const [row] = mine();
    row.classList.remove("chat-enter");
    paint(items);
    expect(mine()).toEqual([row]);
    expect(row.classList.contains("chat-enter")).toBe(false);
  });

  it("is keyed by its sequence once it has one", () => {
    paint([said(1), said(2), pending({ sequence: 3 })]);
    expect(mine()[0].dataset.key).toBe("3");
  });

  it("keeps the row of a new agent's first message, which starts under a made-up sequence", () => {
    paint([pending({ sequence: "pending:message" })]);
    const [row] = mine();
    paint([pending({ sequence: 1 })]);
    expect(mine()).toEqual([row]);
  });
});
