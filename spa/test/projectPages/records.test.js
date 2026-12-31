/** @vitest-environment jsdom */
// A project's library as this browser holds it (#410): what is asked, what is
// kept, and that everything already kept is painted while the device is away.
import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { libraryOf } from "./libraryFixture.js";

const device = vi.hoisted(() => ({ online: true, era: 1, rpc: null }));
vi.mock("../../src/core/deviceContexts.js", () => ({
  canAnswer: () => device.online,
  deviceContextIdentity: () => String(device.era),
  knownDeviceContext: () => ({ rpc: (...asked) => device.rpc(...asked), active: () => true }),
}));

const place = { deviceId: "device", projectId: "project" };
const MIB = 1024 * 1024;
let records;
let events;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  Object.assign(device, { online: true, era: 1, rpc: vi.fn() });
  records = await import("../../src/core/projectPages/records.js");
  events = await import("../../src/core/projectPages/events.js");
  const { rememberDeviceMethodSupport } = await import("../../src/core/deviceMethodSupport.js");
  await rememberDeviceMethodSupport("device", ["project.library", "project.page", "project.asset_read"]);
});

const asked = (method) => device.rpc.mock.calls.filter(([name]) => name === method);
const last = (paint) => paint.mock.calls.at(-1)?.[0];

it("paints a held library while its device is away", async () => {
  device.rpc.mockResolvedValue(libraryOf());
  await records.refreshLibrary(place);
  device.online = false;
  const paint = vi.fn();
  const stop = records.watchLibrary(place, paint);
  await vi.waitFor(() => expect(last(paint)).toEqual(libraryOf()));
  expect(asked("project.library")).toHaveLength(1);
  stop();
});

it("reads the library again when the project says it changed, and for no other project", async () => {
  device.rpc.mockResolvedValue(libraryOf());
  const stop = records.followLibrary(place);
  await vi.waitFor(() => expect(asked("project.library")).toHaveLength(1));
  events.projectLibraryChangedOn("device", { project_id: "another", revision: 2 });
  events.projectLibraryChangedOn("elsewhere", { project_id: "project", revision: 2 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(asked("project.library")).toHaveLength(1);
  events.projectLibraryChangedOn("device", { project_id: "project", revision: 2 });
  await vi.waitFor(() => expect(asked("project.library")).toHaveLength(2));
  events.projectLibraryChangedOn("device", { project_id: null, revision: 3 });
  await vi.waitFor(() => expect(asked("project.library")).toHaveLength(3));
  stop();
  events.projectLibraryChangedOn("device", { project_id: "project", revision: 4 });
  expect(asked("project.library")).toHaveLength(3);
});

it("reads a page once for each version the library lists", async () => {
  let version = "v1";
  device.rpc.mockImplementation(async (method) => {
    const library = libraryOf();
    library.pages[0].version = version;
    return method === "project.library" ? library : { page_id: "assets", version, html: `<p>${version}` };
  });
  await records.refreshLibrary(place);
  const paint = vi.fn();
  const stop = records.followPage(place, "assets", paint);
  await vi.waitFor(() => expect(last(paint)?.html).toBe("<p>v1"));
  await records.refreshLibrary(place);
  expect(asked("project.page")).toHaveLength(1);
  version = "v2";
  await records.refreshLibrary(place);
  await vi.waitFor(() => expect(last(paint)?.html).toBe("<p>v2"));
  stop();
});

it("asks for no page the library does not list", async () => {
  device.rpc.mockResolvedValue(libraryOf());
  await records.refreshLibrary(place);
  await records.refreshPage(place, "gone");
  expect(asked("project.page")).toHaveLength(0);
});

/** Answers like the bridge: at most a MiB of `bytes` at a time. */
const serves = (bytes) => async (_method, { asset_id, version, offset, length }) => ({
  asset_id, version, size: bytes.length, mime: "image/png", offset,
  content_b64: Buffer.from(bytes.subarray(offset, offset + Math.min(length, MIB))).toString("base64"),
});

it("joins an asset version's pieces, and can stop after its opening bytes", async () => {
  const bytes = Uint8Array.from({ length: 2 * MIB + 7 }, (_, n) => n % 251);
  device.rpc.mockImplementation(serves(bytes));
  const whole = await records.readAsset(place, "hero", 1);
  expect([whole.size, whole.type]).toEqual([bytes.length, "image/png"]);
  expect(asked("project.asset_read").map(([, { offset }]) => offset)).toEqual([0, MIB, 2 * MIB]);
  expect((await records.readAsset(place, "hero", 1, 100)).size).toBe(100);
});

it("says why an asset could not be read", async () => {
  device.rpc.mockRejectedValue(new Error("no such version"));
  await expect(records.readAsset(place, "hero", 9)).rejects.toThrow("no such version");
  device.online = false;
  await expect(records.readAsset(place, "hero", 1)).rejects.toThrow("isn't connected");
});

it("rejects a partial or mismatched fallback page before it can be saved", async () => {
  const bytes = new Uint8Array(2 * MIB + 7);
  const serve = serves(bytes);
  for (const fields of [{ version: 2 }, { offset: 0 }, { content_b64: "" }]) {
    device.rpc.mockImplementation(async (method, params) => {
      const piece = await serve(method, params);
      return params.offset === MIB ? { ...piece, ...fields } : piece;
    });
    await expect(records.readAsset(place, "hero", 1)).rejects.toThrow("changed or could not be read completely");
  }
});
