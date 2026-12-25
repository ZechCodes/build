// @vitest-environment jsdom
// Hide in a project's settings (#639) exists for a machine that is gone, so it
// is tested on one: a fresh page, saved records and no machine that answers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/views/inbox.js", () => ({ renderInbox: () => {
  document.querySelector("#root").innerHTML = "<p>Inbox destination</p>";
} }));
vi.mock("../src/core/shell.js", async original => ({ ...await original(), standShell: vi.fn() }));
vi.mock("../src/core/inboxShell.js", async original => ({ ...await original(), inboxRouteChanged: vi.fn() }));
vi.mock("../src/core/toolbar.js", async original => ({ ...await original(), toolbarRouteChanged: vi.fn() }));
vi.mock("../src/core/cacheSync.js", async original => ({ ...await original(), routeChanged: vi.fn() }));

const deviceId = "gone-laptop";
const LIFECYCLE = `#/device/${deviceId}/project/old-app/settings/lifecycle`;
const projectRow = (id) => ({ id, project_id: id, projectKey: `${deviceId}/${id}`, deviceId, name: id });
const record = (kind) => ({ deviceId, entityId: "", kind });
const hide = () => document.querySelector("#pshide");

let cache;
let app;

/** A reload: only what is on disk survives, and the machine never answers. */
async function openAfterReload({ support } = {}) {
  vi.resetModules();
  history.replaceState(null, "", LIFECYCLE);
  document.body.innerHTML = '<div id="dir-rail"></div><main id="root"></main><div id="scrim"><div id="sheet"></div></div>';
  cache = await import("../src/core/localCache.js");
  await cache.wipeCache();
  await cache.writeCached(record("feed"), { items: [], runs: [], workspaces: [], projects: [projectRow("old-app"), projectRow("other")] });
  await cache.writeCached(record("projects"), [projectRow("old-app"), projectRow("other")]);
  if (support) {
    const { environmentSupportAddress } = await import("../src/core/environmentSupport.js");
    await cache.writeCached(environmentSupportAddress(deviceId), support);
  }
  const folds = await import("../src/core/localUiState.js");
  await folds.updateUiState(folds.uiAddress({ view: "inbox", kind: "fold", sub: "projects" }),
    () => ({ entries: [[`${deviceId}/old-app`, true], [`${deviceId}/other`, true]] }));
  app = await import("../src/app.js");
  app.App.devices = [{ id: deviceId, name: "Old laptop" }];
  app.App.gated = false;
  await (await import("../src/core/taskFeed.js")).startFeed();
  app.initRouter();
  void app.render();
  await vi.waitFor(() => expect(hide()).toBeTruthy());
}

const readFolds = async () => {
  const { followInboxFolds } = await import("../src/core/inboxFolds.js");
  return new Promise((resolve) => { followInboxFolds((folds) => resolve([...folds.keys()])); });
};

beforeEach(() => { localStorage.clear(); });
afterEach(() => { app?.unmountView(); document.body.innerHTML = ""; });

describe("Hide on a machine that never answers", () => {
  it.each([
    ["nothing known of what it supports", undefined],
    ["no archive and no deletion", { archive: false, deleteProject: false }],
    ["archive offered", { archive: true, deleteProject: true }],
  ])("is offered and says what it does, with %s", async (_name, support) => {
    await openAfterReload({ support });
    expect(hide().disabled).toBe(false);
    expect(hide().getAttribute("aria-disabled")).toBeNull();
    const words = hide().closest("section").textContent;
    expect(words).toContain("this browser");
    expect(words).toContain("Nothing on the device is deleted");
    expect(words).toContain("comes back if the device reconnects");
  });

  it("takes the project out of the saved records and goes to the Inbox", async () => {
    await openAfterReload();
    hide().click();
    await vi.waitFor(() => expect(document.querySelector("#root").textContent).toBe("Inbox destination"));
    expect(app.App.route.name).toBe("inbox");
    await vi.waitFor(async () => {
      expect((await cache.readCached(record("projects"))).value.map(({ id }) => id)).toEqual(["other"]);
      expect((await cache.readCached(record("feed"))).value.projects.map(({ id }) => id)).toEqual(["other"]);
      expect(await readFolds()).toEqual([`${deviceId}/other`]);
    });
  });
});
