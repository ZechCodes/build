// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { defineChunk, warmChunksWhenIdle } from "../src/core/loadChunk.js";

const CHUNK = new URL("/app/static/assets/pdfPreview-abc.js", location.href).href;
const CHROMIUM = `Failed to fetch dynamically imported module: ${CHUNK}`;
const SAFARI = "Importing a module script failed.";
const refused = words => async () => { throw new TypeError(words); };

function link(rel, href) {
  const element = document.createElement("link");
  Object.assign(element, { rel, href });
  return document.head.appendChild(element);
}

afterEach(() => {
  document.querySelector(".notice-x")?.click();
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("shares concurrent requests and keeps the successful retry", async () => {
  const again = vi.fn(async () => "part");
  const get = defineChunk("pdfPreview", refused(CHROMIUM), { loadFrom: again, onDemand: true });
  expect(await Promise.all([get(), get()])).toEqual(["part", "part"]);
  expect(await get()).toBe("part");
  expect(again).toHaveBeenCalledOnce();
  const url = new URL(again.mock.calls[0][0]);
  expect(url.pathname).toBe(new URL(CHUNK).pathname);
  expect(url.search).not.toBe("");
});

it("finds Safari's unnamed file without reloading the shell or its styles", async () => {
  link("modulepreload", "/app/static/assets/deviceContexts-xyz.js");
  link("modulepreload", CHUNK);
  const arrived = link("stylesheet", CHUNK.replace(".js", ".css"));
  const again = vi.fn(async () => "part");
  const get = defineChunk("pdfPreview", refused(SAFARI), { loadFrom: again, onDemand: true });
  expect(await get()).toBe("part");
  expect(again.mock.calls[0][0].split("?")[0]).toBe(CHUNK);
  expect(arrived.isConnected).toBe(true);
});

it("does not import a foreign URL from a failure message or pin the failure", async () => {
  const again = vi.fn();
  const load = vi.fn(refused("Failed to fetch dynamically imported module: https://other.test/example.js"));
  const get = defineChunk("example", load, { loadFrom: again, onDemand: true });
  await expect(get()).rejects.toThrow("Couldn't load this part of Build. Try again in a moment.");
  expect(again).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(2);
  load.mockResolvedValue("part");
  expect(await get()).toBe("part");
});

it("shares one failed version check and notice, then lets the next request succeed", async () => {
  vi.stubEnv("VITE_BUILD_VERSION", "one");
  const check = vi.fn(async () => ({ ok: false, status: 503 }));
  vi.stubGlobal("fetch", check);
  document.body.innerHTML = '<div id="verbar" hidden><span></span></div>';
  const load = vi.fn(refused(SAFARI));
  const get = defineChunk("example", load, { onDemand: true });
  const results = await Promise.allSettled([get(), get()]);
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(check).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledWith("/app/static/version.json", expect.objectContaining({ cache: "no-store" }));
  expect(document.getElementById("verbar").hidden).toBe(true);
  expect(document.querySelector(".notice-summary").textContent).toBe("Couldn't load this part of Build. Try again in a moment.");
  load.mockResolvedValue("part");
  expect(await get()).toBe("part");
});

it("waits for a failed style and keeps trying on the next request", async () => {
  vi.useFakeTimers();
  const failed = link("stylesheet", CHUNK.replace(".js", ".css"));
  const styles = () => document.head.querySelector('link[rel="stylesheet"]');
  const load = vi.fn().mockRejectedValueOnce(new Error(`Unable to preload CSS for ${failed.href}`)).mockResolvedValue("part");
  const get = defineChunk("pdfPreview", load, { onDemand: true });
  const result = get();
  await vi.advanceTimersByTimeAsync(500);
  expect(styles()).not.toBe(failed);
  expect(load).toHaveBeenCalledOnce();
  styles().dispatchEvent(new Event("error"));
  await expect(result).rejects.toThrow("Try again in a moment.");
  const recovered = get();
  await vi.advanceTimersByTimeAsync(0);
  const arrived = styles();
  arrived.dispatchEvent(new Event("load"));
  expect(await recovered).toBe("part");
  expect(styles()).toBe(arrived);
  expect(document.head.querySelectorAll("link")).toHaveLength(1);
});

it("keeps failures during idle quiet and leaves a fresh attempt for the user", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestIdleCallback", vi.fn());
  const cold = vi.fn();
  defineChunk("large", cold, { onDemand: true });
  const load = vi.fn(refused(SAFARI));
  const get = defineChunk("small", load);
  warmChunksWhenIdle();
  warmChunksWhenIdle();
  expect(requestIdleCallback).toHaveBeenCalledOnce();
  expect(load).not.toHaveBeenCalled();
  requestIdleCallback.mock.calls[0][0]();
  await vi.runAllTimersAsync();
  expect(load).toHaveBeenCalledTimes(2);
  expect(cold).not.toHaveBeenCalled();
  expect(document.body.textContent).toBe("");
  load.mockResolvedValue("part");
  expect(await get()).toBe("part");
});
