import { expect, it, vi } from "vitest";
import { loadChunk } from "../src/core/loadChunk.js";

const CHUNK = "https://build.test/app/static/pdfPreview-abc.js";
const refused = (words = `Failed to fetch dynamically imported module: ${CHUNK}`) => async () => { throw new TypeError(words); };

it("loads a chunk once when it arrives", async () => {
  const again = vi.fn();
  expect(await loadChunk(async () => "chunk", again)).toBe("chunk");
  expect(again).not.toHaveBeenCalled();
});

it("asks for one that failed under an address the browser has not given up on", async () => {
  const again = vi.fn(async () => "chunk");
  expect(await loadChunk(refused(), again)).toBe("chunk");
  await loadChunk(refused(), again);
  const [first, second] = again.mock.calls.map(([address]) => address);
  expect(new URL(first).pathname).toBe(new URL(CHUNK).pathname);
  expect(second).not.toBe(first);
});

it("passes on a failure that names no address, or that comes back", async () => {
  await expect(loadChunk(refused("Importing a module script failed."), vi.fn())).rejects.toThrow("Importing");
  await expect(loadChunk(refused(), refused("still down"))).rejects.toThrow("still down");
});
