// What a page is told and may ask for (#410). A page is an agent's code, so
// these are the app's side of a boundary.
import { beforeEach, expect, it, vi } from "vitest";
import { pageMethods, publicAssets } from "../../src/core/projectPages/methods.js";
import { libraryOf } from "./libraryFixture.js";

let library, actions, pressed, answer;
beforeEach(() => {
  library = libraryOf();
  pressed = true;
  actions = Object.fromEntries(["preview", "open", "download", "openTask", "request"].map((name) => [name, vi.fn(() => name)]));
  answer = pageMethods({ library: () => library, actions, pressed: () => pressed });
});

it("lists assets, last changed first, without the ids and hashes the app keeps", async () => {
  const listed = await answer("assets.list");
  expect(listed.map(({ id }) => id)).toEqual(["brief", "hero"]);
  expect(listed[1].versions[1]).toEqual({
    version: 2, fileName: "hero-v2.png", mime: "image/png", size: 68, createdAt: "2026-12-02T10:00:00Z",
    task: { number: 7, title: "Draw the hero" }, note: "Warmer",
  });
  expect(JSON.stringify(listed)).not.toMatch(/agent-1|task-1|sha256|0000/);
  expect(publicAssets(null)).toEqual([]);
});

it("hands an action the exact version named", async () => {
  await answer("assets.download", { id: "hero", version: 1 });
  expect(actions.download).toHaveBeenCalledWith({ asset: library.assets[0], version: library.assets[0].versions[0] });
});

it.each(["assets.preview", "assets.open", "assets.download", "assets.openTask"])("refuses %s of what the project does not list", async (method) => {
  await expect(answer(method, { id: "hero", version: 9 })).rejects.toThrow("no such asset version");
  await expect(answer(method, { id: "__proto__", version: 1 })).rejects.toThrow("no such asset version");
  await expect(answer(method)).rejects.toThrow("no such asset version");
});

it.each(["assets.open", "assets.download", "assets.openTask", "requests.open"])("does %s only on the reader's press", async (method) => {
  pressed = false;
  await expect(answer(method, { id: "hero", version: 1 })).rejects.toThrow("only when the reader presses");
  for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
});

it("opens a request about a version, or a fresh one, with words of a bounded length", async () => {
  await answer("requests.open", { assetId: "hero", version: 2, body: "Bluer" });
  expect(actions.request).toHaveBeenLastCalledWith(
    { asset: library.assets[0], version: library.assets[0].versions[1] }, { title: "", body: "Bluer" });
  await answer("requests.open", { title: "t".repeat(900) });
  expect(actions.request).toHaveBeenLastCalledWith(null, { title: "t".repeat(200), body: "" });
  await expect(answer("requests.open", { body: { toString: () => "x" } })).rejects.toThrow("must be text");
  await expect(answer("requests.open", { assetId: "hero" })).rejects.toThrow("no such asset version");
});

it.each(["rpc", "constructor", "tasks.create", "", undefined])("has no method %s", async (method) => {
  await expect(answer(method, {})).rejects.toThrow("The page API has no");
});

it("lets a page edit its own files without a press or any caller-supplied scope", async () => {
  const files = { read: vi.fn(), write: vi.fn(), list: vi.fn() };
  const call = pageMethods({ files, actions, pressed: () => false });
  const params = { path: "values.json", workspace_id: "other", text: "{}", revision: "base" };
  await call("files.read", params);
  await call("files.write", params);
  await call("files.list", params);
  expect(files.read).toHaveBeenCalledWith("values.json");
  expect(files.write).toHaveBeenCalledWith("values.json", "{}", "base");
  expect(files.list).toHaveBeenCalledWith("values.json");
  await expect(call("fs.write", params)).rejects.toThrow("no fs.write");
});
