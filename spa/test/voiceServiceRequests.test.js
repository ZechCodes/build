import { describe, expect, it, vi } from "vitest";
import { createServiceRequests } from "../src/core/voiceAgent/serviceRequests.js";

const STEP = 40;
const OFFSET = 400;

function fixture(policyRevision) {
  let time = OFFSET;
  const invalidate = vi.fn();
  const requests = createServiceRequests({ now: () => time, invalidate, policyRevision });
  requests.gate(true);
  const capture = (voiced, blocks, sent = true) => {
    for (let count = 0; count < blocks; count += 1) {
      time += STEP;
      requests.capture({ at: time }, sent, voiced);
    }
    return time;
  };
  const turn = (number, extra = {}) => {
    requests.begin({ turn: number, inputAt: time, ...extra });
    return requests.inspect(`v1-${number}`, false);
  };
  return { requests, capture, turn, invalidate, time: () => time };
}

describe("the service's turn receives only prior independent request evidence", () => {
  it.each([0, 4, 12, 40])("cannot repair a request when speech lasts another %i blocks after loss", (tail) => {
    const f = fixture();
    f.capture(true, 8);
    const original = f.turn(1, { inputClosed: true });
    expect(original.current()).toBe(true);
    f.requests.missed(f.time());
    f.capture(true, tail);
    expect(original.current()).toBe(false);
    expect(f.turn(2, { inputClosed: true })).toMatchObject({ error: "part_not_heard" });
    // A short reply just after the loss cannot reinstate the former request.
    f.capture(true, 8);
    expect(f.turn(3, { inputClosed: true, continues: true })).toMatchObject({ error: "part_not_heard" });
    f.capture(false, 30);
    f.capture(true, 10);
    f.capture(false, 5);
    const fresh = f.turn(4);
    expect(fresh.current()).toBe(true);
    expect(original.current()).toBe(false);
  });

  it("pins an incomplete turn even if a later capture would have qualified a new one", () => {
    const f = fixture();
    f.capture(true, 3);
    expect(f.turn(1)).toMatchObject({ error: "user_must_ask" });
    f.capture(true, 15);
    f.capture(false, 5);
    expect(f.requests.inspect("v1-1", false)).toMatchObject({ error: "user_must_ask" });
    expect(f.turn(2).current()).toBe(true);
  });

  it("requires the bridge's exact input receipt and invalidates all old evidence on Hold", () => {
    const f = fixture();
    f.capture(true, 15);
    f.capture(false, 5);
    expect(f.turn(1, { inputAt: f.time() + 1 })).toMatchObject({ error: "user_must_ask" });
    const before = f.turn(2);
    expect(before.current()).toBe(true);
    f.requests.hold(true);
    f.capture(true, 40);
    f.requests.hold(false);
    expect(before.current()).toBe(false);
    expect(f.turn(3, { continues: true })).toMatchObject({ error: "user_must_ask" });
  });

  it("permits only a screen question after an update when clean capture has no qualifying speech", () => {
    const f = fixture();
    f.capture(false, 5);
    expect(f.turn(1)).toMatchObject({ error: "user_must_ask" });
    expect(f.requests.inspect("v1-1", true).current()).toBe(true);
    f.capture(false, 1, null);
    expect(f.requests.inspect("v1-1", true)).toMatchObject({ error: "part_not_heard" });
  });

  it("ties a continuation and its pending approval to the original policy", () => {
    let revision = 1;
    const f = fixture(() => revision);
    f.capture(true, 15);
    f.capture(false, 5);
    const first = f.turn(1);
    expect(first.current()).toBe(true);
    revision = 2;
    expect(first.current()).toBe(false);
    expect(f.turn(2, { continues: true })).toMatchObject({ revision: null, requestKey: first.requestKey });
    f.capture(false, 15);
    f.capture(true, 15);
    f.capture(false, 5);
    expect(f.turn(3).revision).toBe(2);
  });

  it("keeps the sealed request pending while the microphone reopens", () => {
    const f = fixture();
    f.capture(true, 15);
    f.requests.gate(false);
    const pending = f.turn(1, { inputClosed: true });
    f.requests.gate(true);
    expect(pending.current()).toBe(true);
    f.requests.missed(f.time());
    expect(pending.current()).toBe(false);
  });
});
