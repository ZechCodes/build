import { describe, expect, it, vi } from "vitest";
import { createServiceRequests } from "../src/core/voiceAgent/serviceRequests.js";

const STEP = 40;

function fixture(policyRevision) {
  let time = 400;
  const invalidate = vi.fn();
  const requests = createServiceRequests({ invalidate, policyRevision });
  requests.gate(true);
  const capture = (voiced, blocks) => {
    for (let count = 0; count < blocks; count += 1) {
      time += STEP;
      requests.capture({ at: time }, voiced);
    }
    return time;
  };
  const turn = (number, extra = {}) => {
    requests.begin({ turn: number, inputAt: time, ...extra });
    return requests.inspect(`v1-${number}`);
  };
  return { requests, capture, turn, time: () => time };
}

describe("v1 turn request evidence", () => {
  it.each([
    ["1.4 seconds before the response", 15, 35],
    ["1.6 seconds before the response", 15, 40],
    ["steady noise classified as sound", 100, 0],
    ["a 160 ms reply", 4, 6],
    ["one sound block", 1, 0],
    ["an extended silent tail", 4, 750],
  ])("accepts %s under ordinary policy", (_, sound, tail) => {
    const f = fixture();
    f.capture(true, sound);
    f.capture(false, tail);
    expect(f.turn(1).current?.()).toBe(true);
  });

  it("keeps held or unreceived capture from becoming a request", () => {
    const f = fixture();
    f.capture(true, 15);
    expect(f.turn(1, { inputAt: f.time() + 1 })).toMatchObject({ error: "user_must_ask" });
    const before = f.turn(2);
    expect(before.current?.()).toBe(true);
    f.requests.hold(true);
    f.capture(true, 40);
    f.requests.hold(false);
    expect(before.current()).toBe(false);
    expect(f.turn(3, { continues: true })).toMatchObject({ error: "user_must_ask" });
  });

  it("ties a continuation and its pending approval to the original policy", () => {
    let revision = 1;
    const f = fixture(() => revision);
    f.capture(true, 15);
    const first = f.turn(1);
    expect(first.current?.()).toBe(true);
    revision = 2;
    expect(first.current()).toBe(false);
    expect(f.turn(2, { continues: true })).toMatchObject({ revision: null, requestKey: first.requestKey });
    f.capture(true, 4);
    expect(f.turn(3).revision).toBe(2);
  });

  it("keeps a prior request current through a silent reopen and a later capture", () => {
    const f = fixture();
    f.capture(true, 15);
    f.requests.gate(false);
    const pending = f.turn(1, { inputClosed: true });
    f.requests.gate(true);
    f.capture(false, 1);
    f.capture(true, 4);
    expect(pending.current?.()).toBe(true);
    expect(f.turn(2, { continues: true })).toMatchObject({
      requestKey: pending.requestKey, spokenSince: 400, heardAt: 1000,
    });
    const fresh = f.turn(3);
    expect(fresh.requestKey).not.toBe(pending.requestKey);
    expect(fresh.spokenSince).toBe(1040);
    expect(pending.current()).toBe(false);
  });
});
