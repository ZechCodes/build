// The browser half of the chunk shape. Its mirror is bridge/src/rtc/chunk.rs and
// the two are written from the spec's table, so the boundaries are pinned here
// by the same values.

import { describe, it, expect } from "vitest";
import { CHUNK_BYTES, MAX_REASSEMBLED_BYTES, ChunkError, createReassembler, splitEnvelope, wireText } from "../src/core/chunk.js";

const envelopeOf = (bytes) => "e".repeat(bytes);

function reassemble(parts) {
  const reassembler = createReassembler();
  let completed = null;
  for (const part of parts) completed = reassembler.accept(part);
  return completed;
}

describe("a channel with a lower limit of its own", () => {
  it.each([["whole", (text) => [text]], ["in parts", splitEnvelope]])("refuses one byte past it, %s", (_name, sent) => {
    const accept = (bytes) => {
      const reassembler = createReassembler(CHUNK_BYTES * 2);
      return sent(envelopeOf(bytes)).map((part) => reassembler.accept(part)).at(-1);
    };
    expect(accept(CHUNK_BYTES * 2)).toBe(envelopeOf(CHUNK_BYTES * 2));
    expect(() => accept(CHUNK_BYTES * 2 + 1)).toThrow(ChunkError);
  });
});

describe("wireText", () => {
  it("writes half a character as the replacement a strict reader accepts", () => {
    expect(wireText({ text: "a\ud83d", "\ude42": ["\udfffz"] })).toBe('{"text":"a\ufffd","\ufffd":["\ufffdz"]}');
  });

  it("changes nothing else, including text that only looks like half a character", () => {
    const value = { whole: "\u{1f642}", typed: "\\ud83d", after: "\\\\ud83d\n\u0001" };
    expect(wireText(value)).toBe(JSON.stringify(value));
    expect(JSON.parse(wireText({ text: "\\\ud83d" }))).toEqual({ text: "\\\ufffd" });
  });
});

describe("splitEnvelope", () => {
  it("sends an envelope that fits as itself", () => {
    const envelope = envelopeOf(CHUNK_BYTES);
    expect(splitEnvelope(envelope)).toEqual([envelope]);
  });

  it("cuts one byte past the limit into two parts that round-trip", () => {
    const envelope = envelopeOf(CHUNK_BYTES + 1);
    const parts = splitEnvelope(envelope);
    expect(parts).toHaveLength(2);
    expect(reassemble(parts)).toBe(envelope);
  });

  it("keeps every part inside one message", () => {
    const envelope = envelopeOf(CHUNK_BYTES * 7 + 13);
    const parts = splitEnvelope(envelope);
    expect(parts).toHaveLength(8);
    for (const part of parts) expect(JSON.parse(part).data.length).toBeLessThanOrEqual(CHUNK_BYTES);
    expect(reassemble(parts)).toBe(envelope);
  });

  it("leads every part with the wrapper a receiver tells parts apart by", () => {
    for (const part of splitEnvelope(envelopeOf(CHUNK_BYTES + 1))) {
      expect(part.startsWith('{"part":')).toBe(true);
    }
  });

  it("round-trips text a cut could land inside", () => {
    const envelope = "é".repeat(CHUNK_BYTES + 1);
    expect(reassemble(splitEnvelope(envelope))).toBe(envelope);
  });
});

describe("createReassembler", () => {
  it("answers with nothing until the last part", () => {
    const parts = splitEnvelope(envelopeOf(CHUNK_BYTES * 2));
    const reassembler = createReassembler();
    expect(reassembler.accept(parts[0])).toBeNull();
    expect(reassembler.accept(parts[1])).toBe(envelopeOf(CHUNK_BYTES * 2));
  });

  it("hands an unchunked message straight back", () => {
    expect(createReassembler().accept('{"version":1}')).toBe('{"version":1}');
  });

  it("accepts the whole-frame cap measured in UTF-8 bytes", () => {
    const frame = "é".repeat(MAX_REASSEMBLED_BYTES / 2);
    expect(createReassembler().accept(frame)).toBe(frame);
  });

  it("rejects an unchunked frame one byte past the UTF-8 cap", () => {
    const frame = "é".repeat(MAX_REASSEMBLED_BYTES / 2) + "x";
    expect(() => createReassembler().accept(frame)).toThrow(ChunkError);
  });

  it("round-trips Unicode at the chunked frame cap", () => {
    const frame = "𝄞".repeat(MAX_REASSEMBLED_BYTES / 4);
    expect(reassemble(splitEnvelope(frame))).toBe(frame);
  });

  it.each([[2, 3], [3, 2]])("rejects a chunk count changing from %s to %s", (count, changed) => {
    const reassembler = createReassembler();
    expect(reassembler.accept(JSON.stringify({ part: { id: 7, index: 0, count }, data: "a" }))).toBeNull();
    expect(() => reassembler.accept(JSON.stringify({ part: { id: 7, index: 1, count: changed }, data: "b" })))
      .toThrow(ChunkError);
  });

  it.each([
    { part: { id: 1, index: -1, count: 2 }, data: "x" },
    { part: { id: 1, index: 0, count: -1 }, data: "x" },
    { part: { index: 0, count: 1 }, data: "x" },
    { part: { id: "1", index: 0, count: 1 }, data: "x" },
    { part: { id: 1, index: 0, count: 1 } },
    { part: { id: 1, index: 0, count: 1 }, data: null },
    { part: { id: 1, index: 0, count: 1 }, data: {} },
  ])("rejects malformed chunk fields: %j", (part) => {
    expect(() => createReassembler().accept(JSON.stringify(part))).toThrow(ChunkError);
  });

  it("throws on a missing part — a reassembly that lost one cannot be resumed", () => {
    const parts = splitEnvelope(envelopeOf(CHUNK_BYTES * 3));
    const reassembler = createReassembler();
    reassembler.accept(parts[0]);
    expect(() => reassembler.accept(parts[2])).toThrow(/part/);
  });

  it("throws on a reassembly that starts mid-message", () => {
    const parts = splitEnvelope(envelopeOf(CHUNK_BYTES * 2));
    expect(() => createReassembler().accept(parts[1])).toThrow(/part/);
  });

  it("throws when another message's part arrives mid-reassembly", () => {
    const mine = splitEnvelope(envelopeOf(CHUNK_BYTES * 2));
    const theirs = splitEnvelope(envelopeOf(CHUNK_BYTES * 2));
    const reassembler = createReassembler();
    reassembler.accept(mine[0]);
    expect(() => reassembler.accept(theirs[1])).toThrow(/part/);
  });

  it("throws when a whole envelope arrives mid-reassembly", () => {
    const parts = splitEnvelope(envelopeOf(CHUNK_BYTES * 2));
    const reassembler = createReassembler();
    reassembler.accept(parts[0]);
    expect(() => reassembler.accept('{"version":1}')).toThrow(/part/);
  });

  it("throws past the frame cap rather than growing on a peer's word", () => {
    const half = Math.floor(MAX_REASSEMBLED_BYTES / 2);
    const oversized = [0, 1, 2].map((index) =>
      JSON.stringify({ part: { id: 9, index, count: 3 }, data: envelopeOf(half) }),
    );
    expect(() => reassemble(oversized)).toThrow(/limit/);
  });

  it("throws on a part that is not one", () => {
    expect(() => createReassembler().accept('{"part":{"id":1},"data":"x"}')).toThrow();
    expect(() => createReassembler().accept('{"part":{"id":1,"index":0,"count":0},"data":"x"}')).toThrow();
  });

  it("cuts in the bytes the wire counts, never through a character", () => {
    // Every code point size UTF-8 has, so no slice boundary can avoid one.
    const text = "é☃𝄞a".repeat(CHUNK_BYTES / 2);
    const parts = splitEnvelope(text);

    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const { data } = JSON.parse(part);
      expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(CHUNK_BYTES);
      expect(JSON.stringify(data)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i); // no half a surrogate pair
    }
    expect(reassemble(parts)).toBe(text);
  });

  it("counts an envelope that fits in bytes, not in string units", () => {
    const text = "𝄞".repeat(CHUNK_BYTES / 2); // half the units, twice the bytes each

    expect(splitEnvelope(text).length).toBeGreaterThan(1);
  });
});
