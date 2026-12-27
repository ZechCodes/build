import { expect, it, vi } from "vitest";
import { pageFiles, pageFolder } from "../../src/core/projectPages/files.js";

const place = { projectId: "project", deviceId: "device" };
const source = { workspace_id: "w", source_id: "book", source_path: "/bookshop" };
const workspace = { id: "w", deviceId: "device", project_id: "project", name: "Shelf", entity_id: "entity",
  directories: [{ source_id: "book", is_git: true }] };
const folder = pageFolder(place, source, [workspace], "Bookshop");
const file = (text, revision) => ({ content_b64: btoa(text), revision, editable: true });
const missing = new Error("cannot read data/test: No such file or directory (os error 2)");

it("uses the publishing workspace and falls back only when it has gone", () => {
  expect(folder).toMatchObject({ name: "Shelf", scope: { workspace_id: "w", source_id: "book" } });
  expect(folder.scope).not.toHaveProperty("project_id");
  expect(pageFolder(place, source, undefined, "Bookshop").scope.workspace_id).toBe("w");
  const other = { ...workspace, deviceId: "other" };
  expect(pageFolder(place, source, [other], "Bookshop")).toMatchObject({
    name: "Bookshop", scope: { project_id: "project", source_id: "book", source_path: "/bookshop" },
  });
  expect(pageFolder(place, {}, [], "Bookshop").scope).toEqual({ project_id: "project" });
});

it("lists names only under the chosen source", async () => {
  const rpc = vi.fn().mockResolvedValue({ entries: [{ name: "data", kind: "dir" }, { name: "file", kind: "file", size: 1 }] });
  expect(await pageFiles(folder, rpc).list("")).toEqual([{ name: "data", kind: "directory" }, { name: "file", kind: "file" }]);
  expect(rpc).toHaveBeenCalledWith("fs.tree", { workspace_id: "w", source_id: "book", entity_id: "entity", path: "" });
});

it.each(["", "../file", "a/../file", "/file", "a\\b", "a//b", {}, null])("rejects invalid file path %j", async (path) => {
  const rpc = vi.fn();
  await expect(pageFiles(folder, rpc).write(path, "hello", null)).rejects.toThrow(/relative/);
  expect(rpc).not.toHaveBeenCalled();
});

it("creates exclusively and compares against the new empty file", async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ path: "data/test" }).mockResolvedValueOnce(file("", "blank"))
    .mockResolvedValueOnce(file("hello", "new"));
  const files = pageFiles(folder, rpc);
  expect(await files.write("data/test", "hello", null)).toEqual({ text: "hello", revision: "new" });
  expect(rpc.mock.calls[0]).toEqual(["fs.createFile", { workspace_id: "w", source_id: "book", entity_id: "entity", parent: "data", name: "test" }]);
  expect(rpc.mock.calls[2]).toEqual(["fs.write", { workspace_id: "w", source_id: "book", entity_id: "entity", path: "data/test",
    expected_revision: "blank", content_b64: btoa("hello") }]);
});

it.each(["created", "raced", "edited"])("returns the current contents without overwriting a file someone %s", async (action) => {
  const rpc = vi.fn().mockResolvedValue(file("theirs", "two"));
  if (action === "created") rpc.mockRejectedValueOnce(Object.assign(new Error("exists"), { code: "already_exists" }));
  if (action === "raced") rpc.mockResolvedValueOnce({ path: "test" });
  if (action === "edited") rpc.mockRejectedValueOnce(new Error("revision conflict: file changed since it was opened"));
  await expect(pageFiles(folder, rpc).write("test", "mine", action === "edited" ? "one" : null))
    .rejects.toMatchObject({ code: "CONFLICT", current: { text: "theirs", revision: "two" } });
  expect(rpc.mock.calls.filter(([method]) => method === "fs.write")).toHaveLength(action === "edited" ? 1 : 0);
});

it("distinguishes a missing file from an incomplete read or a refused folder", async () => {
  const files = pageFiles(folder, vi.fn().mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ truncated: true }).mockRejectedValueOnce(new Error("path escapes the worktree")));
  await expect(files.read("data/test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(files.read("test")).rejects.toThrow(/complete/);
  await expect(files.read("test")).rejects.toThrow(/escapes/);
});
