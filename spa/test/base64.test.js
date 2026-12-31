import { afterEach, describe, expect, it, vi } from "vitest";
import { base64ByteLength, bytesOfBase64 } from "../src/core/base64.js";

const valid = ["", "YWJj", "YWI=", "YQ==", "YWI", "YQ", "Zh==", "/wCA", " \tY\nW\fI\r= "];
const invalid = ["a", "YQ=", "YQ===", "YWJj=", "Y=Q=", "=YWJ", "ab-_", "YQ==\u000b", "YQ==\u00a0"];
const fromBase64 = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");

afterEach(() => {
  if (fromBase64) Object.defineProperty(Uint8Array, "fromBase64", fromBase64);
  else delete Uint8Array.fromBase64;
});

describe.each(["native", "fallback"])("%s base64 decoding", (path) => {
  function useDecoder() {
    const native = vi.fn((text) => {
      try { return Buffer.from(atob(text), "latin1"); }
      catch { throw new SyntaxError("Invalid base64"); }
    });
    Object.defineProperty(Uint8Array, "fromBase64", {
      value: path === "native" ? native : undefined, configurable: true,
    });
    return native;
  }

  it("preserves bytes, missing values, padding and forgiving whitespace", () => {
    const native = useDecoder();
    const inputs = [...valid, undefined, null, false, 0, 1234];
    for (const input of inputs) {
      const expected = [...Buffer.from(atob(input || ""), "latin1")];
      expect([...bytesOfBase64(input)]).toEqual(expected);
    }
    expect(native).toHaveBeenCalledTimes(path === "native" ? inputs.length : 0);
  });

  it("throws the same error as atob for invalid input", () => {
    useDecoder();
    for (const input of invalid) {
      expect(() => bytesOfBase64(input)).toThrow(expect.objectContaining({ name: "InvalidCharacterError" }));
    }
    expect(() => bytesOfBase64(Symbol())).toThrow(TypeError);
  });
});

describe("base64 byte length", () => {
  it("counts bytes without calling either decoder", () => {
    const lengths = valid.map((input) => atob(input).length);
    const decode = vi.spyOn(globalThis, "atob");
    try {
      expect(valid.map(base64ByteLength)).toEqual(lengths);
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it("rejects malformed base64 the same way as atob", () => {
    for (const input of invalid) {
      expect(() => base64ByteLength(input)).toThrow(expect.objectContaining({ name: "InvalidCharacterError" }));
    }
  });
});
