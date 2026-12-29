// @vitest-environment jsdom
// The ⋯ menu's Project settings sheet: the project's name, a card per source
// (each with its own label, folder, base branch and remote), isolation, and
// deletion. A project has no remote of its own (#228): each source's is its
// checkout's origin, edited on that source's card.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { openProjectSettings } from "../src/sheets/projectSettings.js";
import { deleteCached, wipeCache, writeCached, readCached } from "../src/core/localCache.js";
import { wipeUiRecords, writeUiRecord, readUiRecord } from "../src/core/localUiStore.js";
import { uiAddress } from "../src/core/localUiState.js";
import { deviceProjectsAddress, projectSettingsAddress } from "../src/core/settingsRecords.js";
import { sourceEditSupportAddress } from "../src/core/sourceEditSupport.js";
import { environmentSupportAddress, rememberEnvironmentSupport } from "../src/core/environmentSupport.js";
import { environmentsAddress } from "../src/core/environmentCache.js";
import { taskAddress, tasksAddress } from "../src/core/trackerCache.js";

const actionCapabilities = vi.hoisted(() => ({ archive: true, projectRename: true, environmentRename: true, deleteProject: true }));
vi.mock("../src/core/changeEvents.js", async original => ({ ...await original(), bridgeCapabilities: () => ({ environments: actionCapabilities, agents: { projectWorkers: true } }) }));
const sourceAuthority = vi.hoisted(() => ({ epoch: "legacy-epoch", greetingError: null, greetingWait: null, waiting: 0 }));
vi.mock("../src/core/deviceContexts.js", async importOriginal => ({
  ...await importOriginal(),
  captureDeviceGreeting: () => {
    const epoch = sourceAuthority.epoch;
    return epoch ? { epoch, current: () => sourceAuthority.epoch === epoch } : null;
  },
  whenGreeted: async (_context, dispatch) => {
    if (sourceAuthority.greetingWait) { sourceAuthority.waiting += 1; await sourceAuthority.greetingWait; }
    if (sourceAuthority.greetingError) throw new Error(sourceAuthority.greetingError);
    return { sent: dispatch() };
  },
}));

const openWizard = vi.fn();
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: (...args) => openWizard(...args) }));

const confirmAction = vi.fn();
vi.mock("../src/core/confirm.js", () => ({ confirmAction: (...args) => confirmAction(...args) }));

const PROJECT = {
  project_id: "proj-1",
  name: "build",
  path: "/Users/z/Projects/build",
  base_branch: "main",
  remote: "git@github.com:example/build.git",
  sources: [
    { id: "source-1", name: "build", mount: "build", path: "/Users/z/Projects/build", is_git: true, base_branch: "main", remote: "git@github.com:example/build.git" },
    { id: "source-2", name: "docs", mount: "docs", path: "/Users/z/Projects/docs", is_git: true, base_branch: "main", remote: null },
  ],
};

const DRAFT = uiAddress({ deviceId: "dev-1", entityId: PROJECT.project_id, view: "project-settings", kind: "draft" });

/** A machine whose greeting named `project.update_source`. */
const editsInPlace = () => writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true });

const card = (sourceId) => [...document.querySelectorAll("#sheet .ps-source")].find((element) => element.dataset.sourceId === sourceId);
const input = (sourceId, field) => card(sourceId)?.querySelector(`input[data-field="${field}"]`);
const type = (element, value) => {
  element.value = value;
  element.dispatchEvent(new Event("input"));
};

beforeEach(async () => {
  document.body.innerHTML = '<div id="scrim"><div id="sheet"></div></div>';
  await wipeCache();
  await wipeUiRecords();
  actionCapabilities.deletePreview = false; actionCapabilities.deleteProject = true; actionCapabilities.archive = true; actionCapabilities.projectRename = true; actionCapabilities.environmentRename = true;
  sourceAuthority.epoch = "legacy-epoch";
  sourceAuthority.greetingError = null;
  sourceAuthority.greetingWait = null;
  sourceAuthority.waiting = 0;
  // Legacy fixtures positively identify a device that predates environments.
  for (const deviceId of ["", "dev-1"]) await writeCached(environmentSupportAddress(deviceId), {
    list: false, createProject: false, create: false, addedSources: false, archive: false, projectRename: false, environmentRename: false, secrets: false, deleteProject: false, bridge_epoch: "legacy-epoch",
  });
  confirmAction.mockReset();
  openWizard.mockReset();
});

describe("openProjectSettings", () => {
  it("lays the sheet out as General, Sources, Isolation and Danger zone", async () => {
    await writeCached(environmentSupportAddress(""), { deleteProject: true });
    const callRpc = vi.fn().mockResolvedValue({ projects: [PROJECT] });
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("build"));
    const sheet = document.getElementById("sheet");
    expect(sheet.querySelector(":scope > .settings-sheet-frame > .settings-sheet-header h3").textContent).toBe("Project settings");
    expect([...sheet.querySelectorAll(".settings-sheet-body > .ps-section > h4")].map((h) => h.textContent))
      .toEqual(["General", "Sources", "Isolation", "Danger zone"]);
    expect(sheet.querySelector("#psdelete").closest(".ps-section").querySelector("h4").textContent).toBe("Danger zone");
    expect(sheet.querySelector("[data-isolation=select]").closest(".ps-section").querySelector("h4").textContent).toBe("Isolation");
  });

  it("shows the project's name read-only, as the project's and not a source's, and no project-level remote", async () => {
    const callRpc = vi.fn().mockResolvedValue({ projects: [PROJECT] });
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("build"));
    const general = document.querySelector("#psproject").closest(".ps-section");
    expect(general.querySelector("label[for=psproject]").textContent).toBe("Project name");
    expect(document.querySelector("#psproject").readOnly).toBe(true);
    expect(general.querySelector(".ps-source")).toBeNull();
    expect(document.querySelector("#psremote")).toBeNull();
    expect(document.querySelector("#pspath")).toBeNull();
    expect(document.querySelector("#psbranch")).toBeNull();
    expect(document.querySelector("#sheet").textContent).not.toContain("Origin remote");
  });

  it("gives every source a card holding its label, folder, base branch, remote and remove", async () => {
    await editsInPlace();
    const callRpc = vi.fn().mockResolvedValue({ projects: [PROJECT] });
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "name")?.readOnly).toBe(false));
    expect(document.querySelectorAll("#sheet .ps-source")).toHaveLength(2);
    expect(input("source-1", "remote").value).toBe("git@github.com:example/build.git");
    expect(input("source-2", "remote").value).toBe("");
    expect(input("source-2", "path").value).toBe("/Users/z/Projects/docs");
    expect(input("source-2", "base_branch").value).toBe("main");
    expect(input("source-1", "path").readOnly).toBe(true);
    expect(card("source-1").textContent).toContain("project's home");
    expect(input("source-2", "path").readOnly).toBe(false);
    expect(card("source-2").querySelector('[data-remove-source="source-2"]')).not.toBeNull();
    expect(card("source-2").querySelector('[data-save-source="source-2"]').disabled).toBe(true);
    expect(card("source-2").querySelector(".ps-source-tag").textContent).toBe("Git repository");
  });

  it("shows a plain folder without a base branch or remote", async () => {
    await editsInPlace();
    const folder = { ...PROJECT, sources: [PROJECT.sources[0], { id: "source-3", name: "assets", mount: "assets", path: "/a", is_git: false }] };
    openProjectSettings("proj-1", { callRpc: vi.fn().mockResolvedValue({ projects: [folder] }), deviceId: "dev-1" });
    await vi.waitFor(() => expect(card("source-3")).toBeTruthy());
    expect(input("source-3", "base_branch")).toBeNull();
    expect(input("source-3", "remote")).toBeNull();
    expect(card("source-3").querySelector(".ps-source-tag").textContent).toBe("Folder");
  });

  it("saves only what changed on a card through project.update_source, and says how many checkouts followed", async () => {
    await editsInPlace();
    const saved = {
      ...PROJECT,
      sources: [PROJECT.sources[0], { ...PROJECT.sources[1], name: "Docs", remote: "git@github.com:example/docs.git" }],
      checkouts_updated: 2,
    };
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [PROJECT] } : saved));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "name")?.readOnly).toBe(false));
    type(input("source-2", "name"), " Docs ");
    type(input("source-2", "remote"), "git@github.com:example/docs.git");
    const save = card("source-2").querySelector("[data-save-source]");
    expect(save.disabled).toBe(false);
    save.click();
    await vi.waitFor(() => expect(card("source-2").querySelector("[data-source-status]").textContent).toContain("2 existing workspace checkouts"));
    expect(callRpc).toHaveBeenCalledWith("project.update_source", {
      project_id: "proj-1",
      source_id: "source-2",
      name: "Docs",
      remote: "git@github.com:example/docs.git",
    });
    expect(input("source-2", "name").value).toBe("Docs");
    expect(card("source-2").querySelector("[data-save-source]").disabled).toBe(true);
    expect(document.getElementById("scrim").classList.contains("show")).toBe(true);
  });

  it("names the workspaces a remote change could not reach", async () => {
    await editsInPlace();
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [
      { id: "ws-1", name: "Fix <login>", project_id: "proj-1" },
    ]);
    const saved = {
      ...PROJECT,
      sources: [PROJECT.sources[0], { ...PROJECT.sources[1], remote: "git@github.com:example/docs.git" }],
      checkouts_updated: 1,
      checkouts_failed: [
        { workspace_id: "ws-1", path: "/w/ws-1/docs", reason: "could not lock config file" },
        { workspace_id: "ws-gone", path: "/w/ws-gone/docs", reason: "could not lock config file" },
      ],
    };
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [PROJECT] } : saved));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "remote")?.readOnly).toBe(false));
    type(input("source-2", "remote"), "git@github.com:example/docs.git");
    card("source-2").querySelector("[data-save-source]").click();
    const warning = () => card("source-2").querySelector("[data-source-warning]");
    await vi.waitFor(() => expect(warning().textContent).toContain("old remote"));
    expect(warning().textContent).toBe(
      "2 existing workspaces still use the old remote because Git could not change it there: Fix <login>, /w/ws-gone/docs.",
    );
    expect(warning().innerHTML).toContain("Fix &lt;login&gt;");
    expect(card("source-2").querySelector("[data-source-status]").textContent).toContain("1 existing workspace checkout now uses");
  });

  it("keeps the card's edits and names the refusal on that card", async () => {
    await editsInPlace();
    const callRpc = vi.fn(async (method) => {
      if (method === "project.list") return { projects: [PROJECT] };
      throw new Error("A Git remote cannot start with a dash.");
    });
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "remote")?.readOnly).toBe(false));
    type(input("source-2", "remote"), "--upload-pack=sh");
    card("source-2").querySelector("[data-save-source]").click();
    await vi.waitFor(() => expect(card("source-2").querySelector("[data-source-error]").textContent).toContain("dash"));
    expect(input("source-2", "remote").value).toBe("--upload-pack=sh");
    expect(card("source-1").querySelector("[data-source-error]").textContent).toBe("");
    expect(card("source-2").querySelector("[data-save-source]").disabled).toBe(false);
  });

  it("on a bridge without project.update_source, edits only the first source's remote, through project.set_remote", async () => {
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [PROJECT] } : PROJECT));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-1", "remote")).toBeTruthy());
    expect(input("source-1", "remote").readOnly).toBe(false);
    expect(input("source-1", "name").readOnly).toBe(true);
    expect(input("source-2", "remote").readOnly).toBe(true);
    expect(input("source-2", "base_branch").readOnly).toBe(true);
    expect(card("source-2").querySelector("[data-save-source]")).toBeNull();
    expect(document.querySelector("#sheet").textContent).toContain("Update Build on this device");
    type(input("source-1", "remote"), "git@github.com:example/other.git");
    card("source-1").querySelector("[data-save-source]").click();
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.set_remote", {
      project_id: "proj-1",
      url: "git@github.com:example/other.git",
    }));
  });

  it("offers the in-place edits as soon as a greeting says the machine takes them", async () => {
    const callRpc = vi.fn(async () => ({ projects: [PROJECT] }));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "name")?.readOnly).toBe(true));
    await editsInPlace();
    await vi.waitFor(() => expect(input("source-2", "name").readOnly).toBe(false));
  });

  it("restores and updates an unsaved card edit through the local cache", async () => {
    await editsInPlace();
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    await writeUiRecord(DRAFT, { edits: { "source-2": { remote: "cached remote" } }, source: null, focusId: "" });
    openProjectSettings(PROJECT.project_id, { callRpc: vi.fn(() => new Promise(() => {})), deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "remote")?.value).toBe("cached remote"));
    expect(card("source-2").querySelector("[data-save-source]").disabled).toBe(false);
    await writeUiRecord(DRAFT, { edits: { "source-2": { remote: "another tab remote" } }, source: null, focusId: "" });
    await vi.waitFor(() => expect(input("source-2", "remote").value).toBe("another tab remote"));
    type(input("source-2", "remote"), "typed remote");
    await vi.waitFor(async () => expect((await readUiRecord(DRAFT))?.value.edits["source-2"].remote).toBe("typed remote"));
    document.querySelector("#pscancel").click();
    openProjectSettings(PROJECT.project_id, { callRpc: vi.fn(() => new Promise(() => {})), deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "remote")?.value).toBe("typed remote"));
  });

  it("keeps a focused card edit when a delayed project.list repaints the sheet", async () => {
    await editsInPlace();
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    let answerList;
    const callRpc = vi.fn(() => new Promise((resolve) => { answerList = resolve; }));
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "remote")?.readOnly).toBe(false));
    const remote = input("source-2", "remote");
    remote.value = "my unsaved remote";
    remote.focus();
    remote.setSelectionRange(3, 3);
    answerList({ projects: [{ ...PROJECT, name: "from bridge" }] });
    await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("from bridge"));
    expect(input("source-2", "remote").value).toBe("my unsaved remote");
    expect(document.activeElement).toBe(input("source-2", "remote"));
    expect(input("source-2", "remote").selectionStart).toBe(3);
  });

  it("keeps a focused card edit through a project cache announcement", async () => {
    await editsInPlace();
    const address = projectSettingsAddress("dev-1", PROJECT.project_id);
    await writeCached(address, PROJECT);
    const sheet = openProjectSettings(PROJECT.project_id, { callRpc: vi.fn(() => new Promise(() => {})), deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "name")?.readOnly).toBe(false));
    const name = input("source-2", "name");
    name.value = "my unsaved label";
    name.focus();
    await writeCached(address, { ...PROJECT, name: "renamed" });
    await sheet.whenCachePainted();
    expect(document.querySelector("#psproject").value).toBe("renamed");
    expect(input("source-2", "name").value).toBe("my unsaved label");
    expect(document.activeElement).toBe(input("source-2", "name"));
  });

  it("keeps an unfinished add-remote form when the project record changes", async () => {
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    openProjectSettings(PROJECT.project_id, { callRpc: vi.fn(() => new Promise(() => {})), deviceId: "dev-1" });
    await vi.waitFor(() => expect(document.querySelector("#psaddremote")).toBeTruthy());
    document.querySelector("#psaddremote").click();
    document.querySelector("#psremoteurl").value = "git@github.com:example/draft.git";
    document.querySelector("#pssourcelabel").value = "draft";
    document.querySelector("#pssourcelabel").focus();
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), { ...PROJECT, name: "renamed" });
    await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("renamed"));
    expect(document.querySelector("#psremoteurl").value).toBe("git@github.com:example/draft.git");
    expect(document.querySelector("#pssourcelabel").value).toBe("draft");
    expect(document.activeElement).toBe(document.querySelector("#pssourcelabel"));
  });

  it("keeps the folder browser open through a project record announcement", async () => {
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    const callRpc = vi.fn(async (method) => {
      if (method === "settings.get") return { projects_dir: "/Users/z/Projects" };
      if (method === "fs.list") return { path: "/Users/z/Projects", parent: "/Users/z", is_git: false, entries: [] };
      return new Promise(() => {});
    });
    const sheet = openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(document.querySelector("#psaddfolder")).toBeTruthy());
    document.querySelector("#psaddfolder").click();
    await vi.waitFor(() => expect(document.querySelector("#psbrowseback")).toBeTruthy());
    const back = document.querySelector("#psbrowseback");
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), { ...PROJECT, name: "renamed" });
    await sheet.whenCachePainted();
    expect(document.querySelector("#psbrowseback")).toBe(back);
    back.click();
    await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("renamed"));
  });

  it("paints the cached project while project.list has no answer", async () => {
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    const callRpc = vi.fn(() => new Promise(() => {}));
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("build"));
    expect(callRpc).toHaveBeenCalledWith("project.list");
  });

  it("asks only the caller it was handed", async () => {
    // Whoever opens the sheet has already resolved which machine this project
    // is on, and hands the sheet that machine's caller: the id it sends is the
    // bare one that machine's daemon minted, so asking anybody else would read
    // one device's project through another's bridge.
    await editsInPlace();
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [PROJECT] } : PROJECT));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(input("source-2", "base_branch")?.readOnly).toBe(false));
    type(input("source-2", "base_branch"), "develop");
    card("source-2").querySelector("[data-save-source]").click();
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.update_source", {
      project_id: "proj-1",
      source_id: "source-2",
      base_branch: "develop",
    }));
  });

  it("reports a project the bridge no longer knows rather than an empty sheet", async () => {
    const callRpc = vi.fn().mockResolvedValue({ projects: [] });
    openProjectSettings("proj-9", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#sheet").textContent).toContain("no longer"));
    expect(document.getElementById("sheet").textContent).toContain("no longer");
    expect(document.querySelector("#sheet .ps-source")).toBeNull();
  });

  // The one project-level choice about how work is checked out. The sheet
  // writes no RPC name, label or isolation word of its own: it mounts the
  // control the settings panel mounts, told to save on this project.
  it("offers the device default first, named after what the device holds", async () => {
    const callRpc = vi.fn().mockResolvedValue({
      projects: [{ ...PROJECT, isolation: null, isolation_default: "rift", isolation_available: { rift: true } }],
    });
    openProjectSettings("proj-1", { callRpc });

    await vi.waitFor(() => expect(document.querySelector("#sheet [data-isolation=select]")?.disabled).toBe(false));
    const select = document.querySelector("#sheet [data-isolation=select]");

    expect([...select.options].map((option) => option.value)).toEqual(["", "worktree", "rift"]);
    expect(select.options[0].textContent).toBe("Device default (Rift (copy-on-write))");
    expect(select.value).toBe("");
    expect(select.disabled).toBe(false);
  });

  it("saves this project's own isolation on change, and clears it the same way", async () => {
    const row = { ...PROJECT, isolation: null, isolation_default: "worktree", isolation_available: { rift: true } };
    const callRpc = vi.fn().mockImplementation((method, params) =>
      method === "project.list"
        ? Promise.resolve({ projects: [row] })
        : Promise.resolve({ ...row, isolation: params.isolation }),
    );
    openProjectSettings("proj-1", { callRpc });

    await vi.waitFor(() => expect(document.querySelector("#sheet [data-isolation=select]")?.disabled).toBe(false));
    const select = document.querySelector("#sheet [data-isolation=select]");

    select.value = "rift";
    select.dispatchEvent(new Event("change"));


    expect(callRpc).toHaveBeenCalledWith("project.set_isolation", { project_id: "proj-1", isolation: "rift" });
    await vi.waitFor(() => {
      const current = document.querySelector("#sheet [data-isolation=select]");
      expect(current).toBe(select);
      expect(current.disabled).toBe(false);
      expect(current.value).toBe("rift");
    });
    const refreshed = document.querySelector("#sheet [data-isolation=select]");
    refreshed.value = "";
    refreshed.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.set_isolation", { project_id: "proj-1", isolation: null }));
    await vi.waitFor(() => {
      const current = document.querySelector("#sheet [data-isolation=select]");
      expect(current).toBe(refreshed);
      expect(current.disabled).toBe(false);
      expect(current.value).toBe("");
    });
    expect(callRpc).toHaveBeenCalledWith("project.set_isolation", { project_id: "proj-1", isolation: null });
  });

  it("shows why Rift is unavailable and does not offer it", async () => {
    const callRpc = vi.fn().mockResolvedValue({
      projects: [
        {
          ...PROJECT,
          isolation: null,
          isolation_default: "worktree",
          isolation_available: { rift: false, reason: "Rift CLI was not found" },
        },
      ],
    });
    openProjectSettings("proj-1", { callRpc });

    await vi.waitFor(() => expect(document.querySelector("#sheet [data-isolation=select]")?.disabled).toBe(false));

    expect([...document.querySelector("#sheet [data-isolation=select]").options].map((o) => o.disabled)).toEqual([
      false,
      false,
      true,
    ]);
    expect(document.querySelector("#sheet [data-isolation=lock]").textContent).toBe(
      "Rift is unavailable on this device: Rift CLI was not found.",
    );
  });

  it("keeps the project's errors separate from the isolation's refusal", async () => {
    await writeCached(environmentSupportAddress(""), { deleteProject: true });
    const row = { ...PROJECT, isolation: null, isolation_default: "worktree", isolation_available: { rift: true } };
    const callRpc = vi.fn().mockImplementation((method) =>
      method === "project.list"
        ? Promise.resolve({ projects: [row] })
        : Promise.reject(new Error("Rift isolation is unavailable: Rift CLI was not found")),
    );
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#sheet [data-isolation=select]")?.disabled).toBe(false));
    const select = document.querySelector("#sheet [data-isolation=select]");

    select.value = "rift";
    select.dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(document.querySelector("#sheet [data-isolation=error]")?.textContent).toContain("Rift CLI was not found"));

    expect(document.querySelector("#sheet [data-isolation=error]").textContent).toContain("Rift CLI was not found");
    expect(document.getElementById("pserr").textContent).toBe("");
    expect(select.value).toBe("");
    expect(document.getElementById("scrim").classList.contains("show")).toBe(true);
  });

  it("escapes what the project record carries", async () => {
    const hostile = { id: 'x"><i>', name: '"><img src=x>', mount: "m", path: "<b>p</b>", is_git: true, base_branch: "<u>b</u>", remote: '"><svg onload=x>' };
    const callRpc = vi.fn().mockResolvedValue({
      projects: [{ ...PROJECT, name: '"><img src=x>', path: "<b>p</b>", sources: [PROJECT.sources[0], hostile] }],
    });
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe('"><img src=x>'));
    const sheet = document.getElementById("sheet");
    expect(sheet.querySelector("img")).toBeNull();
    expect(sheet.querySelector("b")).toBeNull();
    expect(sheet.querySelector("i, u, svg")).toBeNull();
    expect(sheet.querySelector("#psproject").value).toBe('"><img src=x>');
    expect(input(hostile.id, "remote").value).toBe('"><svg onload=x>');
  });
});

describe("project deletion", () => {
  beforeEach(async () => {
    for (const deviceId of ["", "dev-1"]) await writeCached(environmentSupportAddress(deviceId), { deleteProject: true });
  });
  const caller = () => vi.fn(async (method) => method === "project.list" ? { projects: [PROJECT] } : { workspaces: [] });

  it("requires confirmation and leaves the project untouched on cancel", async () => {
    confirmAction.mockResolvedValue(false);
    const callRpc = caller();
    openProjectSettings(PROJECT.project_id, { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).toBeTruthy());
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(document.querySelector("#psdelete").disabled).toBe(false));
    expect(confirmAction).toHaveBeenCalledWith(expect.objectContaining({ danger: true, title: "Delete build?" }));
    expect(callRpc).not.toHaveBeenCalledWith("project.delete", expect.anything());
    expect(document.querySelector("#psdelete").disabled).toBe(false);
    expect(document.querySelector("#scrim").classList.contains("show")).toBe(true);
  });

  it("deletes through the project's device only after confirmation and refreshes its caller", async () => {
    confirmAction.mockResolvedValue(true);
    const callRpc = caller();
    const onDeleted = vi.fn();
    openProjectSettings(PROJECT.project_id, { callRpc, onDeleted });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).toBeTruthy());
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(PROJECT));
    expect(callRpc).toHaveBeenCalledWith("project.delete", { project_id: PROJECT.project_id, confirm: true, tasks: "delete" }, { operationId: expect.any(String) });
    expect(onDeleted).toHaveBeenCalledWith(PROJECT);
    expect(document.querySelector("#scrim").classList.contains("show")).toBe(false);
  });

  it("keeps a newer sheet open when an earlier deletion finishes", async () => {
    confirmAction.mockResolvedValue(true);
    let finishDelete;
    const callRpc = vi.fn((method) => method === "project.list"
      ? Promise.resolve({ projects: [PROJECT] })
      : method === "workspace.list" ? Promise.resolve({ workspaces: [] }) : new Promise((resolve) => { finishDelete = resolve; }));
    const onDeleted = vi.fn();
    openProjectSettings(PROJECT.project_id, { callRpc, onDeleted });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).toBeTruthy());
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(finishDelete).toBeTypeOf("function"));
    expect(document.querySelector("#psaddfolder").disabled).toBe(true);
    document.querySelector("#sheet").innerHTML = "Another sheet";
    finishDelete({ deleted: true });
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(document.querySelector("#sheet").textContent).toBe("Another sheet");
    expect(document.querySelector("#scrim").classList.contains("show")).toBe(true);
  });

  it("shows deletion failures and allows retry without closing", async () => {
    confirmAction.mockResolvedValue(true);
    const deviceId = "dev-1";
    const project = { ...PROJECT, total_tasks: 1, open_tasks: 1, workspaces: 1 };
    const task = { id: "task-refusal", project_id: PROJECT.project_id, title: "Keep this task", state: "open" };
    const workspace = { id: "ws-refusal", project_id: PROJECT.project_id, name: "Unfinished work", state: "active" };
    const seeded = [
      [projectSettingsAddress(deviceId, PROJECT.project_id), project],
      [deviceProjectsAddress(deviceId), [project]],
      [{ deviceId, entityId: "", kind: "projects" }, [project]],
      [{ deviceId, entityId: "", kind: "environment-settings-projects" }, [project]],
      [tasksAddress(deviceId, PROJECT.project_id), { tasks: [task] }],
      [taskAddress(deviceId, PROJECT.project_id, task.id), { task }],
      [{ deviceId, entityId: "", kind: "workspaces" }, [workspace]],
    ];
    await Promise.all(seeded.map(([address, value]) => writeCached(address, value)));
    const callRpc = caller().mockImplementation(async (method) => {
      if (method === "project.list") return { projects: [project] };
      if (method === "workspace.list") return { workspaces: [] };
      throw new Error("Storage unavailable");
    });
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).toBeTruthy());
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(document.querySelector("#pserr").textContent).toBe("Storage unavailable"));
    // A refusal must preserve every project, task and workspace projection.
    expect(await Promise.all(seeded.map(async ([address]) => (await readCached(address))?.value)))
      .toEqual(seeded.map(([, value]) => value));
    expect((await readUiRecord({ deviceId, entityId: PROJECT.project_id, kind: "ui-settings-delete", sub: "project.delete" }))?.value)
      .toMatchObject({ operationId: expect.any(String), params: { project_id: PROJECT.project_id, confirm: true, tasks: "delete" } });
    expect(document.querySelector("#pserr").textContent).toBe("Storage unavailable");
    expect(document.querySelector("#psdelete").disabled).toBe(false);
    expect(document.querySelector("#scrim").classList.contains("show")).toBe(true);
  });
});

// The project's folders are what every new workspace is cut from, so the sheet
// that shows them is where one is added and where one is taken off.
describe("project settings added sources", () => {
  const ADDED = { ...PROJECT.sources[1], id: "source-7" };
  const ENV_PROJECT = { ...PROJECT, environment_id: "env-1", environment_name: "Shared <Build>",
    sources: [PROJECT.sources[0], ADDED], added_sources: [ADDED] };
  const group = (kind) => document.querySelector(`[data-source-group="${kind}"]`);
  const support = () => writeCached(environmentSupportAddress("dev-1"), { addedSources: true });
  const open = async (project = ENV_PROJECT, callRpc = vi.fn(() => new Promise(() => {}))) => {
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), project);
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(card(project.sources[0].id)).toBeTruthy());
    return callRpc;
  };

  describe("source capability safety", () => {
    it.each([
      ["absent", undefined], ["stale", { addedSources: false }],
      ["empty", {}], ["partial", { list: true, createProject: true }],
    ])("keeps environment sources read-only with %s capability records", async (_label, cachedSupport) => {
      await deleteCached([environmentSupportAddress("dev-1")]);
      if (cachedSupport) await writeCached(environmentSupportAddress("dev-1"), cachedSupport);
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      const callRpc = await open({ ...ENV_PROJECT, added_sources: [] });
      for (const source of ENV_PROJECT.sources) {
        expect([...card(source.id).querySelectorAll("input")].every(field => field.readOnly)).toBe(true);
        expect(card(source.id).querySelector("button, [data-sync-base]")).toBeNull();
      }
      expect(callRpc.mock.calls.some(([method]) => /^project\.(update_source|set_remote|sync_source|remove_source)$/.test(method))).toBe(false);
    });

    it("does not expose the legacy first-remote editor for an environment project", async () => {
      await open({ ...ENV_PROJECT, added_sources: [] });
      expect(input("source-1", "remote").readOnly).toBe(true);
      expect(card("source-1").querySelector("[data-save-source]")).toBeNull();
    });

    it("retains legacy edit and sync controls for a genuine old project", async () => {
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      await open(PROJECT);
      await vi.waitFor(() => expect(input("source-1", "name")?.readOnly).toBe(false));
      expect(card("source-1").querySelector("[data-save-source]")).toBeTruthy();
      expect(card("source-1").querySelector("[data-remove-source]")).toBeTruthy();
      expect(card("source-1").querySelector("[data-sync-base]")).toBeTruthy();
      expect(card("source-1").querySelector("[data-sync-now]")).toBeTruthy();
    });
  });

  describe("positive ownership evidence", () => {
    const assertInheritedReadOnly = () => {
      expect(input("source-1", "remote").readOnly).toBe(true);
      expect(card("source-1").querySelector("[data-save-source], [data-sync-base], [data-sync-now]")).toBeNull();
    };

    it.each([undefined, { addedSources: false }, { list: true }])("uses complete ownership despite support %j, before and after a refresh", async cachedSupport => {
      await deleteCached([environmentSupportAddress("dev-1")]);
      if (cachedSupport) await writeCached(environmentSupportAddress("dev-1"), cachedSupport);
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: false, syncsBase: true });
      let answerPull;
      const callRpc = vi.fn(method => method === "project.update_source"
        ? Promise.resolve(ENV_PROJECT) : new Promise(resolve => { answerPull = resolve; }));
      await open(ENV_PROJECT, callRpc);
      expect(input(ADDED.id, "name").readOnly).toBe(false);
      expect(card(ADDED.id).querySelector("[data-save-source]")).toBeTruthy();
      assertInheritedReadOnly();
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.list"));
      answerPull({ projects: [{ ...ENV_PROJECT, name: "Refreshed" }] });
      await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("Refreshed"));
      expect(input(ADDED.id, "name").readOnly).toBe(false);
      assertInheritedReadOnly();
      type(input(ADDED.id, "name"), "Edited folder");
      card(ADDED.id).querySelector("[data-save-source]").click();
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.update_source", {
        project_id: PROJECT.project_id, source_id: ADDED.id, name: "Edited folder",
      }));
    });

    it("uses added_sources even when environment identity is absent", async () => {
      await deleteCached([environmentSupportAddress("dev-1")]);
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      const partial = { ...ENV_PROJECT };
      delete partial.environment_id;
      delete partial.environment_name;
      await open(partial);
      expect(input(ADDED.id, "name").readOnly).toBe(false);
      expect(group("added")).toBeTruthy();
      assertInheritedReadOnly();
    });

    it.each(["absent", "partial", "upgraded"])("keeps an identity-free old row unknown with %s support until a pull", async kind => {
      await deleteCached([environmentSupportAddress("dev-1")]);
      if (kind === "partial") await writeCached(environmentSupportAddress("dev-1"), { addedSources: false });
      if (kind === "upgraded") await rememberEnvironmentSupport("dev-1", { environments: { list: true } });
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      let answerPull;
      const callRpc = vi.fn(() => new Promise(resolve => { answerPull = resolve; }));
      await open(PROJECT, callRpc);
      expect(document.querySelector('[data-source-ownership="unknown"]')).toBeTruthy();
      for (const source of PROJECT.sources) expect(card(source.id).querySelector("button, [data-sync-base]")).toBeNull();
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.list"));
      answerPull({ projects: [ENV_PROJECT] });
      await vi.waitFor(() => expect(group("added")).toBeTruthy());
      expect(input(ADDED.id, "name").readOnly).toBe(false);
      assertInheritedReadOnly();
    });

    it("retains identity and inherited-source safety after an isolation reply with stale support", async () => {
      await writeCached(environmentSupportAddress("dev-1"), { addedSources: false });
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      const row = { ...ENV_PROJECT, sources: [PROJECT.sources[0]], added_sources: [], project_key: "project:known", isolation: null, isolation_default: "worktree", isolation_available: { rift: true } };
      const reply = { ...row, name: "Isolation reply", isolation: "rift" };
      delete reply.environment_id;
      delete reply.environment_name;
      delete reply.project_key;
      const callRpc = vi.fn(method => method === "project.set_isolation" ? Promise.resolve(reply) : new Promise(() => {}));
      await writeCached(deviceProjectsAddress("dev-1"), [row]);
      await open(row, callRpc);
      assertInheritedReadOnly();
      await vi.waitFor(() => expect(document.querySelector('[data-isolation="select"]')?.disabled).toBe(false));
      const select = document.querySelector('[data-isolation="select"]');
      select.value = "rift";
      select.dispatchEvent(new Event("change"));
      const address = projectSettingsAddress("dev-1", PROJECT.project_id);
      await vi.waitFor(async () => expect((await readCached(address))?.value.name).toBe("Isolation reply"));
      const identity = { environment_id: row.environment_id, environment_name: row.environment_name, project_key: row.project_key };
      expect.soft((await readCached(address)).value).toMatchObject(identity);
      expect.soft((await readCached(deviceProjectsAddress("dev-1"))).value[0]).toMatchObject(identity);
      expect.soft(card("source-1").querySelector("[data-save-source]")).toBeNull();
      expect.soft(card("source-1").querySelector("[data-sync-base]")).toBeNull();
      expect.soft(card("source-1").querySelector("[data-sync-now]")).toBeNull();
    });

    it("retains legacy Save and Sync only on a positively identified old device", async () => {
      await rememberEnvironmentSupport("dev-1", { environments: {} }, () => true, "legacy-epoch");
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      await open(PROJECT);
      expect(input("source-1", "name").readOnly).toBe(false);
      expect(card("source-1").querySelector("[data-save-source]")).toBeTruthy();
      expect(card("source-1").querySelector("[data-sync-base]")).toBeTruthy();
      expect(card("source-1").querySelector("[data-sync-now]")).toBeTruthy();
      expect(group("unknown")).toBeNull();
    });
  });

  describe("legacy source epoch authority", () => {
    it.each(["unchanged pre-upgrade", "unstamped", "no current greeting", "environment identity"])("renders %s cache without consulting dispatch authority", async kind => {
      const address = environmentSupportAddress("dev-1");
      const support = (await readCached(address)).value;
      const old = { ...PROJECT };
      if (kind === "unchanged pre-upgrade") sourceAuthority.epoch = "upgraded-epoch";
      if (kind === "unstamped") { delete support.bridge_epoch; await writeCached(address, support); }
      if (kind === "no current greeting") sourceAuthority.epoch = null;
      if (kind === "environment identity") old.environment_id = "environment";
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      await open(old);
      const inherited = kind === "environment identity";
      expect(Boolean(document.querySelector('[data-source-ownership="unknown"]'))).toBe(inherited);
      for (const source of old.sources) {
        expect(Boolean(card(source.id).querySelector("[data-save-source]"))).toBe(!inherited);
        expect(Boolean(card(source.id).querySelector("[data-sync-base]"))).toBe(!inherited);
        expect(Boolean(card(source.id).querySelector("[data-sync-now]"))).toBe(!inherited);
      }
      expect((await readCached(address)).value).toEqual(support);
    });

    it.each(["save", "sync toggle", "sync now"])("blocks a retained legacy %s handler after an epoch replacement without changing support", async action => {
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      const callRpc = await open(PROJECT);
      const original = (await readCached(environmentSupportAddress("dev-1"))).value;
      type(input("source-1", "name"), "Attempted edit");
      const selector = { save: "[data-save-source]", "sync toggle": "[data-sync-base]", "sync now": "[data-sync-now]" }[action];
      const control = card("source-1").querySelector(selector);
      sourceAuthority.epoch = "upgraded-epoch";
      if (action === "sync toggle") { control.checked = true; control.dispatchEvent(new Event("change")); }
      else control.click();
      await vi.waitFor(() => expect(card("source-1").querySelector("[data-source-error]").textContent).toMatch(/ownership|read-only/i));
      expect(callRpc.mock.calls.some(([method]) => ["project.update_source", "project.sync_source", "project.set_remote"].includes(method))).toBe(false);
      expect((await readCached(environmentSupportAddress("dev-1"))).value).toEqual(original);
    });
  });

  describe("source reply identity races", () => {
    it.each(["browser", "save"])("merges a delayed %s reply with the current cached identity and retains it after a pull", async (action) => {
      await support();
      const initial = { ...ENV_PROJECT };
      if (action === "browser") {
        delete initial.environment_id;
        delete initial.environment_name;
      }
      await writeCached(deviceProjectsAddress("dev-1"), [initial]);
      let answerMutation;
      const pending = new Promise(resolve => { answerMutation = resolve; });
      const callRpc = vi.fn(method => {
        if (method === "settings.get") return Promise.resolve({ projects_dir: "/Users/z/Projects" });
        if (method === "fs.list") return Promise.resolve({ path: "/Users/z/Projects", parent: "/Users/z", entries: [{ name: "docs", path: ADDED.path, is_git: true }] });
        if (["project.add_source", "project.update_source"].includes(method)) return pending;
        return new Promise(() => {});
      });
      await open(initial, callRpc);
      if (action === "browser") {
        document.querySelector("#psaddfolder").click();
        await vi.waitFor(() => expect(document.querySelector(`#sheet .use[data-path="${ADDED.path}"]`)).toBeTruthy());
        document.querySelector(`#sheet .use[data-path="${ADDED.path}"]`).click();
      } else {
        type(input(ADDED.id, "name"), "Updated folder");
        card(ADDED.id).querySelector("[data-save-source]").click();
      }
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith(
        action === "browser" ? "project.add_source" : "project.update_source", expect.objectContaining({ project_id: PROJECT.project_id }),
      ));
      const newest = { ...ENV_PROJECT, environment_id: "env-current", environment_name: "Current environment", project_key: "project:current" };
      await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), newest);
      await writeCached(deviceProjectsAddress("dev-1"), [newest]);
      const reply = { ...PROJECT, name: "Mutation reply", sources: [PROJECT.sources[0], { ...ADDED, name: "Updated folder" }], added_sources: [{ ...ADDED, name: "Updated folder" }] };
      answerMutation(reply);
      const address = projectSettingsAddress("dev-1", PROJECT.project_id);
      await vi.waitFor(async () => expect((await readCached(address))?.value.name).toBe("Mutation reply"));
      const identity = { environment_id: "env-current", environment_name: "Current environment", project_key: "project:current" };
      expect((await readCached(address)).value).toMatchObject(identity);
      expect((await readCached(deviceProjectsAddress("dev-1"))).value[0]).toMatchObject(identity);
      await vi.waitFor(() => expect(document.querySelector("#pscancel")).toBeTruthy());
      document.querySelector("#pscancel").click();
      const pulled = { ...newest, ...reply, name: "After pull" };
      openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc: vi.fn(async () => ({ projects: [pulled] })) });
      await vi.waitFor(async () => expect((await readCached(address))?.value.name).toBe("After pull"));
      expect((await readCached(address)).value).toMatchObject(identity);
      expect((await readCached(deviceProjectsAddress("dev-1"))).value[0]).toMatchObject(identity);
    });
  });

  describe("unknown source ownership", () => {
    it.each(["pre-upgrade", "partial"])("paints %s cached rows explicitly read-only until a pull supplies ownership", async (kind) => {
      await support();
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
      const old = { ...PROJECT };
      const partial = { ...ENV_PROJECT, added_sources: null };
      let answerList;
      const callRpc = vi.fn(() => new Promise(resolve => { answerList = resolve; }));
      await open(kind === "pre-upgrade" ? old : partial, callRpc);
      expect(document.querySelector('[data-source-ownership="unknown"]')?.textContent).toContain("Folder ownership is unavailable");
      expect(group("environment")).toBeNull();
      expect(group("added")).toBeNull();
      expect(group("unknown").querySelectorAll(".ps-source")).toHaveLength(2);
      expect(group("unknown").querySelector("button, [data-sync-base]")).toBeNull();
      expect([...group("unknown").querySelectorAll("input")].every(field => field.readOnly)).toBe(true);
      expect(document.querySelector("#psrefreshsources")).toBeTruthy();
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.list"));
      answerList({ projects: [ENV_PROJECT] });
      await vi.waitFor(() => expect(input(ADDED.id, "name")?.readOnly).toBe(false));
      expect(document.querySelector('[data-source-ownership="unknown"]')).toBeNull();
      expect(group("environment").querySelector("button, [data-sync-base]")).toBeNull();
      expect((await readCached(projectSettingsAddress("dev-1", PROJECT.project_id))).value).toMatchObject({
        environment_id: ENV_PROJECT.environment_id, added_sources: [ADDED],
      });
    });

    it("allows another refresh when the first pull still omits ownership", async () => {
      await support();
      const partial = { ...ENV_PROJECT, name: "Partial pull" };
      delete partial.added_sources;
      let answerRefresh;
      let reads = 0;
      const callRpc = vi.fn(method => {
        if (method !== "project.list") return new Promise(() => {});
        reads += 1;
        return reads === 1 ? Promise.resolve({ projects: [partial] }) : new Promise(resolve => { answerRefresh = resolve; });
      });
      await open({ ...partial, name: "Cached partial" }, callRpc);
      await vi.waitFor(() => expect(document.querySelector("#psproject")?.value).toBe("Partial pull"));
      expect(document.querySelector('[data-source-ownership="unknown"]')).toBeTruthy();
      document.querySelector("#psrefreshsources").click();
      await vi.waitFor(() => expect(reads).toBe(2));
      expect(group("unknown").querySelector("button, [data-sync-base]")).toBeNull();
      answerRefresh({ projects: [ENV_PROJECT] });
      await vi.waitFor(() => expect(input(ADDED.id, "name")?.readOnly).toBe(false));
      expect(group("unknown")).toBeNull();
    });
  });

  it("shows added folder cards as editable from cached support before any RPC answers", async () => {
    await support();
    await open();
    await vi.waitFor(() => expect(group("added")?.textContent).toContain("Added to this project"));
    expect(group("added").querySelectorAll(".ps-source")).toHaveLength(1);
    for (const field of ["name", "path", "base_branch", "remote"]) expect(input(ADDED.id, field).readOnly).toBe(false);
    expect(card(ADDED.id).querySelector("[data-save-source]")).toBeTruthy();
    expect(card(ADDED.id).querySelector("[data-remove-source]")).toBeTruthy();
  });

  it("makes From-E cards read-only, including save, remove and sync controls", async () => {
    await support();
    await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
    await open();
    await vi.waitFor(() => expect(group("environment")?.textContent).toContain("From Shared <Build>"));
    expect(group("environment").querySelector("h5").innerHTML).toContain("&lt;Build&gt;");
    expect([...card("source-1").querySelectorAll("input")].every(field => field.readOnly)).toBe(true);
    expect(card("source-1").querySelector("button, [data-sync-base]")).toBeNull();
    expect(card(ADDED.id).querySelector("[data-sync-base]")).toBeTruthy();
  });

  it("saves added cards through project.update_source and immediately caches the reply", async () => {
    await support();
    const changed = { ...ENV_PROJECT, sources: [PROJECT.sources[0], { ...ADDED, name: "Updated" }], added_sources: [{ ...ADDED, name: "Updated" }] };
    delete changed.environment_id;
    delete changed.environment_name;
    const callRpc = vi.fn(method => method === "project.update_source" ? Promise.resolve(changed) : new Promise(() => {}));
    await open(ENV_PROJECT, callRpc);
    await vi.waitFor(() => expect(input(ADDED.id, "name")?.readOnly).toBe(false));
    type(input(ADDED.id, "name"), "Updated");
    card(ADDED.id).querySelector("[data-save-source]").click();
    await vi.waitFor(async () => expect((await readCached(projectSettingsAddress("dev-1", PROJECT.project_id)))?.value.added_sources[0].name).toBe("Updated"));
    expect(callRpc).toHaveBeenCalledWith("project.update_source", { project_id: "proj-1", source_id: ADDED.id, name: "Updated" });
    expect(group("environment").textContent).toContain("From Shared <Build>");
    expect(openWizard).not.toHaveBeenCalled();
  });

  it("removes only this project's added source without opening the wizard", async () => {
    await support();
    const sibling = { ...ENV_PROJECT, project_id: "proj-2" };
    await writeCached(projectSettingsAddress("dev-1", "proj-2"), sibling);
    const changed = { ...ENV_PROJECT, sources: [PROJECT.sources[0]], added_sources: [] };
    const callRpc = vi.fn(method => method === "project.remove_source" ? Promise.resolve(changed) : new Promise(() => {}));
    await open(ENV_PROJECT, callRpc);
    card(ADDED.id).querySelector("[data-remove-source]").click();
    await vi.waitFor(() => expect(card(ADDED.id)).toBeUndefined());
    expect(callRpc).toHaveBeenCalledWith("project.remove_source", { project_id: "proj-1", source_id: ADDED.id });
    expect((await readCached(projectSettingsAddress("dev-1", "proj-2"))).value).toEqual(sibling);
    expect(group("added").textContent).toContain("Added to this project");
    expect(openWizard).not.toHaveBeenCalled();
  });

  it("adds a local folder to this project through project.add_source without opening the wizard", async () => {
    await support();
    const sibling = { ...ENV_PROJECT, project_id: "proj-2" };
    await writeCached(projectSettingsAddress("dev-1", "proj-2"), sibling);
    const empty = { ...ENV_PROJECT, sources: [PROJECT.sources[0]], added_sources: [] };
    const callRpc = vi.fn(async (method) => {
      if (method === "project.list") return { projects: [empty] };
      if (method === "settings.get") return { projects_dir: "/Users/z/Projects" };
      if (method === "fs.list") return { path: "/Users/z/Projects", parent: "/Users/z", entries: [{ name: "docs", path: ADDED.path, is_git: true }] };
      if (method === "project.add_source") return ENV_PROJECT;
    });
    await open(empty, callRpc);
    document.querySelector("#psaddfolder").click();
    await vi.waitFor(() => expect(document.querySelector(`#sheet .use[data-path="${ADDED.path}"]`)).toBeTruthy());
    document.querySelector(`#sheet .use[data-path="${ADDED.path}"]`).click();
    await vi.waitFor(() => expect(group("added")?.querySelector(".ps-source")).toBeTruthy());
    expect(callRpc).toHaveBeenCalledWith("project.add_source", { project_id: "proj-1", path: ADDED.path });
    expect((await readCached(projectSettingsAddress("dev-1", "proj-2"))).value).toEqual(sibling);
    expect(openWizard).not.toHaveBeenCalled();
    expect(document.querySelector("#psproject")).toBeTruthy();
  });

  it("keeps capability-absent devices' existing source cards and actions unchanged", async () => {
    await editsInPlace();
    await writeCached(environmentSupportAddress("dev-2"), { addedSources: true });
    await open(PROJECT);
    await vi.waitFor(() => expect(input("source-1", "name")?.readOnly).toBe(false));
    expect(group("added")).toBeNull();
    expect(group("environment")).toBeNull();
    expect(card("source-1").querySelector("[data-save-source]")).toBeTruthy();
    expect(card("source-1").querySelector("[data-remove-source]")).toBeTruthy();
    expect(input("source-1", "path").readOnly).toBe(true);
  });

  it("shows an environment-source refusal from the bridge verbatim", async () => {
    await support();
    const refusal = "source-7 belongs to environment env-1; edit it there";
    const callRpc = vi.fn(method => method === "project.remove_source" ? Promise.reject(new Error(refusal)) : new Promise(() => {}));
    await open(ENV_PROJECT, callRpc);
    card(ADDED.id).querySelector("[data-remove-source]").click();
    await vi.waitFor(() => expect(document.querySelector("#pssrcerr").textContent).toBe(refusal));
    expect(card(ADDED.id)).toBeTruthy();
    expect(openWizard).not.toHaveBeenCalled();
  });

  it("repaints when cached support and the device's environment name change", async () => {
    const project = { ...ENV_PROJECT };
    delete project.environment_name;
    await open(project);
    expect(group("environment")?.textContent).toContain("From env-1");
    await support();
    await writeCached(environmentsAddress("dev-1"), [{ environment_id: "env-1", name: "Renamed environment" }]);
    await vi.waitFor(() => expect(group("environment")?.textContent).toContain("From Renamed environment"));
    await writeCached(environmentSupportAddress("dev-1"), { addedSources: false });
    await vi.waitFor(() => expect(group("environment")?.textContent).toContain("From Renamed environment"));
    expect(input(ADDED.id, "name").readOnly).toBe(false);
  });
});

describe("project sources", () => {
  const SOURCED = {
    ...PROJECT,
    sources: [
      { id: "source-1", name: "build", mount: "build", path: "/Users/z/Projects/build", is_git: true, base_branch: "main" },
      { id: "source-2", name: "assets", mount: "assets", path: "/Users/z/Projects/assets", is_git: false },
    ],
  };
  const caller = (answer = SOURCED) =>
    vi.fn(async (method) => (method === "project.list" ? { projects: [answer] } : answer));

  it("offers a remove beside every folder and repaints from what the bridge answers", async () => {
    const shrunk = { ...SOURCED, sources: [SOURCED.sources[0]] };
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [SOURCED] } : shrunk));
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelectorAll("#sheet [data-remove-source]")).toHaveLength(2));
    expect(document.querySelectorAll("#sheet [data-remove-source]").length).toBe(2);

    document.querySelector('[data-remove-source="source-2"]').click();
    await vi.waitFor(() => expect(document.querySelectorAll("#sheet .ps-source")).toHaveLength(1));

    expect(callRpc).toHaveBeenCalledWith("project.remove_source", { project_id: "proj-1", source_id: "source-2" });
    // A project keeps at least one source, so its last one offers no Remove.
    expect(document.querySelectorAll("#sheet [data-remove-source]").length).toBe(0);
  });

  it("says in the sheet why a removal was refused", async () => {
    const callRpc = vi.fn(async (method) => {
      if (method === "project.list") return { projects: [SOURCED] };
      throw new Error("a project must have at least one source");
    });
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector('[data-remove-source="source-2"]')).toBeTruthy());
    document.querySelector('[data-remove-source="source-2"]').click();
    await vi.waitFor(() => expect(document.querySelector("#pssrcerr").textContent).toContain("at least one source"));
    expect(document.getElementById("pssrcerr").textContent).toContain("at least one source");
    expect(document.querySelectorAll("#sheet [data-remove-source]").length).toBe(2);
  });

  it("adds a Git remote as a folder, under the name it was given", async () => {
    const callRpc = caller();
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psaddremote")).toBeTruthy());
    document.getElementById("psaddremote").click();
    document.getElementById("psremoteurl").value = "git@github.com:example/tokens.git";
    document.getElementById("pssourcelabel").value = "tokens";
    document.getElementById("pssourceadd").click();
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.add_source", expect.objectContaining({ remote: "git@github.com:example/tokens.git" })));

    expect(callRpc).toHaveBeenCalledWith("project.add_source", {
      project_id: "proj-1",
      remote: "git@github.com:example/tokens.git",
      name: "tokens",
    });
  });

  it("adds a folder on the device through the browser it opens", async () => {
    const callRpc = vi.fn(async (method, params) => {
      if (method === "project.list") return { projects: [SOURCED] };
      if (method === "settings.get") return { projects_dir: "/Users/z/Projects" };
      if (method === "fs.list") {
        return { path: "/Users/z/Projects", parent: "/Users/z", is_git: false, entries: [{ name: "docs", path: "/Users/z/Projects/docs", is_git: false, is_hidden: false }] };
      }
      return { ...SOURCED, sources: [...SOURCED.sources, { id: "source-3", name: "docs", mount: "docs", path: params.path, is_git: false }] };
    });
    openProjectSettings("proj-1", { callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psaddfolder")).toBeTruthy());

    document.getElementById("psaddfolder").click();
    await vi.waitFor(() => expect(document.querySelector('#sheet .use[data-path="/Users/z/Projects/docs"]')).toBeTruthy());
    document.querySelector('#sheet .use[data-path="/Users/z/Projects/docs"]').click();
    await vi.waitFor(() => expect(document.querySelectorAll("#sheet [data-remove-source]")).toHaveLength(3));

    expect(callRpc).toHaveBeenCalledWith("project.add_source", { project_id: "proj-1", path: "/Users/z/Projects/docs" });
    expect(document.querySelectorAll("#sheet [data-remove-source]").length).toBe(3);
  });
});

// #267: each Git source's card keeps its base branch in step with its remote.
describe("keeping a source's base branch up to date", () => {
  const SYNCED = {
    state: "synced", ahead: 0, behind: 0, commits: 2, needs_you: false,
    last_attempt_ms: Date.now() - 180_000, last_synced_ms: Date.now() - 180_000, last_fetched_ms: Date.now() - 180_000,
  };
  const SYNCING = {
    ...PROJECT,
    sources: [
      { ...PROJECT.sources[0], sync_base: true, sync: SYNCED },
      { ...PROJECT.sources[1], sync_base: false, sync: null },
      { id: "source-3", name: "assets", mount: "assets", path: "/a", is_git: false, base_branch: "main", remote: null, sync_base: false, sync: null },
    ],
  };
  const syncsBase = () => writeCached(sourceEditSupportAddress("dev-1"), { editsSources: true, syncsBase: true });
  const toggle = (sourceId) => card(sourceId)?.querySelector("[data-sync-base]");
  const statusOf = (sourceId) => card(sourceId)?.querySelector("[data-sync-status]")?.textContent;
  async function repaintWhileKeepingSources(repaint) {
    if (repaint === "support") {
      await writeCached(sourceEditSupportAddress("dev-1"), { editsSources: false, syncsBase: true });
      await vi.waitFor(() => expect(document.querySelector("#sheet").textContent).toContain("Update Build on this device to edit a folder"));
    } else {
      await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), { ...SYNCING, name: "Updated from cache" });
      await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("Updated from cache"));
    }
  }

  it("shows the setting and the last sync on each Git source, and nothing on a folder", async () => {
    await syncsBase();
    openProjectSettings("proj-1", { callRpc: vi.fn().mockResolvedValue({ projects: [SYNCING] }), deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    expect(toggle("source-1").checked).toBe(true);
    expect(statusOf("source-1")).toBe("Synced 3m ago · moved main forward 2 commits.");
    expect(toggle("source-2").checked).toBe(false);
    expect(statusOf("source-2")).toBe("Off. New workspaces start from main as it stands.");
    expect(card("source-3").querySelector("[data-source-sync]")).toBeNull();
  });

  it("offers none of it on a bridge that does not sync bases", async () => {
    await editsInPlace();
    openProjectSettings("proj-1", { callRpc: vi.fn().mockResolvedValue({ projects: [SYNCING] }), deviceId: "dev-1" });
    await vi.waitFor(() => expect(card("source-1")).toBeTruthy());
    expect(document.querySelector("#sheet [data-source-sync]")).toBeNull();
  });

  it("saves the setting the moment it is changed", async () => {
    await syncsBase();
    const turnedOff = { ...SYNCING, sources: [{ ...SYNCING.sources[0], sync_base: false }, ...SYNCING.sources.slice(1)] };
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [SYNCING] } : turnedOff));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    toggle("source-1").checked = false;
    toggle("source-1").dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(statusOf("source-1")).toBe("Off. New workspaces start from main as it stands."));
    expect(callRpc).toHaveBeenCalledWith("project.update_source", { project_id: "proj-1", source_id: "source-1", sync_base: false });
    expect(toggle("source-1").checked).toBe(false);
  });

  it("asks for a sync with Sync now, says it is syncing, and paints the result when the list push lands", async () => {
    await syncsBase();
    const callRpc = vi.fn(async (method) => (method === "project.list" ? { projects: [SYNCING] } : { pending: true }));
    openProjectSettings("proj-1", { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    card("source-1").querySelector("[data-sync-now]").click();
    await vi.waitFor(() => expect(statusOf("source-1")).toBe("Syncing…"));
    expect(callRpc).toHaveBeenCalledWith("project.sync_source", { project_id: "proj-1", source_id: "source-1" });

    const landed = { ...SYNCED, state: "skipped", reason: "main has 1 commit origin does not.", ahead: 1, behind: 2, commits: 0, last_attempt_ms: Date.now() };
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [
      { ...SYNCING, sources: [{ ...SYNCING.sources[0], sync: landed }, ...SYNCING.sources.slice(1)] },
    ]);
    await vi.waitFor(() => expect(statusOf("source-1")).toBe("Skipped just now (1 ahead, 2 behind): main has 1 commit origin does not."));
  });

  it.each([
    ["sync now", "support", "stale cache"], ["sync now", "project", "stale cache"],
    ["sync now", "support", "greeting rejected"], ["sync now", "project", "greeting rejected"],
    ["sync toggle", "support", "stale cache"], ["sync toggle", "project", "stale cache"],
    ["sync toggle", "support", "greeting rejected"], ["sync toggle", "project", "greeting rejected"],
  ])("retries %s after %s repaint following %s without a stuck pending marker", async (action, repaint, refusal) => {
    await syncsBase();
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), SYNCING);
    const turnedOff = { ...SYNCING, sources: [{ ...SYNCING.sources[0], sync_base: false }, ...SYNCING.sources.slice(1)] };
    const callRpc = vi.fn(method => {
      if (method === "project.sync_source") return Promise.resolve({ pending: true });
      if (method === "project.update_source") return Promise.resolve(turnedOff);
      return new Promise(() => {});
    });
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    if (refusal === "stale cache") sourceAuthority.epoch = "upgraded-epoch";
    else sourceAuthority.greetingError = "Greeting refused before dispatch";
    const attempt = () => {
      if (action === "sync now") card("source-1").querySelector("[data-sync-now]").click();
      else { toggle("source-1").checked = false; toggle("source-1").dispatchEvent(new Event("change")); }
    };
    attempt();
    await vi.waitFor(() => expect(card("source-1").querySelector("[data-source-error]").textContent).toMatch(/read-only|Greeting refused/));
    const method = action === "sync now" ? "project.sync_source" : "project.update_source";
    expect(callRpc.mock.calls.filter(([called]) => called === method)).toHaveLength(0);
    const before = card("source-1");
    await repaintWhileKeepingSources(repaint);
    expect(card("source-1")).toBe(before);
    expect(statusOf("source-1")).not.toBe("Syncing…");
    expect(card("source-1").querySelector("[data-sync-now]").disabled).toBe(false);
    expect(toggle("source-1").disabled).toBe(false);
    sourceAuthority.greetingError = null;
    const current = (await readCached(environmentSupportAddress("dev-1"))).value;
    await writeCached(environmentSupportAddress("dev-1"), { ...current, bridge_epoch: sourceAuthority.epoch });
    attempt();
    await vi.waitFor(() => expect(callRpc.mock.calls.filter(([called]) => called === method)).toHaveLength(1));
    if (action === "sync now") await vi.waitFor(() => expect(statusOf("source-1")).toBe("Syncing…"));
    else await vi.waitFor(() => expect(toggle("source-1").checked).toBe(false));
  });

  it.each([
    ["support", "success"], ["project", "success"],
    ["support", "RPC error"], ["project", "RPC error"],
    ["support", "greeting rejected"], ["project", "greeting rejected"],
    ["support", "ownership refused"], ["project", "ownership refused"],
  ])("keeps one in-flight Sync through %s repaint until %s", async (repaint, outcome) => {
    await syncsBase();
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), SYNCING);
    let finish, refuse;
    const held = new Promise((resolve, reject) => { finish = resolve; refuse = reject; });
    const beforeDispatch = ["greeting rejected", "ownership refused"].includes(outcome);
    if (beforeDispatch) sourceAuthority.greetingWait = held;
    let sends = 0;
    const callRpc = vi.fn(method => {
      if (method !== "project.sync_source") return new Promise(() => {});
      sends += 1;
      return !beforeDispatch && sends === 1 ? held : Promise.resolve({ pending: true });
    });
    openProjectSettings(PROJECT.project_id, { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    const first = card("source-1").querySelector("[data-sync-now]");
    const handler = first.onclick;
    let completion;
    first.onclick = (...args) => (completion = handler(...args));
    first.click();
    if (beforeDispatch) expect(sourceAuthority.waiting).toBe(1);
    else await vi.waitFor(() => expect(sends).toBe(1));
    const current = card("source-1");
    await repaintWhileKeepingSources(repaint);
    expect(card("source-1")).toBe(current);
    const retained = current.querySelector("[data-sync-now]");
    expect(retained).toBe(first);
    expect(retained.disabled).toBe(true);
    expect(statusOf("source-1")).toBe("Syncing…");
    retained.click();
    await retained.onclick(); // A retained/direct handler must also refuse a duplicate.
    expect(sends).toBe(beforeDispatch ? 0 : 1);
    if (beforeDispatch) expect(sourceAuthority.waiting).toBe(1);
    if (outcome === "success") finish({ pending: true });
    else if (outcome === "ownership refused") { sourceAuthority.epoch = "upgraded-epoch"; finish(); }
    else refuse(new Error(outcome));
    await completion;
    sourceAuthority.greetingWait = null;
    if (outcome === "success") {
      expect(statusOf("source-1")).toBe("Syncing…");
      expect(card("source-1").querySelector("[data-sync-now]").disabled).toBe(true);
      const completed = { ...SYNCING, sources: [{ ...SYNCING.sources[0], sync: { ...SYNCED, last_attempt_ms: SYNCED.last_attempt_ms + 1 } }, ...SYNCING.sources.slice(1)] };
      await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [completed]);
    }
    await vi.waitFor(() => expect(card("source-1").querySelector("[data-sync-now]").disabled).toBe(false));
    expect(statusOf("source-1")).not.toBe("Syncing…");
    const support = (await readCached(environmentSupportAddress("dev-1"))).value;
    await writeCached(environmentSupportAddress("dev-1"), { ...support, bridge_epoch: sourceAuthority.epoch });
    card("source-1").querySelector("[data-sync-now]").click();
    await vi.waitFor(() => expect(sends).toBe(beforeDispatch ? 1 : 2));
  });

  it("escapes what a sync's reason carries", async () => {
    await syncsBase();
    const hostile = { ...SYNCED, state: "failed", reason: "<img src=x onerror=alert(1)>" };
    const project = { ...SYNCING, sources: [{ ...SYNCING.sources[0], sync: hostile }] };
    openProjectSettings("proj-1", { callRpc: vi.fn().mockResolvedValue({ projects: [project] }), deviceId: "dev-1" });
    await vi.waitFor(() => expect(toggle("source-1")).toBeTruthy());
    expect(card("source-1").querySelector("img")).toBeNull();
    expect(statusOf("source-1")).toContain("<img src=x onerror=alert(1)>");
  });
});


it("preserves the cached compaction editor and focused draft across project and support paints", async () => {
  const address = projectSettingsAddress("dev-1", PROJECT.project_id);
  const project = { ...PROJECT, compaction_thresholds: { claude: 150000 } };
  await writeCached(address, project);
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "compaction-support" }, { harnessThresholds: true });
  openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc: vi.fn(() => new Promise(() => {})) });
  await vi.waitFor(() => expect(document.querySelector('[data-compaction-harness="claude"] input')?.value).toBe("150000"));
  const input = document.querySelector('[data-compaction-harness="claude"] input');
  input.value = "175000";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  input.setSelectionRange(1, 4);
  await writeCached(address, { ...project, name: "Updated project", compaction_thresholds: { claude: 250000 } });
  await editsInPlace();
  await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("Updated project"));
  await vi.waitFor(() => expect(document.querySelector('.ps-source[data-source-id="source-2"] input[data-field="name"]').readOnly).toBe(false));
  expect(input === document.querySelector('[data-compaction-harness="claude"] input')).toBe(true);
  expect(input.value).toBe("175000");
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
  expect(document.querySelector("#sheet").textContent).toContain("Compaction defaults for this project");
  document.querySelector("#pscancel").click();
});

describe("M3 settings", () => {
  const row = { ...PROJECT, environment_id: "e1", environment_name: "Shared", added_sources: [] };
  async function mountM3(callRpc, support = { archive: true, projectRename: true, environmentRename: true }) {
    await writeCached(environmentSupportAddress("dev-1"), support);
    await writeCached(environmentsAddress("dev-1"), [{ environment_id: "e1", name: "Shared", home_path: "/shared", sources: [] }]);
    await writeCached(projectSettingsAddress("dev-1", "proj-1"), row);
    await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [row]);
    openProjectSettings("proj-1", { deviceId: "dev-1", callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psproject")).not.toBeNull());
  }
  it.each(["refusal", "success"])("archive refusal shows blockers verbatim, stays enabled and retries to a new %s", async result => {
    const blockers = ["finish or delete workspace W <one>", "answer #12"];
    const first = "Cannot archive build: " + blockers.join("; ");
    let attempts = 0;
    const callRpc = vi.fn(async method => {
      if (method !== "project.archive") return new Promise(() => {});
      attempts += 1;
      if (attempts === 2 && result === "success") return { project: { ...row, archived_at: 12 } };
      const message = attempts === 1 ? first : "Cannot archive build: answer #21";
      throw Object.assign(new Error(message), { details: { blockers: attempts === 1 ? blockers : ["answer #21"] } });
    });
    await mountM3(callRpc); document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe(first));
    for (const blocker of blockers) expect(document.querySelector("#psarchiveerr").textContent).toContain(blocker);
    expect(document.querySelector("#psarchive").disabled).toBe(false); expect(document.querySelector("one")).toBeNull();
    // An identical refresh must retain the refusal without blocking a retry.
    await writeCached(projectSettingsAddress("dev-1", "proj-1"), row);
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe(first));
    document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(attempts).toBe(2));
    if (result === "refusal") {
      await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe("Cannot archive build: answer #21"));
    } else {
      await vi.waitFor(() => expect(document.querySelector("#psarchive").textContent).toBe("Restore"));
      expect(document.querySelector("#psarchiveerr").textContent).toBe("");
      expect((await readCached(projectSettingsAddress("dev-1", "proj-1"))).value.archived_at).toBe(12);
    }
    expect(document.querySelector("#psarchive").disabled).toBe(false);
  });
  it("Archive stays single flight through cache repaints and retries after refusal", async () => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const callRpc = vi.fn(async method => {
      if (method === "project.archive") {
        await held;
        throw Object.assign(new Error("answer #12"), { details: { blockers: ["answer #12"] } });
      }
      return new Promise(() => {});
    });
    await mountM3(callRpc);
    const first = document.querySelector("#psarchive"); first.click(); first.onclick();
    await vi.waitFor(() => expect(callRpc.mock.calls.filter(([method]) => method === "project.archive")).toHaveLength(1));
    await writeCached(projectSettingsAddress("dev-1", "proj-1"), { ...row, name: "Changed in cache" });
    await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("Changed in cache"));
    const repainted = document.querySelector("#psarchive");
    expect(repainted).toBe(first); expect(repainted.disabled).toBe(true);
    repainted.onclick();
    expect(callRpc.mock.calls.filter(([method]) => method === "project.archive")).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe("answer #12"));
    expect(document.querySelector("#psarchive").disabled).toBe(false);
    document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(callRpc.mock.calls.filter(([method]) => method === "project.archive")).toHaveLength(2));
  });
  it("refreshes an already named coordinator from the bridge after a project rename", async () => {
    const address = { deviceId: "dev-1", entityId: "home", kind: "project-agents" };
    const roster = name => ({ entity_id: "home", pinned_agent_id: "pin", agents: [{ id: "pin", name }] });
    await writeCached(address, roster("build Bot"));
    const callRpc = vi.fn(async method => {
      if (method === "project.rename") return { ...row, entity_id: "home", name: "Release" };
      if (method === "agent.list") return roster("Release Bot");
      return new Promise(() => {});
    });
    await mountM3(callRpc);
    document.querySelector("#psproject").value = "Release";
    document.querySelector("#psrename").click();
    await vi.waitFor(async () => expect((await readCached(address)).value).toEqual(roster("Release Bot")));
    expect(callRpc).toHaveBeenCalledWith("agent.list", { entity_id: "home", include_project_workers: true, include_surfaces: true });
  });
  it("rename writes the cache then redraws", async () => {
    const callRpc = vi.fn(async (method, params) => method === "project.rename" ? { ...row, name: params.name } : new Promise(() => {}));
    await mountM3(callRpc); document.querySelector("#psproject").value = "New name"; document.querySelector("#psrename").click();
    await vi.waitFor(() => expect(document.querySelector("#psproject").value).toBe("New name"));
    await vi.waitFor(async () => expect((await readCached(projectSettingsAddress("dev-1", "proj-1"))).value.name).toBe("New name"));
    expect((await readCached({ deviceId: "dev-1", entityId: "", kind: "projects" })).value[0].name).toBe("New name");
  });
  it("edit in environment opens the environment sheet", async () => {
    await mountM3(vi.fn(() => new Promise(() => {})));
    expect(document.querySelector("[data-edit-environment]").textContent).toBe("Edit in Shared"); document.querySelector("[data-edit-environment]").click();
    await vi.waitFor(() => expect(document.querySelector("#sheet h3").textContent).toBe("Environment settings"));
  });
  it("no archive or rename controls without the capability", async () => {
    await mountM3(vi.fn(() => new Promise(() => {})), {});
    expect(document.querySelector("#psproject").readOnly).toBe(true);
    for (const selector of ["#psrename", "#psarchive", "[data-edit-environment]"]) expect(document.querySelector(selector)).toBeNull();
  });
  it("rechecks rename capability after a greeting wait without changing cached paint", async () => {
    const callRpc = vi.fn(() => new Promise(() => {})); await mountM3(callRpc);
    let release; sourceAuthority.greetingWait = new Promise(resolve => { release = resolve; });
    document.querySelector("#psproject").value = "New name"; document.querySelector("#psrename").click();
    await vi.waitFor(() => expect(sourceAuthority.waiting).toBe(1)); actionCapabilities.projectRename = false; release();
    await vi.waitFor(() => expect(document.querySelector("#psrenameerr").textContent).toContain("Update Build"));
    expect(callRpc.mock.calls.some(([method]) => method === "project.rename")).toBe(false);
    expect(document.querySelector("#psrename")).not.toBeNull();
  });

  it.each(["device unavailable", "capability changed", "timeout"])("Archive retries after %s", async message => {
    const callRpc = vi.fn(async method => { if (method === "project.archive") throw new Error(message); return new Promise(() => {}); });
    await mountM3(callRpc); document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe(message));
    expect(document.querySelector("#psarchive").disabled).toBe(false);
    document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(callRpc.mock.calls.filter(([method]) => method === "project.archive")).toHaveLength(2));
  });
  it("Restore failure stays retryable in the project sheet", async () => {
    const archived = { ...row, archived_at: 1 };
    const callRpc = vi.fn(async method => { if (method === "project.restore") throw new Error("Restore unavailable"); return new Promise(() => {}); });
    await mountM3(callRpc); await writeCached(projectSettingsAddress("dev-1", "proj-1"), archived);
    await vi.waitFor(() => expect(document.querySelector("#psarchive").textContent).toBe("Restore"));
    document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toBe("Restore unavailable"));
    expect(document.querySelector("#psarchive").disabled).toBe(false);
  });

  it.each([
    [{ projectRename: true, environmentRename: false }, true, false],
    [{ projectRename: false, environmentRename: true }, false, true],
  ])("renders project rename and environment editing independently for %j", async (flags, projectRename, environmentRename) => {
    Object.assign(actionCapabilities, flags);
    const callRpc = vi.fn(async (method, params) => method === "project.rename" ? { ...row, name: params.name } : new Promise(() => {}));
    await mountM3(callRpc, flags);
    expect(Boolean(document.querySelector("#psrename"))).toBe(projectRename);
    expect(Boolean(document.querySelector("[data-edit-environment]"))).toBe(environmentRename);
    if (projectRename) {
      document.querySelector("#psproject").value = "Renamed"; document.querySelector("#psrename").click();
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.rename", { project_id: "proj-1", name: "Renamed" }));
    }
  });

  it("keeps Archive retryable when projects.archive disappears after cached paint", async () => {
    const callRpc = vi.fn(() => new Promise(() => {})); await mountM3(callRpc);
    actionCapabilities.archive = false;
    document.querySelector("#psarchive").click();
    await vi.waitFor(() => expect(document.querySelector("#psarchiveerr").textContent).toContain("Update Build"));
    expect(document.querySelector("#psarchive").disabled).toBe(false);
    expect(callRpc.mock.calls.some(([method]) => method === "project.archive")).toBe(false);
  });

});


describe("S2.5 deletion", () => {
  const ready = async (project = PROJECT, support = { deleteProject: true, archive: true }) => {
    await writeCached(environmentSupportAddress("dev-1"), support);
    await writeCached(projectSettingsAddress("dev-1", "proj-1"), project);
    for (const kind of ["projects", "environment-settings-projects", "device-projects"])
      await writeCached({ deviceId: "dev-1", entityId: "", kind }, [project, { project_id: "sibling" }]);
  };
  it("confirms task and workspace counts with archive recommended before deliberate deletion", async () => {
    await ready({ ...PROJECT, total_tasks: 8, workspaces: 3 });
    confirmAction.mockResolvedValue(false);
    openProjectSettings("proj-1", { deviceId: "dev-1", callRpc: vi.fn(method => method === "workspace.list" ? { workspaces: [] } : new Promise(() => {})) });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).not.toBeNull());
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(confirmAction).toHaveBeenCalled());
    expect(confirmAction.mock.calls[0][0]).toMatchObject({ intro: expect.stringMatching(/Archive.*recommended/), actions: expect.arrayContaining([expect.stringMatching(/8 tasks/), expect.stringMatching(/3 workspaces/)]), confirmLabel: "Delete project, tasks and workspaces" });
  });
  it("hides deletion without cached capability and rechecks live capability at dispatch", async () => {
    await ready(PROJECT, {});
    const callRpc = vi.fn(() => new Promise(() => {}));
    openProjectSettings("proj-1", { deviceId: "dev-1", callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psproject")).not.toBeNull());
    expect(document.querySelector("#psdelete")).toBeNull();
    await writeCached(environmentSupportAddress("dev-1"), { deleteProject: true });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")).not.toBeNull());
    actionCapabilities.deleteProject = false; confirmAction.mockResolvedValue(true);
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(document.querySelector("#pserr").textContent).toContain("Update Build"));
    expect(callRpc.mock.calls.some(([method]) => method === "project.delete")).toBe(false);
  });
  it("retries lost reply after reopen with frozen mode and operation id, treating completed deletion as success", async () => {
    const archived = { ...PROJECT, archived_at: 1, total_tasks: 8, workspaces: 3 };
    await ready(archived);
    confirmAction.mockResolvedValue(true);
    let attempts = 0;
    const callRpc = vi.fn(async method => {
      if (method === "workspace.list") return { workspaces: [] };
      if (method !== "project.delete") return new Promise(() => {});
      if (++attempts === 1) throw new Error("Reply lost");
      // Exact completed-tombstone response on b409dcf40.
      return { project_id: "proj-1", deleted: true };
    });
    openProjectSettings("proj-1", { deviceId: "dev-1", callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")?.disabled).toBe(false));
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(document.querySelector("#pserr").textContent).toBe("Reply lost"));
    const first = callRpc.mock.calls.find(([method]) => method === "project.delete");
    document.querySelector("#pscancel").click();
    // A different confirmation projection and capability state cannot change intent.
    await ready({ ...archived, total_tasks: 0, workspaces: 0 }, { deleteProject: true, archive: false });
    openProjectSettings("proj-1", { deviceId: "dev-1", callRpc });
    await vi.waitFor(() => expect(document.querySelector("#psdelete")?.disabled).toBe(false));
    document.querySelector("#psdelete").click();
    await vi.waitFor(() => expect(document.querySelector("#scrim").classList.contains("show")).toBe(false));
    const deletes = callRpc.mock.calls.filter(([method]) => method === "project.delete");
    expect(deletes).toHaveLength(2); expect(deletes[1]).toEqual(first);
    expect(first).toEqual(["project.delete", { project_id: "proj-1", confirm: true, tasks: "delete" }, { operationId: expect.any(String) }]);
    for (const kind of ["projects", "environment-settings-projects", "device-projects"])
      expect((await readCached({ deviceId: "dev-1", entityId: "", kind })).value).toEqual([{ project_id: "sibling" }]);
    expect((await readCached(projectSettingsAddress("dev-1", "proj-1")))?.value).toBeFalsy();
    expect(document.querySelector("#pserr")?.textContent || "").toBe("");
  });
});

it("describes and retains the prior no-tasks mode when reopening a saved deletion", async () => {
  const { deleteFromSettings } = await import("../src/core/settingsDeletion.js");
  await writeCached(environmentSupportAddress("dev-1"), { deleteProject: true });
  await writeCached(projectSettingsAddress("dev-1", "proj-1"), PROJECT);
  let attempts = 0;
  const callRpc = vi.fn(async method => {
    if (method !== "project.delete") return new Promise(() => {});
    if (++attempts === 1) throw new Error("Reply lost");
    return { project_id: "proj-1", deleted: true };
  });
  await expect(deleteFromSettings({ deviceId: "dev-1", method: "project.delete", params: { project_id: "proj-1", confirm: true }, callRpc })).rejects.toThrow("Reply lost");
  confirmAction.mockResolvedValue(true);
  openProjectSettings("proj-1", { deviceId: "dev-1", callRpc });
  await vi.waitFor(() => expect(document.querySelector("#psdelete")).not.toBeNull());
  document.querySelector("#psdelete").click();
  await vi.waitFor(() => expect(document.querySelector("#scrim").classList.contains("show")).toBe(false));
  const confirmation = confirmAction.mock.calls[0][0];
  expect(confirmation.confirmLabel).toBe("Delete project and workspaces");
  expect(confirmation.actions.join(" ")).not.toMatch(/Delete[^.]*tasks/);
  const requests = callRpc.mock.calls.filter(([method]) => method === "project.delete");
  expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
  expect(requests[1][1]).toEqual({ project_id: "proj-1", confirm: true });
  expect(document.querySelector("#pserr")?.textContent || "").toBe("");
  expect(await readUiRecord({ deviceId: "dev-1", entityId: "proj-1", kind: "ui-settings-delete", sub: "project.delete" })).toBeUndefined();
});


it.each([
  { archived_at: 123, archive: true, intro: "This project is already archived. Keep it to retain its history." },
  { archived_at: null, archive: false, intro: "Keep this project to retain its history." },
])("uses an available safe alternative in the delete intro: %j", async ({ archived_at, archive, intro }) => {
  await writeCached(environmentSupportAddress("dev-1"), { deleteProject: true, archive });
  await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), { ...PROJECT, archived_at });
  confirmAction.mockResolvedValue(false);
  openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc: vi.fn(method => method === "workspace.list" ? { workspaces: [] } : new Promise(() => {})) });
  await vi.waitFor(() => expect(document.querySelector("#psdelete")?.disabled).toBe(false));
  document.querySelector("#psdelete").click();
  await vi.waitFor(() => expect(confirmAction).toHaveBeenCalled());
  expect(confirmAction.mock.calls[0][0].intro).toBe(intro);
});

it("keeps Danger zone when archive is available but project deletion is not", async () => {
  await writeCached(environmentSupportAddress("dev-1"), { archive: true, deleteProject: false });
  await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
  openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc: vi.fn(() => new Promise(() => {})) });
  await vi.waitFor(() => expect(document.querySelector("#psarchive")).not.toBeNull());
  expect(document.querySelector("#ps-danger-h")?.textContent).toBe("Danger zone");
  expect(document.querySelector("#psarchive").textContent).toBe("Archive project");
  expect(document.querySelector("#psdelete")).toBeNull();
});

describe("project deletion preview", () => {
  const clean = { id: "a", name: "Website", unsaved_files: 0, unique_commits: 0, open_reviews: 0, unchecked: false };
  const initial = {
    project_id: PROJECT.project_id, confirmation: "first", tasks: 4, conversations: 7,
    workspaces: [clean], kept_paths: [PROJECT.path], agents: [], blockers: [],
  };
  const modal = () => document.querySelector(".project-deletion");
  const ok = () => modal()?.querySelector("[data-confirm-ok]");
  const wait = check => vi.waitFor(check, { timeout: 3000 });
  const clickDelete = async (callRpc, preview = true) => {
    actionCapabilities.deletePreview = preview;
    await writeCached(environmentSupportAddress("dev-1"), { deleteProject: true, deletePreview: preview, archive: true });
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    const onDeleted = vi.fn();
    openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc, onDeleted });
    await wait(() => expect(document.querySelector("#psdelete")).toBeTruthy());
    document.querySelector("#psdelete").click();
    return onDeleted;
  };
  const writes = rpc => rpc.mock.calls.filter(([method]) => method === "project.delete");
  const device = (preview, remove) => vi.fn(async (method, params) => {
    if (method === "project.delete_preview") return preview();
    if (method === "project.delete") return remove(params);
    return new Promise(() => {});
  });

  it("opens without delete authority, rechecks after a file changes and requires a fresh press", async () => {
    let answer;
    const blocked = new Promise(resolve => { answer = resolve; });
    let preview = blocked;
    const callRpc = device(() => preview, ({ confirmation }) => {
      if (confirmation === "second") return { deleted: true };
      preview = { ...initial, confirmation: "second", workspaces: [{ ...clean, unsaved_files: 3 }] };
      throw new Error("Project changed since preview");
    });
    const onDeleted = await clickDelete(callRpc);
    await wait(() => expect(callRpc).toHaveBeenCalledWith("project.delete_preview", { project_id: "proj-1" }));
    expect(ok()).toBeFalsy();
    answer(initial);
    await wait(() => expect(ok()?.textContent).toBe("Delete project"));
    expect(modal().textContent).toContain("7 conversations");
    expect(modal().textContent).toContain("4 tasks");
    ok().click();
    await wait(() => expect(ok()?.textContent).toBe("Delete project and lose 3 unsaved files"));
    expect(modal().textContent).toContain("changed");
    expect(writes(callRpc)).toHaveLength(1);
    ok().click();
    await wait(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(writes(callRpc).map(([, params]) => params.confirmation)).toEqual(["first", "second"]);
  });

  it("puts unchecked work ahead of clean work and escapes workspace and agent names", async () => {
    const workspaces = [clean, { ...clean, id: "b", name: "<script>?", unchecked: true }];
    await clickDelete(device(() => ({ ...initial, workspaces, agents: [{ id: "a", name: "<input>" }] })));
    await wait(() => expect(ok()?.textContent).toBe("Delete project and lose unchecked work"));
    expect(modal().textContent).toMatch(/<script>\?[\s\S]*couldn.t check[\s\S]*Website/i);
    expect(modal().textContent).toContain("<input>");
    expect(modal().querySelector("input, script")).toBeNull();
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("explains that a locked workspace will be unlocked, even without changes", async () => {
    const callRpc = device(() => ({ ...initial, workspaces: [{ ...clean, locked: true }] }), () => ({ deleted: true }));
    const onDeleted = await clickDelete(callRpc);
    await wait(() => expect(ok()?.textContent).toBe("Delete project"));
    expect(modal().textContent).toMatch(/Website[\s\S]*Locked[\s\S]*unlock/);
    ok().click();
    await wait(() => expect(onDeleted).toHaveBeenCalledOnce());
  });

  it("names every kind of loss, including commits outside another workspace", async () => {
    const workspaces = [{ ...clean, unsaved_files: 3 }, { ...clean, id: "b", unique_commits: 2 }];
    await clickDelete(device(() => ({ ...initial, workspaces })));
    await wait(() => expect(ok()?.textContent).toBe("Delete project and lose 3 files, 2 commits"));
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("shows kept branches beside the workspace without adding them to losses", async () => {
    const workspaces = [
      { ...clean, kept_commits: [{ branch: "build/<input>", count: 2 }] },
      { ...clean, id: "b", name: "Icons", unsaved_files: 1, kept_commits: [{ branch: "icons", count: 1 }] },
    ];
    await clickDelete(device(() => ({ ...initial, workspaces })));
    await wait(() => expect(ok()?.textContent).toBe("Delete project and lose 1 unsaved file"));
    expect(modal().textContent).toMatch(/Website[\s\S]*2 commits stay on branch build\/<input> in the original repository\./);
    expect(modal().textContent).toMatch(/Icons[\s\S]*1 commit stays on branch icons in the original repository\./);
    expect(modal().querySelector("input")).toBeNull();
    expect(modal().querySelector(".deletion-risk").textContent).not.toContain("Website");
    expect(modal().textContent).not.toContain("Ignored files");
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("warns once for ignored files without calling those workspaces safe or counting the files", async () => {
    const workspaces = [{ ...clean, ignored_files: true }, { ...clean, id: "b", name: "Icons", ignored_files: true }];
    await clickDelete(device(() => ({ ...initial, workspaces })));
    await wait(() => expect(ok()?.textContent).toBe("Delete project"));
    const warning = "Ignored files, such as .env and build output, will also be deleted.";
    expect(modal().textContent.split(warning)).toHaveLength(2);
    expect(modal().textContent).not.toContain("no work to lose");
    expect(modal().textContent).toContain("Website");
    expect(modal().textContent).toContain("Icons");
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("describes commits lost with the checkout even when other local branches contain them", async () => {
    await clickDelete(device(() => ({ ...initial, workspaces: [{ ...clean, unique_commits: 3 }] })));
    await wait(() => expect(ok()?.textContent).toBe("Delete project and lose 3 commits"));
    expect(modal().textContent).toContain("3 commits only in this workspace");
    expect(modal().textContent).not.toContain("no other branch");
    expect(modal().textContent).not.toContain("stash");
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it.each([
    [[{ stashes: 1 }], "1 stash"],
    [[{ stashes: 2 }], "2 stashes"],
    [[{ unsaved_files: 3 }, { unique_commits: 2, stashes: 1 }], "3 files, 2 commits, 1 stash"],
    [[{ stashes: 1 }, { stashes: 2, open_reviews: 1 }], "3 stashes, 1 open review"],
  ])("counts stashes separately from commits for %j", async (losses, label) => {
    const workspaces = losses.map((row, i) => ({ ...clean, id: String(i), name: "Workspace " + i, ...row }));
    await clickDelete(device(() => ({ ...initial, workspaces })));
    await wait(() => expect(ok()).toBeTruthy());
    expect(ok().textContent).toBe("Delete project and lose " + label);
    expect(modal().querySelector(".deletion-risk").textContent).toMatch(/1 stash|2 stashes/);
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("warns about an interrupted creation without blocking deletion", async () => {
    await clickDelete(device(() => ({ ...initial, cancelled_creations: 1 })));
    await wait(() => expect(ok()?.disabled).toBe(false));
    expect(modal().textContent).toContain("Build will cancel 1 interrupted creation.");
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("keeps checking provisioning past three attempts, then enables a fresh press", async () => {
    let reads = 0;
    const message = "Docs is still being created. You can delete the project when it’s ready.";
    const callRpc = device(() => ++reads > 4 ? initial : {
      ...initial, workspaces: [{ ...clean, name: "Docs", provisioning: true, unchecked: true }],
      blockers: [message], confirmation: null, retryable: true,
    });
    await clickDelete(callRpc);
    await wait(() => expect(modal()?.textContent).toContain(message));
    expect(ok()?.disabled).toBe(true);
    expect(modal().querySelector("[data-recheck], .deletion-risk, .deletion-blocked")).toBeNull();
    await vi.waitFor(() => expect(ok()?.disabled).toBe(false), { timeout: 6500 });
    expect(writes(callRpc)).toHaveLength(0);
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  }, 10000);

  it.each(["Wait for the file operation", "Finish the pending merge"])(
    "offers a recheck, never deletion, for %s", async blocker => {
      let preview = { ...initial, blockers: [blocker], confirmation: null };
      const callRpc = device(() => preview);
      await clickDelete(callRpc);
      await wait(() => expect(modal()?.textContent).toContain(blocker));
      expect(ok()).toBeFalsy();
      preview = initial;
      modal().querySelector("[data-recheck]").click();
      await wait(() => expect(ok()).toBeTruthy());
      expect(writes(callRpc)).toHaveLength(0);
      modal().querySelector("[data-confirm-cancel]").click();
      await wait(() => expect(modal()).toBeNull());
    });

  it("rechecks temporary blockers without submitting when they clear", async () => {
    let reads = 0;
    const callRpc = device(() => reads++ ? initial : {
      ...initial, blockers: ["Wait for the file operation"], confirmation: null, retryable: true,
    });
    await clickDelete(callRpc);
    await wait(() => expect(modal()?.textContent).toContain("Wait for the file operation"));
    expect(ok()).toBeFalsy();
    await wait(() => expect(ok()).toBeTruthy());
    expect(writes(callRpc)).toHaveLength(0);
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("explains progress after a partial failure, then retries the exact saved attempt", async () => {
    let preview = initial, rejectDelete;
    const callRpc = device(() => preview, () => {
      if (rejectDelete) return { deleted: true };
      preview = { project_id: "proj-1", phase: "removing_files", active: true };
      return new Promise((resolve, reject) => { rejectDelete = reject; });
    });
    const onDeleted = await clickDelete(callRpc);
    await wait(() => expect(ok()).toBeTruthy());
    ok().click();
    await wait(() => expect(modal()?.textContent).toMatch(/Removing workspace/i));
    preview = { ...preview, phase: "removing_history", active: false };
    rejectDelete(new Error("Storage unavailable"));
    await wait(() => expect(ok()?.textContent).toMatch(/Retry/));
    expect(modal().textContent).toMatch(/workspace files.*removed/i);
    expect(modal().textContent).toContain("Storage unavailable");
    ok().click();
    await wait(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(writes(callRpc)).toEqual([writes(callRpc)[0], writes(callRpc)[0]]);
  });

  it("resumes the recorded deletion on reopening after the project was removed", async () => {
    const params = { project_id: PROJECT.project_id, tasks: "delete", confirm: true, confirmation: "first" };
    const operationId = crypto.randomUUID();
    await writeUiRecord({ deviceId: "dev-1", entityId: PROJECT.project_id, kind: "ui-settings-delete", sub: "project.delete" },
      { params, operationId });
    const callRpc = device(() => ({ project_id: PROJECT.project_id, phase: "removing_files", active: false }), () => ({ deleted: true }));
    const onDeleted = await clickDelete(callRpc);
    await wait(() => expect(ok()?.textContent).toMatch(/Retry/));
    expect(modal().textContent).toMatch(/removed from Build/);
    ok().click();
    await wait(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(writes(callRpc)).toEqual([["project.delete", params, { operationId }]]);
  });

  it("does not send the confirmation to a bridge downgraded since preview", async () => {
    const callRpc = device(() => initial);
    await clickDelete(callRpc);
    await wait(() => expect(ok()).toBeTruthy());
    actionCapabilities.deletePreview = false;
    ok().click();
    await wait(() => expect(modal()?.textContent).toMatch(/Update Build/));
    expect(writes(callRpc)).toHaveLength(0);
    modal().querySelector("[data-confirm-cancel]").click();
    await wait(() => expect(modal()).toBeNull());
  });

  it("names already-known legacy blockers in the danger zone before the first press", async () => {
    await writeCached({ deviceId: "dev-1", kind: "workspaces", entityId: "" }, [
      { project_id: PROJECT.project_id, name: "Website", status: "ready" },
      { project_id: "other", name: "Docs", status: "ready" },
    ]);
    await writeCached(environmentSupportAddress("dev-1"), { deleteProject: true });
    await writeCached(projectSettingsAddress("dev-1", PROJECT.project_id), PROJECT);
    openProjectSettings(PROJECT.project_id, { deviceId: "dev-1", callRpc: vi.fn(() => new Promise(() => {})) });
    await wait(() => expect(document.querySelector(".ps-danger")?.textContent).toContain("Website"));
    expect(document.querySelector(".ps-danger").textContent).not.toContain("Docs");
    expect(document.querySelector("#psdelete").textContent).toBe("Check workspaces…");
  });

  it("names unfinished workspaces before offering any confirmation on an older bridge", async () => {
    const callRpc = vi.fn(async method => method === "workspace.list"
      ? { workspaces: [{ name: "Website", status: "ready" }, { name: "Docs", status: "finished" }] } : new Promise(() => {}));
    await clickDelete(callRpc, false);
    await wait(() => expect(document.querySelector("#pserr")?.textContent).toContain("Website"));
    expect(document.querySelector("#pserr").textContent).not.toContain("Docs");
    expect(confirmAction).not.toHaveBeenCalled();
    expect(writes(callRpc)).toHaveLength(0);
  });
});
