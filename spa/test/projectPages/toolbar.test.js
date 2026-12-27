/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountPageToolbar } from "../../src/core/projectPages/toolbar.js";

const source = { folder: ".build-pages/store", workspace_id: "w" };
const page = { id: "store", title: "Store", source };
const published = [
  { path: "page.json", text: '{"scripts":["js/page.js"]}' },
  { path: "index.html", text: "<p>Welcome!</p>" },
  { path: "js/page.js", text: "const original = 1;" },
];
const pathOf = file => source.folder + "/" + file.path;
let disk, dispose, read, change, stop;
const find = selector => document.querySelector(selector);
const toggle = () => find(".project-page-view-code").click();
const body = () => find(".project-page-source .fsrc");
const status = () => find(".project-page-source [role=status]").textContent;
function mount(record = { source, files: published }) {
  dispose = mountPageToolbar(find("main"), {
    page, document: record, scopeName: "Shop <beta>",
    files: { read, onChange: (listener) => { change = listener; return stop; } },
  }).dispose;
}
beforeEach(() => {
  document.body.innerHTML = '<main><iframe class="project-page-frame"></iframe></main>';
  disk = new Map(published.map(file => [pathOf(file), file.text]));
  read = vi.fn(async path => {
    if (!disk.has(path)) throw new Error("gone");
    return { text: disk.get(path), revision: "new" };
  });
  stop = vi.fn();
});
afterEach(() => dispose());

it("names the folder, opens the script with Build syntax colors and keeps the running frame", async () => {
  mount();
  expect(find("main").textContent).toContain("Shop <beta>");
  expect(read).not.toHaveBeenCalled();
  const frame = find("iframe");
  toggle();
  expect(body().querySelector(".token.keyword").textContent).toBe("const");
  await vi.waitFor(() => expect(status()).toContain("Matches published"));
  expect(read.mock.calls.map(([path]) => path).sort()).toEqual([...disk.keys()].sort());
  findAllFiles().find(tab => tab.textContent === "index.html").click();
  expect(body().textContent).toContain("<p>Welcome!</p>");
  expect(body().querySelector("p")).toBeNull();
  toggle();
  expect(find("iframe")).toBe(frame);
  expect(stop).toHaveBeenCalledOnce();
});
const findAllFiles = () => [...document.querySelectorAll(".project-page-source .ftab-name")];

it("shows drift and lets the reader switch between the current file and the published copy", async () => {
  mount();
  toggle();
  await vi.waitFor(() => expect(status()).toContain("Matches published"));
  const path = pathOf(published[2]);
  disk.set(path, "const newer = 2;");
  change(path);
  await vi.waitFor(() => expect(status()).toContain("Changed since publication"));
  expect(body().textContent).toContain("newer");
  find(".project-page-source-version").click();
  expect(body().textContent).toContain("original");
  disk.delete(path);
  change(null);
  await vi.waitFor(() => expect(status()).toContain("unavailable"));
  expect(body().textContent).toContain("original");
});

it("falls back to the cached, read-only files if the folder is gone", async () => {
  disk.clear();
  mount();
  toggle();
  await vi.waitFor(() => expect(status()).toContain("Source unavailable"));
  expect(status()).toContain("published copy");
  expect(body().textContent).toContain("original");
  expect(find(".project-page-source textarea")).toBeNull();
});

it("keeps legacy pages inspectable without opening their HTML as a preview", () => {
  mount({ html: "<script>window.bad = true</script>" });
  toggle();
  expect(body().textContent).toContain("<script>window.bad = true</script>");
  expect(body().querySelector("script, iframe")).toBeNull();
  expect(status()).toContain("Published copy");
  expect(read).not.toHaveBeenCalled();
});

it("ignores late comparisons and unrelated hints", async () => {
  let finish;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mount();
  toggle();
  change("settings.json");
  expect(read).toHaveBeenCalledTimes(published.length);
  change(null);
  await vi.waitFor(() => expect(status()).toContain("Matches published"));
  finish({ text: "stale" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(status()).toContain("Matches published");
});

it("rechecks a single time when the source directory disappears in a batch of hints", async () => {
  mount();
  toggle();
  await vi.waitFor(() => expect(status()).toContain("Matches published"));
  disk.clear();
  read.mockClear();
  change(source.folder);
  change(source.folder + "/js");
  await vi.waitFor(() => expect(status()).toContain("Source unavailable"));
  expect(read).toHaveBeenCalledTimes(published.length);
});
