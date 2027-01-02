// @vitest-environment jsdom
// The projects one device holds, in its settings: what stands while the device
// is away, and what adding one there opens.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const { openNewRepo, openCreateWorkspaceWizard, askOther } = vi.hoisted(() => ({
  openNewRepo: vi.fn(), openCreateWorkspaceWizard: vi.fn(), askOther: vi.fn(),
}));
const devices = [{ id: "laptop", name: "Laptop" }, { id: "server", name: "Server" }];
vi.mock("../src/app.js", () => ({ App: { devices: [{ id: "laptop", name: "Laptop" }, { id: "server", name: "Server" }] } }));
vi.mock("../src/sheets/newRepo.js", () => ({ openNewRepo }));
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard }));
vi.mock("../src/core/inboxDevices.js", () => ({ creationCall: (deviceId) => (...asked) => askOther(deviceId, ...asked) }));
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
import { environmentSupportAddress } from "../src/core/environmentSupport.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { deviceProjectsAddress } from "../src/core/settingsRecords.js";
import { deviceProjectsPanelHtml, mountDeviceProjects } from "../src/views/deviceProjects.js";

const PROJECT = { project_id: "p1", name: "relaydb", path: "/projects/relaydb", base_branch: "main", isolation_effective: "rift", is_git: true };
const list = () => document.querySelector("#projlist");
const add = () => document.querySelector("#newrepo");
const mount = (options) => mountDeviceProjects(document.body, { deviceId: "laptop", callRpc: async () => ({ projects: [PROJECT] }), ...options });
const away = async () => { throw new Error("Laptop is offline"); };

beforeEach(async () => {
  vi.clearAllMocks();
  await wipeCache();
  document.body.innerHTML = deviceProjectsPanelHtml();
});
afterEach(() => { document.body.innerHTML = ""; });

describe("the projects on a device", () => {
  it("paints the cached list while the device never answers", async () => {
    await writeCached(deviceProjectsAddress("laptop"), [PROJECT]);
    void mount({ callRpc: () => new Promise(() => {}) });
    await vi.waitFor(() => expect(list().textContent).toContain("Rift (copy-on-write)"));
    expect(list().querySelector("a.projrow").getAttribute("href")).toBe("#/device/laptop/settings/projects/p1");
  });

  it("makes each row one link, and says which projects are archived", async () => {
    await mount({ callRpc: async () => ({ projects: [PROJECT, { ...PROJECT, project_id: "p2", name: "old", archived_at: "2026-01-02T00:00:00Z" }] }) });
    const [first, second] = list().children;
    expect([first.tagName, second.tagName]).toEqual(["A", "A"]);
    expect(list().querySelectorAll("a a, a button")).toHaveLength(0);
    expect(first.textContent).not.toContain("Archived");
    expect(second.textContent).toContain("Archived");
  });

  it("names on every row what that project will actually do", async () => {
    const relay = { ...PROJECT, project_id: "p2", name: "relay", isolation_effective: "worktree" };
    await mount({ callRpc: async () => ({ projects: [PROJECT, relay] }) });
    const rows = [...list().querySelectorAll(".projrow")].map((row) => row.textContent);
    expect(rows[0]).toContain("Rift (copy-on-write)");
    expect(rows[1]).toContain("Git worktree");
  });

  it("names the projects its cached work is on when the list was never read, and reads it once the device is back", async () => {
    let retry;
    const callRpc = vi.fn(away);
    const work = { of: () => "1 agent running", projects: () => [{ project_id: "p1", name: "relaydb" }], watch: vi.fn() };
    await mount({ callRpc, work, onReachable: (ask) => { retry = ask; } });
    work.watch.mock.lastCall[0]();
    expect(list().textContent).toContain("relaydb");
    expect(list().textContent).toContain("1 agent running");
    expect(list().textContent).not.toMatch(/undefined|loading|offline/);

    callRpc.mockResolvedValue({ projects: [PROJECT] });
    retry();
    await vi.waitFor(() => expect(list().textContent).toContain("/projects/relaydb"));
    retry();
    expect(callRpc).toHaveBeenCalledTimes(2);
  });

  it("says a list never read is unread, not empty, while the device does not answer", async () => {
    void mount({ callRpc: () => new Promise(() => {}) });
    await vi.waitFor(() => expect(list().textContent).toMatch(/haven’t been read/));
  });

  it("says a device holds no projects once it has answered so", async () => {
    await mount({ callRpc: async () => ({ projects: [] }) });
    expect(list().textContent).toBe("No projects yet.");
  });

  it("says the list is unread, and why, when reading it failed", async () => {
    await mount({ callRpc: away });
    expect(list().textContent).toMatch(/haven’t been read.*Laptop is offline$/);
  });

  it("adds a project to this device, over its own connection", async () => {
    const callRpc = vi.fn(async () => ({ projects: [PROJECT] }));
    const onProjectCreated = vi.fn();
    await mount({ callRpc, onProjectCreated });
    add().click();
    await vi.waitFor(() => expect(openNewRepo).toHaveBeenCalled());
    const [created, options] = openNewRepo.mock.lastCall;
    expect(options).toMatchObject({ defaultDeviceId: "laptop", devices });
    await options.callRpcFor("laptop")("project.create", { name: "docs" });
    expect(callRpc).toHaveBeenLastCalledWith("project.create", { name: "docs" });
    await options.callRpcFor("server")("project.create", { name: "docs" });
    expect(askOther).toHaveBeenCalledWith("server", "project.create", { name: "docs" });
    await created({ project_id: "p2" }, devices[0]);
    expect(callRpc).toHaveBeenLastCalledWith("project.list");
    expect(onProjectCreated).toHaveBeenCalledWith({ project_id: "p2" }, devices[0]);
  });

  it("opens New environment instead where the device creates environments", async () => {
    await writeCached(environmentSupportAddress("laptop"), { create: true });
    await mount();
    await vi.waitFor(() => expect(add().textContent).toBe("New environment…"));
    add().click();
    expect(openCreateWorkspaceWizard).toHaveBeenCalledWith({ deviceId: "laptop", newEnvironment: true, fixedProject: false });
    expect(openNewRepo).not.toHaveBeenCalled();
  });
});

it("keeps every project cached, but only offers this space's projects in the list and search", async () => {
  const { watchProjectSettingsSearch } = await import("../src/core/projectSettingsSearch.js");
  const { readCached } = await import("../src/core/localCache.js");
  const privateRow = { ...PROJECT, project_id: "p2", space_id: "personal", name: "Falcon", path: "/projects/Falcon" };
  await mount({ callRpc: async () => ({ projects: [PROJECT, privateRow] }) });
  const search = watchProjectSettingsSearch("laptop");
  try {
    await vi.waitFor(() => expect(search.search("relaydb")).not.toHaveLength(0));
    expect(list().innerHTML).not.toContain("Falcon");
    expect(search.search("Falcon")).toHaveLength(0);
    expect((await readCached(deviceProjectsAddress("laptop"))).value).toHaveLength(2);
  } finally { search.dispose(); }
});
