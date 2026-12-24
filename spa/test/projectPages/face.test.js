/** @vitest-environment jsdom */
// A page as a face of its project (#410): painted from the cache alone.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { libraryOf } from "./libraryFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const frames = vi.hoisted(() => []);
vi.mock("../../src/core/projectPages/frame.js", () => ({
  mountPageFrame: (host, asked) => {
    const frame = { ...asked, send: vi.fn(), dispose: vi.fn() };
    host.append(host.ownerDocument.createElement("iframe"));
    frames.push(frame);
    return frame;
  },
}));
const { mountProjectPage } = await import("../../src/core/projectPages/face.js");
const { libraryAddress, pageAddress } = await import("../../src/core/projectPages/records.js");
const { writeCached } = await import("../../src/core/localCache.js");

const place = { deviceId: "d", projectId: "p" };
const [assetsPage] = libraryOf().pages;
const holdLibrary = (fields) => writeCached(libraryAddress(place), libraryOf(fields));
const holdPage = (version) => writeCached(pageAddress(place, "assets"), { page_id: "assets", version, html: `<p>${version}` });
let face;
const open = () => {
  document.body.innerHTML = "<main></main>";
  face = mountProjectPage(document.querySelector("main"), {
    place, pageId: "assets", name: () => "Bookshop", project: () => null, feed: () => ({}), go: vi.fn(),
  });
};

beforeEach(async () => { frames.length = 0; await holdLibrary(); await holdPage("v1"); });
afterEach(() => face.dispose());

it("stands from the cache while its device is away", async () => {
  open();
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  expect(frames[0]).toMatchObject({ title: "Assets", html: "<p>v1" });
  expect(frames[0].starting()).toMatchObject({ project: { name: "Bookshop" }, theme: { mode: "light" } });
});

it("tells the page of new assets in place, and opens a new version of the page", async () => {
  open();
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  await holdLibrary({ revision: 2, assets: libraryOf().assets.slice(1) });
  await vi.waitFor(() => expect(frames[0].send).toHaveBeenCalledWith("assets", [expect.objectContaining({ id: "brief" })]));
  expect(frames).toHaveLength(1);

  await holdPage("v2");
  await vi.waitFor(() => expect(frames).toHaveLength(2));
  expect(frames[0].dispose).toHaveBeenCalled();
});

it("tells the page when the app's appearance changes", async () => {
  open();
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  document.documentElement.dataset.theme = "dark";
  await vi.waitFor(() => expect(frames[0].send).toHaveBeenCalledWith("theme", expect.objectContaining({ mode: "dark" })));
  delete document.documentElement.dataset.theme;
});

it("takes a press on the app for no press on the page", async () => {
  Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
  try {
    open();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const ask = () => frames[0].answer("assets.openTask", { id: "brief", version: 3 });
    await expect(ask()).rejects.toThrow("only when the reader presses");
    document.querySelector("iframe").focus();
    await expect(ask()).rejects.toThrow("isn't linked to a task");
    navigator.userActivation.isActive = false;
    await expect(ask()).rejects.toThrow("only when the reader presses");
  } finally {
    delete navigator.userActivation;
  }
});

it.each([
  ["This page is gone", []],
  ["Update Build to open this page", [{ ...assetsPage, api: 2 }]],
])("says %s", async (words, pages) => {
  await holdLibrary({ pages });
  open();
  await vi.waitFor(() => expect(document.querySelector("main").textContent).toContain(words));
  expect(frames).toHaveLength(0);
});
