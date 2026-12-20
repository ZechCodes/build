/** @vitest-environment jsdom */
// Installing Rift from Work isolation (#179): what each bridge answer says,
// and that a click changes nothing beyond the device and step it named.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import offered from "../../fixtures/api/v1/bridge.rift_install_status.json";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { confirmAction } = vi.hoisted(() => ({ confirmAction: vi.fn() }));
vi.mock("../src/core/confirm.js", () => ({ confirmAction }));

const { mountRiftInstall, riftInstallHtml, riftInstallView } = await import("../src/core/riftInstall.js");
const { wipeCache, readCached, writeCached } = await import("../src/core/localCache.js");
const { deviceSettingsAddress } = await import("../src/core/settingsRecords.js");
const { greetBridge } = await import("../src/core/changeEvents.js");
const { capabilitiesOf } = await import("../src/core/bridgeApi/v1/index.js");

const LOCKED = { isolation: "worktree", isolation_available: { rift: false, reason: "Rift CLI was not found" } };
const READY = { isolation: "worktree", isolation_available: { rift: true, reason: null } };
const OFFER = offered.result;
const LAYOUT = "Rift requires the project to be a standalone Git repository, not a linked worktree";
const LAYOUT_LOCKED = { isolation: "worktree", isolation_available: { rift: false, reason: LAYOUT } };
const at = (state, more = {}) => ({ ...OFFER, action: null, state, ...more });
const view = (status, settings = LOCKED, more = {}) => riftInstallView({ status, settings, ...more });

describe("what each answer says", () => {
  it("offers the install and leaves copy-on-write unverified", () => {
    const { message, action } = view(OFFER);
    expect(message).toBe("Copy-on-write support will be checked when Build creates a checkout.");
    expect(action).toEqual({ kind: "install", label: "Install Rift…" });
  });

  it("gives a known blocker its reason, a next step and no button", () => {
    const { message, detail, action } = view(at("idle", { reason: "Rift needs APFS" }));
    expect(message).toBe("Rift needs APFS.");
    expect(detail).toBe("Git worktree keeps working on this device.");
    expect(action).toBe(null);
  });

  it("names the release while it downloads", () => {
    expect(view(at("downloading")).message).toBe("Downloading Rift 0.0.13…");
    for (const state of ["downloading", "verifying", "installing", "checking"]) {
      expect(view(at(state)).action).toBe(null);
    }
  });

  it("says nothing was installed after a failure, and offers the install again", () => {
    const failed = view(at("failed", { action: "install", error: "The download did not match its checksum" }));
    expect(failed.message).toBe("Rift was not installed.");
    expect(failed.detail).toBe("The download did not match its checksum.");
    expect(failed.action).toEqual({ kind: "install", label: "Try again…" });
  });

  it("separates a failed check from a failed settings refresh", () => {
    const check = view(at("check_failed", { action: "check", error: "Rift did not answer" }));
    const refresh = view(at("refresh_failed", { action: "check", error: "busy" }));
    expect(check.message).toBe("Rift is installed. Build couldn’t verify it.");
    expect(refresh.message).toBe("Rift is installed and verified. Build couldn’t refresh these settings.");
    for (const shown of [check, refresh]) expect(shown.action).toEqual({ kind: "check", label: "Check again" });
  });

  it("only re-reads settings when the bridge finished and this page is behind", () => {
    const behind = view(at("installed"), LOCKED, { refresh: "failed" });
    expect(behind.message).toBe("Rift is installed and verified. Build couldn’t refresh these settings.");
    expect(behind.action).toEqual({ kind: "refresh", label: "Check again" });
    expect(view(at("installed"), LOCKED, { refresh: "reading" }).action).toBe(null);
  });

  it("gives the published reason, and no retry, when fresh settings still lock Rift", () => {
    const shown = view(at("installed", { project_reason: LAYOUT }), LAYOUT_LOCKED, { refresh: "read" });
    expect(shown).toEqual({ message: "Rift 0.0.13 is installed, but it isn’t available here.", detail: `${LAYOUT}.`, action: null });
  });

  it("says before installing that the project rules Rift out too", () => {
    const blocked = { ...OFFER, project_reason: LAYOUT };
    for (const [status, more] of [[blocked, {}], [blocked, { removed: true }], [{ ...blocked, state: "failed", error: "x" }, {}]]) {
      const shown = view(status, LAYOUT_LOCKED, more);
      expect(shown.detail).toContain(LAYOUT);
      expect(shown.action.kind).toBe("install");
    }
    expect(view(blocked, LAYOUT_LOCKED).message).toBe("Installing Rift won’t make it available here yet.");
  });

  it("blames the project, not an installed Rift, when nobody has checked that Rift", () => {
    const placed = view(at("idle", { action: "check", project_reason: LAYOUT }), LAYOUT_LOCKED);
    expect(placed).toEqual({ message: "Rift is installed, but it isn’t available here.", detail: `${LAYOUT}.`, action: null });
    const own = view(at("idle", { reason: "Rift is already installed at /usr/bin/rift", project_reason: LAYOUT }), LAYOUT_LOCKED);
    expect(own.message).toBe(`${LAYOUT}.`);
    expect(own.action).toBe(null);
  });

  it("stays silent where Rift already works, and reports an install it watched", () => {
    expect(view(OFFER, READY)).toBe(null);
    expect(view(at("installed"), READY)).toBe(null);
    const done = view(at("installed"), READY, { watched: true });
    expect(done.message).toBe("Rift 0.0.13 is installed. Your work isolation setting has not changed.");
    expect(done.detail).toContain("will be checked when Build creates a checkout");
  });
});

it("reads the feature from the greeting, off for older bridges", () => {
  const greeting = (capabilities) => ({ api_version: "3.57.0", capabilities });
  expect(capabilitiesOf(greeting(["rift.install"])).rift.install).toBe(true);
  expect(capabilitiesOf(greeting([])).rift.install).toBe(false);
});

describe("the mounted control", () => {
  let bridge, calls, mounted;
  const message = () => document.querySelector("[data-rift=message]").textContent;
  const button = () => document.querySelector("[data-rift=action]");
  const installs = () => calls.filter(([method]) => method === "bridge.install_rift").map(([, params]) => params);
  const mount = async (more = {}) => {
    document.body.innerHTML = riftInstallHtml();
    mounted = mountRiftInstall(document.body, {
      deviceId: "dev-1", deviceName: () => "Studio Mac", supported: () => true, pollMs: 1,
      callRpc: async (method, params) => {
        calls.push([method, params]);
        return bridge[method](params);
      },
      ...more,
    });
    await mounted.ready;
  };
  const click = async () => {
    await vi.waitFor(() => expect(button().hidden || button().disabled).toBe(false));
    button().click();
  };

  beforeEach(async () => {
    await wipeCache();
    confirmAction.mockReset().mockResolvedValue(true);
    calls = [];
    await writeCached(deviceSettingsAddress("dev-1"), LOCKED);
    bridge = {
      "bridge.rift_install_status": () => OFFER,
      "bridge.install_rift": () => at("downloading"),
      "settings.get": () => READY,
    };
  });
  afterEach(() => mounted?.dispose());

  it("asks nothing of a bridge that cannot install", async () => {
    await mount({ supported: () => false });
    expect(calls).toEqual([]);
    expect(document.querySelector("[data-rift=panel]").hidden).toBe(true);
  });

  it("starts when the device greets after the page opened, and only for that device", async () => {
    let supported = false;
    await mount({ supported: () => supported });
    supported = true;
    const hello = async () => ({ api_version: "3.57.0", capabilities: ["rift.install"] });
    await greetBridge(hello, { deviceId: "dev-2" });
    expect(calls).toEqual([]);
    await greetBridge(hello, { deviceId: "dev-1" });
    await vi.waitFor(() => expect(button().textContent).toBe("Install Rift…"));
    await greetBridge(hello, { deviceId: "dev-1" });
    expect(calls.map(([method]) => method)).toEqual(["bridge.rift_install_status"]);
  });

  it("names the device and the current user before anything changes, and Cancel does nothing", async () => {
    confirmAction.mockResolvedValue(false);
    await mount();
    await click();
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    const [asked] = confirmAction.mock.calls[0];
    expect(asked.title).toBe("Install Rift 0.0.13 on Studio Mac?");
    expect(JSON.stringify(asked)).toContain("current user");
    expect(installs()).toEqual([]);
  });

  it("installs once for a double click, follows progress and refreshes the settings", async () => {
    const states = ["verifying", "installing", "checking", "installed"];
    await mount();
    bridge["bridge.rift_install_status"] = () => at(states.length > 1 ? states.shift() : states[0]);
    await click();
    button().click();
    await vi.waitFor(() => expect(message()).toContain("is installed. Your work isolation setting has not changed."));
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(installs()).toEqual([{ device_id: "dev-1", version: "0.0.13", action: "install" }]);
    expect((await readCached(deviceSettingsAddress("dev-1"))).value).toEqual(READY);
    expect(calls.some(([method]) => method === "settings.set")).toBe(false);
  });

  it("resumes an attempt another page started", async () => {
    const states = ["installing", "installed"];
    bridge["bridge.rift_install_status"] = () => at(states.length > 1 ? states.shift() : states[0]);
    await mount();
    await vi.waitFor(() => expect(message()).toContain("is installed"));
    expect(installs()).toEqual([]);
  });

  it("checks an installed Rift again on the same device without confirming or installing", async () => {
    bridge["bridge.rift_install_status"] = () => at("check_failed", { action: "check", error: "no answer" });
    bridge["bridge.install_rift"] = () => at("installed");
    await mount();
    await click();
    await vi.waitFor(() => expect(message()).toContain("is installed. Your"));
    expect(confirmAction).not.toHaveBeenCalled();
    expect(installs()).toEqual([{ device_id: "dev-1", version: "0.0.13", action: "check" }]);
  });

  it("says Rift has gone when a refused check finds no file, and confirms a new install", async () => {
    bridge["bridge.rift_install_status"] = () => at("check_failed", { action: "check", error: "no answer" });
    bridge["settings.get"] = () => LOCKED;
    await mount();
    const states = [at("checking"), OFFER];
    bridge["bridge.rift_install_status"] = () => (states.length > 1 ? states.shift() : states[0]);
    bridge["bridge.install_rift"] = () => { throw new Error("Rift on this device has changed"); };
    await click();
    await vi.waitFor(() => expect(message()).toBe("Rift is no longer installed on this device."));
    expect(calls.filter(([method]) => method === "settings.get")).toHaveLength(1);
    expect(document.querySelector("[data-rift=error]").textContent).toBe("");
    expect(button().textContent).toBe("Install Rift…");

    confirmAction.mockResolvedValue(false);
    await click();
    await vi.waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
    expect(installs().map(({ action }) => action)).toEqual(["check"]);
    expect(message()).toBe("Rift is no longer installed on this device.");
  });

  it("explains a blocker instead of offering the install when Rift has gone", () => {
    const shown = view(at("idle", { reason: "Rift needs APFS" }), LOCKED, { removed: true });
    expect(shown).toEqual({ message: "Rift is no longer installed on this device.", detail: "Rift needs APFS.", action: null });
  });

  it("retries only the settings read when that is what failed", async () => {
    let refused = true;
    bridge["bridge.install_rift"] = () => at("installed");
    bridge["settings.get"] = () => { if (refused) throw new Error("offline"); return READY; };
    await mount();
    await click();
    await vi.waitFor(() => expect(message()).toContain("couldn’t refresh these settings"));
    refused = false;
    await click();
    await vi.waitFor(() => expect(message()).toContain("is installed. Your"));
    expect(installs()).toHaveLength(1);
  });

  it("shows a project's own reason once the settings read succeeds, and asks for no retry", async () => {
    bridge["bridge.rift_install_status"] = () => ({ ...OFFER, project_reason: LAYOUT });
    bridge["bridge.install_rift"] = () => at("installed", { project_reason: LAYOUT });
    bridge["settings.get"] = () => LAYOUT_LOCKED;
    await mount();
    await click();
    await vi.waitFor(() => expect(message()).toBe("Rift 0.0.13 is installed, but it isn’t available here."));
    expect(JSON.stringify(confirmAction.mock.calls[0][0])).toContain(LAYOUT);
    expect(document.querySelector("[data-rift=detail]").textContent).toBe(`${LAYOUT}.`);
    expect(button().hidden).toBe(true);
    expect(calls.filter(([method]) => method === "settings.get")).toHaveLength(1);
  });

  it("reads the settings before explaining an install that finished before the page opened", async () => {
    bridge["bridge.rift_install_status"] = () => at("installed", { project_reason: LAYOUT });
    bridge["settings.get"] = () => LAYOUT_LOCKED;
    await mount();
    expect(message()).toBe("Rift 0.0.13 is installed, but it isn’t available here.");
    expect(button().hidden).toBe(true);
  });

  it("reads them too when this page holds no settings yet", async () => {
    await wipeCache();
    bridge["bridge.rift_install_status"] = () => at("installed", { project_reason: LAYOUT });
    bridge["settings.get"] = () => LAYOUT_LOCKED;
    await mount();
    expect(message()).toBe("Rift 0.0.13 is installed, but it isn’t available here.");
  });

  it("gives the reason when another read locks Rift after this page saw it ready", async () => {
    await writeCached(deviceSettingsAddress("dev-1"), READY);
    bridge["bridge.rift_install_status"] = () => at("installed", { project_reason: LAYOUT });
    await mount();
    expect(calls.map(([method]) => method)).toEqual(["bridge.rift_install_status"]);
    expect(document.querySelector("[data-rift=panel]").hidden).toBe(true);

    await writeCached(deviceSettingsAddress("dev-1"), LAYOUT_LOCKED);
    await vi.waitFor(() => expect(message()).toBe("Rift 0.0.13 is installed, but it isn’t available here."));
    expect(document.querySelector("[data-rift=detail]").textContent).toBe(`${LAYOUT}.`);
    expect(button().hidden).toBe(true);
  });

  it("never gives an old cached reason as the answer while its own read is still to come", async () => {
    const said = [];
    bridge["bridge.rift_install_status"] = () => at("installed");
    const mounting = mount();
    new MutationObserver(() => said.push(message()))
      .observe(document.querySelector("[data-rift=message]"), { childList: true });
    await mounting;
    expect(said).toContain("Refreshing these settings…");
    expect(said.join()).not.toContain("isn’t available here");
  });

  it("drops a lost reply's error once the device shows the install went ahead", async () => {
    const states = ["installing", "installed"];
    await mount();
    bridge["bridge.rift_install_status"] = () => at(states.length > 1 ? states.shift() : states[0]);
    bridge["bridge.install_rift"] = () => { throw new Error("The connection was lost"); };
    await click();
    await vi.waitFor(() => expect(message()).toContain("is installed. Your"));
    expect(document.querySelector("[data-rift=error]").textContent).toBe("");
  });

  it("shows a refusal in the bridge's words and what the device says now", async () => {
    await mount();
    bridge["bridge.install_rift"] = () => { throw new Error("The install was confirmed for another device"); };
    await click();
    await vi.waitFor(() => expect(document.querySelector("[data-rift=error]").textContent).toContain("another device"));
    expect(button().textContent).toBe("Install Rift…");
  });

  it("offers to look again when progress cannot be read", async () => {
    await mount();
    bridge["bridge.rift_install_status"] = () => { throw new Error("gone"); };
    await click();
    await vi.waitFor(() => expect(document.querySelector("[data-rift=error]").textContent).toContain("gone"));
    bridge["bridge.rift_install_status"] = () => at("failed", { action: "install", error: "x" });
    await click();
    await vi.waitFor(() => expect(message()).toBe("Rift was not installed."));
    expect(installs()).toHaveLength(1);
  });

  it("sends nothing when the device page closes over an open confirmation", async () => {
    let answer, signal;
    confirmAction.mockImplementation((_asked, options) => {
      signal = options.signal;
      return new Promise((resolve) => { answer = resolve; });
    });
    await mount();
    await click();
    document.body.innerHTML = "";
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(installs()).toEqual([]);
  });
});
