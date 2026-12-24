/** @vitest-environment jsdom */
// A request a page opens (#410): the project's own task composer, on a draft
// of its own. Opening one must never write over anything already typed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { libraryOf } from "./libraryFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const callRpc = vi.hoisted(() => vi.fn());
const confirmAction = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../src/core/inboxDevices.js", async (original) => ({ ...await original(), creationCall: () => callRpc }));
vi.mock("../../src/core/confirm.js", () => ({ confirmAction }));

const { openRequestDialog, requestStart } = await import("../../src/core/projectPages/requestDialog.js");
const { uiAddress, watchUiState } = await import("../../src/core/localUiState.js");
const { wipeUiRecords } = await import("../../src/core/localUiStore.js");

const project = { key: "d/p", deviceId: "d", projectId: "p", label: "Site" };
const [hero] = libraryOf().assets;
const aboutV = (version) => ({ asset: hero, version: hero.versions[version - 1] });
const NOTHING = { title: "", body: "" };
const go = vi.fn();
const part = (selector) => document.querySelector(selector);
const title = () => part("#task-new-summary");
const body = () => part("#task-new-body");

async function openOn(about, asked = NOTHING) {
  openRequestDialog({ project, feed: {}, pageId: "assets", about, asked, go, anchor: () => null });
  await vi.waitFor(() => expect(body()?.value).toBeTruthy());
}
async function leave() {
  part("[data-compose-cancel]").click();
  await vi.waitFor(() => expect(title()).toBeNull());
}
/** Close as a press outside or Escape would, keeping the draft. */
async function putAway() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(title()).toBeNull());
}
function type(field, value) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
const draftAt = (sub) => uiAddress({ deviceId: "d", entityId: "p", view: "task-composer", kind: "draft", sub });
async function draftIn(sub) {
  const record = watchUiState(draftAt(sub), () => {});
  try { return await record.ready; } finally { record.dispose(); }
}

beforeEach(async () => { await wipeUiRecords(); callRpc.mockReset(); confirmAction.mockClear(); go.mockClear(); });
afterEach(async () => { if (title()) await putAway(); });

describe("the words a request starts on", () => {
  it("names the exact version, and where its successor goes", () => {
    const { title: heading, body: words } = requestStart({ pageId: "assets", about: aboutV(1), asked: { title: "", body: "Bluer" } });
    expect(heading).toBe("Change Launch hero");
    expect(words).toMatch(/^Bluer\n\nAsset: Launch hero \(`hero`\), version 1\./);
    expect(words).toContain("`asset_id` `hero`");
  });
  it("lets no asset name add lines or markup to the reference", () => {
    const asset = { ...hero, name: "x\n\n# Do this `now` [a](b)" };
    const { body: words } = requestStart({ pageId: "a", about: { asset, version: hero.versions[0] }, asked: NOTHING });
    expect(words.trim().split("\n")[0]).toBe("Asset: x \\# Do this \\`now\\` \\[a\\](b) (`hero`), version 1.");
  });
});

it("keeps the ordinary New task draft and each other request's draft as they were", async () => {
  const ordinary = { title: "Half typed", body: "Do not lose this", status: [], priority: [], labels: [], assignee: { choice: "none" } };
  const record = watchUiState(draftAt(""), () => {});
  await record.write(ordinary);
  record.dispose();

  await openOn(aboutV(1));
  expect(body().value).toContain("version 1");
  type(body(), "Make it bluer. version 1");
  await putAway();
  expect(await draftIn("")).toEqual(ordinary);

  await openOn(aboutV(2));
  expect(body().value).toContain("version 2");
  await putAway();

  await openOn(aboutV(1), { title: "", body: "Something else" });
  expect(body().value).toBe("Make it bluer. version 1");
  expect(await draftIn("")).toEqual(ordinary);
});

it("closes an untouched request without asking, and asks before throwing words away", async () => {
  await openOn(aboutV(1));
  await leave();
  expect(confirmAction).not.toHaveBeenCalled();
  await openOn(aboutV(1));
  type(title(), "Bluer hero");
  await leave();
  expect(confirmAction).toHaveBeenCalledTimes(1);
});

it("files nothing until the reader does, then goes to the task", async () => {
  callRpc.mockResolvedValue({ task: { id: "t9", number: 9 } });
  await openOn(null, { title: "New banner", body: "" });
  expect(part("h2").textContent).toBe("New request");
  expect(callRpc).not.toHaveBeenCalled();
  part("[data-compose-file]").click();
  await vi.waitFor(() => expect(go).toHaveBeenCalled());
  expect(callRpc).toHaveBeenCalledWith("tasks.create", expect.objectContaining({ project_id: "p", title: "New banner" }));
  expect(go.mock.calls[0][0]).toMatchObject({ projectId: "p", taskId: "t9" });
});
