// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { loadChunk } from "../src/core/loadChunk.js";

const FILES = "https://build.test/app/static/assets/";
const CHUNK = `${FILES}pdfPreview-abc.js`;
const CHROMIUM = `Failed to fetch dynamically imported module: ${CHUNK}`;
const SAFARI = "Importing a module script failed.";
const refused = (words) => async () => { throw new TypeError(words); };

/** What the build adds to the head for a file. */
function link(rel, file) {
  const element = document.createElement("link");
  Object.assign(element, { rel, href: FILES + file });
  return document.head.appendChild(element);
}

afterEach(() => document.head.replaceChildren());

it("loads a part once when it arrives", async () => {
  const again = vi.fn();
  expect(await loadChunk("pdfPreview", async () => "part", again)).toBe("part");
  expect(again).not.toHaveBeenCalled();
});

it("asks for one that failed at an address the browser has not given up on", async () => {
  const again = vi.fn(async () => "part");
  expect(await loadChunk("pdfPreview", refused(CHROMIUM), again)).toBe("part");
  await loadChunk("pdfPreview", refused(CHROMIUM), again);
  const [first, second] = again.mock.calls.map(([address]) => address);
  expect(new URL(first).pathname).toBe(new URL(CHUNK).pathname);
  expect(second).not.toBe(first);
});

it("finds the address in the page when the error does not name it, as in Safari", async () => {
  link("modulepreload", "deviceContexts-xyz.js");
  link("modulepreload", "pdfPreview-abc.js");
  const again = vi.fn(async () => "part");
  expect(await loadChunk("pdfPreview", refused(SAFARI), again)).toBe("part");
  expect(again.mock.calls[0][0].split("?")[0]).toBe(CHUNK);
});

it("asks for styles that never arrived again, and does not open the part without them", async () => {
  link("modulepreload", "pdfPreview-abc.js");
  link("stylesheet", "index-abc.css");
  const failed = link("stylesheet", "pdfPreview-abc.css");
  const styles = () => document.head.querySelector('link[href$="pdfPreview-abc.css"]');
  await expect(loadChunk("pdfPreview", refused(`Unable to preload CSS for ${failed.href}`), vi.fn())).rejects.toThrow("CSS");

  const load = vi.fn(async () => "part");
  const stillDown = loadChunk("pdfPreview", load);
  expect(styles()).not.toBe(failed);
  styles().onerror();
  await expect(stillDown).rejects.toThrow("pdfPreview-abc.css");
  expect(load).not.toHaveBeenCalled();

  const backUp = loadChunk("pdfPreview", load);
  const arrived = styles();
  arrived.onload();
  expect(await backUp).toBe("part");
  expect(await loadChunk("pdfPreview", load)).toBe("part");
  expect(styles(), "and only until they arrive").toBe(arrived);
  expect(document.head.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(2);
});

it("keeps styles that did arrive", async () => {
  link("modulepreload", "pdfPreview-abc.js");
  const arrived = link("stylesheet", "pdfPreview-abc.css");
  expect(await loadChunk("pdfPreview", refused(SAFARI), async () => "part")).toBe("part");
  expect(arrived.isConnected).toBe(true);
});

it("passes on a failure that names no address, or that comes back", async () => {
  await expect(loadChunk("pdfPreview", refused(SAFARI), vi.fn())).rejects.toThrow("Importing");
  await expect(loadChunk("pdfPreview", refused(CHROMIUM), refused("still down"))).rejects.toThrow("still down");
});
