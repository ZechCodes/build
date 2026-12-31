/** @vitest-environment jsdom */
// What the app does for a page (#410).
import { beforeEach, expect, it, vi } from "vitest";
import { libraryOf } from "./libraryFixture.js";

const mocks = vi.hoisted(() => ({ readAsset: vi.fn(), saveMediaBody: vi.fn(), openRequestDialog: vi.fn(), openAttachmentLightbox: vi.fn() }));
vi.mock("../../src/core/projectPages/records.js", async (original) => ({ ...await original(), readAsset: mocks.readAsset }));
vi.mock("../../src/core/attachmentDownload.js", async (original) => ({ ...await original(), saveMediaBody: mocks.saveMediaBody }));
vi.mock("../../src/core/projectPages/requestDialog.js", () => ({ openRequestDialog: mocks.openRequestDialog }));
vi.mock("../../src/core/threadAttachmentLightbox.js", () => ({ openAttachmentLightbox: mocks.openAttachmentLightbox }));
const { pageActions } = await import("../../src/core/projectPages/actions.js");

const place = { deviceId: "d", projectId: "p" };
const [hero, brief] = libraryOf().assets;
const go = vi.fn();
const actionsWith = (project = { projectId: "p" }) =>
  pageActions({ place, pageId: "assets", project: () => project, feed: () => ({ workspaces: [] }), go, anchor: () => null });
beforeEach(() => { vi.clearAllMocks(); mocks.readAsset.mockResolvedValue(new Blob([new Uint8Array(68)], { type: "image/png" })); });

it("saves the version pressed under its own file name, once for two presses", async () => {
  const actions = actionsWith();
  const about = { asset: hero, version: hero.versions[0] };
  await Promise.all([actions.download(about), actions.download(about)]);
  expect(mocks.readAsset).toHaveBeenCalledExactlyOnceWith(place, "hero", 1, Infinity, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(mocks.saveMediaBody).toHaveBeenCalledExactlyOnceWith(expect.anything(), "hero-v1.png");
  await actions.download(about);
  expect(mocks.saveMediaBody).toHaveBeenCalledTimes(2);
});

it("opens a picture in the viewer, and says what it cannot show", () => {
  const actions = actionsWith();
  actions.open({ asset: hero, version: hero.versions[1] });
  expect(mocks.openAttachmentLightbox.mock.calls[0][0][0]).toMatchObject({ kind: "image", name: "hero-v2.png" });
  expect(() => actions.open({ asset: brief, version: brief.versions[0] })).toThrow("Download it instead");
});

it("goes to a version's own task", () => {
  const actions = actionsWith();
  actions.openTask({ version: hero.versions[1] });
  expect(go).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1" }));
  expect(() => actions.openTask({ version: hero.versions[0] })).toThrow("isn't linked to a task");
});

it("opens a request only where the project takes tasks", () => {
  const asked = { title: "", body: "" };
  actionsWith().request(null, asked);
  expect(mocks.openRequestDialog).toHaveBeenCalledWith(expect.objectContaining({ about: null, asked, pageId: "assets" }));
  expect(() => actionsWith(null).request(null, asked)).toThrow("isn't taking new tasks");
});
