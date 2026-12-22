// @vitest-environment jsdom
// The account fallback used when a coding-agent creation request does not name
// a provider. Visible creation pickers name their displayed provider
// and override it.
//
// The word "headless" stays out of every string a person reads.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { deviceModelsAddress, deviceSettingsAddress } from "../src/core/settingsRecords.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { defaultHarnessOf, defaultHarnessPanelHtml, mountDefaultHarness } from "../src/core/defaultHarness.js";
import { sessionAnswering } from "./deviceSessionFixture.js";
import { renderDeviceSettingsPage } from "./deviceSettingsFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

/** The one bridge this file's device answers through: a test that hands over
 *  a new `call` is that bridge answering differently, not another machine. */
const bridge = { call: null };

// The device page opens its own connection to the machine it is about; here
// that connection answers with whatever the bridge is standing at the time, so a
// test writes one bridge and both the page and the registry read it.
const { openSession } = vi.hoisted(() => ({ openSession: vi.fn() }));
vi.mock("../src/connection.js", () => ({
  chooseDeviceTransport: async () => null,
  syncDeviceRecoveryPresence: () => {},
  // The wake listeners the gate arms and disarms (#60).
  watchForWake: () => {},
  stopWatchingForWake: () => {}, deviceRecoverySnapshot: () => [], onDeviceRecoveryChanged: () => () => {},
  openDeviceSettingsSession: openSession,
  chooseCreationDevice: () => {},
  retireDevice: () => {},
  openDeviceSessions: () => ({ first: Promise.resolve(null), settled: Promise.resolve([]) }),
  syncHome: () => {},
  goOffline: () => {},
  deviceWentAway: () => {},
  connectDevice: async () => null,
  forgetHomeFollow: () => {},
  forgetSecurityStops: () => {},
  forgetRendezvousSockets: () => {},
  securityStopText: () => "",
}));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const panel = () => {
  document.body.innerHTML = defaultHarnessPanelHtml();
  return document.body;
};
const select = () => document.getElementById("defaultharness");
const optionText = (control) => [...control.options].map((option) => option.textContent);
const PROVIDERS = [
  { id: "claude_adk", label: "Claude Code", models: [], efforts: [] },
  { id: "claude", label: "Claude Code TUI", models: [], efforts: [] },
  { id: "codex_app_server", label: "Codex", models: [], efforts: [] },
  { id: "codex", label: "Codex TUI", models: [], efforts: [] },
  { id: "pi", label: "Pi", models: [], efforts: [] },
];
const CATALOG = { default_provider: "claude_adk", providers: PROVIDERS };

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = "";
});

describe("the harness a settings payload names", () => {
  it("takes the bridge's exact answer when the provider catalog contains it", () => {
    expect(defaultHarnessOf({ default_harness: "claude" }, PROVIDERS)).toBe("claude");
    expect(defaultHarnessOf({ default_harness: "pi" }, PROVIDERS)).toBe("pi");
  });

  it.each([
    ["missing", {}],
    ["malformed", { default_harness: 7 }],
    ["unknown", { default_harness: "gemini" }],
  ])("rejects a %s default instead of selecting another provider", (_kind, settings) => {
    expect(() => defaultHarnessOf(settings, PROVIDERS)).toThrow(/default_harness/i);
  });
});

describe("the fallback-agent panel", () => {
  it("wires a cached enabled choice while both refreshes are still pending", async () => {
    await writeCached(deviceSettingsAddress("dev-1"), { default_harness: "claude_adk" });
    await writeCached(deviceModelsAddress("dev-1"), CATALOG);
    const callRpc = vi.fn((method) => method === "settings.set"
      ? Promise.resolve({ default_harness: "pi" })
      : new Promise(() => {}));
    void mountDefaultHarness(panel(), { callRpc, deviceId: "dev-1" });
    await vi.waitFor(() => expect(select().disabled).toBe(false));
    select().value = "pi";
    select().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("settings.set", { default_harness: "pi" }));
    await vi.waitFor(() => expect(document.getElementById("harnesssaved").textContent).toContain("Saved."));
  });
  it("derives its options from the provider catalog, including Pi", async () => {
    const callRpc = vi.fn(async (method) => {
      if (method === "settings.get") return { default_harness: "pi" };
      if (method === "models.list") return CATALOG;
      return {};
    });
    const host = panel();
    await mountDefaultHarness(host, { callRpc });


    expect(callRpc).toHaveBeenCalledWith("settings.get");
    expect(callRpc).toHaveBeenCalledWith("models.list");
    expect(host.querySelectorAll("select")).toHaveLength(1);
    expect(select().value).toBe("pi");
    expect(optionText(select())).toEqual(["Claude Code", "Claude Code TUI", "Codex", "Codex TUI", "Pi"]);
    // Not one visible word about how any of them is carried.
    expect(host.textContent).not.toMatch(/headless/i);
    expect(host.textContent).not.toMatch(/carrier/i);
  });

  it("explains exactly when the fallback applies and when pickers override it", async () => {
    const host = panel();
    await mountDefaultHarness(host, {
      callRpc: vi.fn(async (method) =>
        method === "settings.get" ? { default_harness: "claude_adk" } : CATALOG,
      ),
    });


    expect(host.textContent).toContain(
      "This device fallback is used only when a coding-agent creation request does not name a provider.",
    );
    expect(host.textContent).toContain(
      "Creation pickers send the displayed provider and override this fallback.",
    );
    expect(host.textContent).not.toMatch(/branch|every new/i);
  });

  it("persists Pi on the bridge and repaints from what it answers", async () => {
    const callRpc = vi.fn(async (method) => {
      if (method === "settings.get") return { default_harness: "claude_adk" };
      if (method === "models.list") return CATALOG;
      return { default_harness: "pi" };
    });
    await mountDefaultHarness(panel(), { callRpc });


    select().value = "pi";
    select().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(document.getElementById("harnesssaved").textContent).toContain("Saved."));

    expect(callRpc).toHaveBeenCalledWith("settings.set", { default_harness: "pi" });
    expect(select().value).toBe("pi");
    expect(select().disabled).toBe(false);
    expect(document.getElementById("harnesssaved").textContent).toContain("Saved");
    expect(document.getElementById("harnesssaved").textContent).toBe(
      "Saved. This fallback applies when a coding-agent creation request does not name a provider.",
    );
  });

  it.each([
    ["missing", {}],
    ["malformed", { default_harness: { id: "pi" } }],
    ["unknown", { default_harness: "gemini" }],
  ])("shows a Settings error for a %s bridge default", async (_kind, settings) => {
    const callRpc = vi.fn(async (method) => (method === "settings.get" ? settings : CATALOG));
    await mountDefaultHarness(panel(), { callRpc });


    expect(document.getElementById("harnesserr").textContent).toMatch(/default_harness/i);
    expect(select().options).toHaveLength(0);
    expect(select().value).toBe("");
    expect(select().disabled).toBe(true);
  });

  it.each([
    ["missing providers", {}],
    ["null providers", { providers: null }],
    ["empty providers", { providers: [] }],
  ])("shows a Settings error for a catalog with %s", async (_kind, models) => {
    const callRpc = vi.fn(async (method) =>
      method === "settings.get" ? { default_harness: "pi" } : models,
    );
    await mountDefaultHarness(panel(), { callRpc });


    expect(document.getElementById("harnesserr").textContent).toMatch(/models\.list\.providers/i);
    expect(select().options).toHaveLength(0);
    expect(select().value).toBe("");
    expect(select().disabled).toBe(true);
  });

  it.each([
    ["missing", {}],
    ["malformed", { default_harness: 7 }],
    ["unknown", { default_harness: "gemini" }],
  ])("rejects a %s settings.set response and restores the confirmed value", async (_kind, response) => {
    let settingsReads = 0;
    const callRpc = vi.fn(async (method) => {
      if (method === "models.list") return CATALOG;
      if (method === "settings.get") {
        settingsReads += 1;
        return { default_harness: "claude_adk" };
      }
      return response;
    });
    await mountDefaultHarness(panel(), { callRpc });

    select().value = "pi";
    select().dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(document.getElementById("harnesserr").textContent).toMatch(/default_harness/i));

    expect(document.getElementById("harnesserr").textContent).toMatch(/default_harness/i);
    expect(document.getElementById("harnesssaved").textContent).toBe("");
    expect(settingsReads).toBe(2);
    expect(select().value).toBe("claude_adk");
    expect(select().disabled).toBe(false);
  });

  it("names a refused save and puts the control back on what the bridge holds", async () => {
    const callRpc = vi.fn(async (method) => {
      if (method === "settings.get") return { default_harness: "claude_adk" };
      if (method === "models.list") return CATALOG;
      throw new Error("cannot write the config file");
    });
    await mountDefaultHarness(panel(), { callRpc });


    select().value = "claude";
    select().dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(document.getElementById("harnesserr").textContent).toContain("cannot write the config file"));

    expect(document.getElementById("harnesserr").textContent).toContain("cannot write the config file");
    expect(select().value).toBe("claude_adk");
    expect(select().disabled).toBe(false);
  });

  it("shows both failures when a refused save cannot reload the bridge setting", async () => {
    let settingsReads = 0;
    const callRpc = vi.fn(async (method) => {
      if (method === "models.list") return CATALOG;
      if (method === "settings.get" && settingsReads++ === 0) return { default_harness: "claude_adk" };
      if (method === "settings.get") throw new Error("device went offline");
      throw new Error("cannot write the config file");
    });
    await mountDefaultHarness(panel(), { callRpc });

    select().value = "pi";
    select().dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(document.getElementById("harnesserr").textContent).toContain("device went offline"));

    expect(document.getElementById("harnesserr").textContent).toContain("cannot write the config file");
    expect(document.getElementById("harnesserr").textContent).toContain("device went offline");
    expect(select().options).toHaveLength(5);
    expect(select().value).toBe("claude_adk");
    expect(select().disabled).toBe(false);
  });

  it("says the bridge is unreachable instead of offering a choice it cannot keep", async () => {
    const callRpc = vi.fn(async (method) => {
      if (method === "models.list") return CATALOG;
      throw new Error("device offline");
    });
    await mountDefaultHarness(panel(), { callRpc });


    expect(document.getElementById("harnesserr").textContent).toContain("device offline");
    expect(select().options).toHaveLength(0);
    expect(select().value).toBe("");
    expect(select().disabled).toBe(true);
  });
});

// The account fallback lives in Settings beside the other agent preferences.
// Every panel the bridge owns lives on the page of the machine that bridge
// runs on, read and written over that page's own connection.
describe("the device's settings page", () => {
  const renderWith = (call) => renderDeviceSettingsPage(call, openSession);

  // Each of these re-imports the whole app shell (vi.resetModules), and that
  // transform alone can outrun the default deadline on a loaded machine.
  const SLOW_IMPORT_MS = 30000;

  it("carries the agent panels and asks that machine's bridge what it holds", async () => {
    await renderWith(async (method) => {
      if (method === "project.list") return { projects: [] };
      if (method === "settings.get") return {
        projects_dir: "/p",
        default_harness: "claude",
        agent_modes: { claude: "tui", codex: "headless" },
      };
      if (method === "models.list") return CATALOG;
      return {};
    });

    expect(document.getElementById("defaultharness").value).toBe("claude");
    expect(document.getElementById("agentmode-claude").value).toBe("tui");
    expect(document.getElementById("agentmode-codex").value).toBe("headless");
  }, SLOW_IMPORT_MS);

  it("exposes every provider the machine offers as its fallback", async () => {
    await renderWith(async (method) => {
      if (method === "project.list") return { projects: [] };
      if (method === "settings.get") return { projects_dir: "/p", default_harness: "claude_adk" };
      if (method === "models.list") return CATALOG;
      return {};
    });

    expect([...document.getElementById("defaultharness").options].map((option) => option.textContent)).toEqual([
      "Claude Code",
      "Claude Code TUI",
      "Codex",
      "Codex TUI",
      "Pi",
    ]);
  }, SLOW_IMPORT_MS);

  it("puts the fallback agent beside the machine's other agent preferences", async () => {
    await renderWith(async (method) => {
      if (method === "project.list") return { projects: [] };
      if (method === "settings.get") return { projects_dir: "/p", default_harness: "claude_adk" };
      if (method === "models.list") return CATALOG;
      return {};
    });

    const headings = [...document.querySelectorAll("#root .panel h3")].map((h) => h.textContent);
    const at = (word) => headings.findIndex((heading) => heading.includes(word));
    expect(at("Device label")).toBe(0);
    expect(at("Connection transport")).toBe(1);
    // The existing projects panel links to account-wide environment settings;
    // the bridge's projects-folder preference remains the next panel.
    expect(at("Environments")).toBe(2);
    expect(at("Projects folder")).toBe(at("Environments") + 1);
    expect(document.querySelector("[data-device-projects] h3 a")?.getAttribute("href")).toBe("#/account/environments");
    expect(at("Bridge updates")).toBe(at("Projects folder") + 1);
    expect(at("Agent modes")).toBe(at("Bridge updates") + 1);
    expect(at("Fallback agent")).toBe(at("Agent modes") + 1);
    // The project agent is this machine's too, and it is the fallback's
    // neighbour: both say what an agent nobody configured starts on.
    expect(at("Project agent")).toBe(at("Fallback agent") + 1);
    // Which models fill which roles is the last of the agent panels: it is
    // about agents nobody has made yet, where the three above it are about
    // what an agent nobody configured falls back to.
    expect(at("Models and roles")).toBe(at("Project agent") + 1);
    expect(at("Work isolation")).toBe(at("Models and roles") + 1);
    expect(at("Diff triage")).toBe(-1);
  }, SLOW_IMPORT_MS);

  it("asks this machine what its project agents start on", async () => {
    await renderWith(async (method) => {
      if (method === "project.list") return { projects: [] };
      if (method === "settings.get") {
        return {
          projects_dir: "/p",
          default_harness: "claude_adk",
          project_agent: { provider: "codex" },
        };
      }
      if (method === "models.list") return CATALOG;
      return {};
    });

    expect(document.getElementById("projectagentharness").value).toBe("codex");
  }, SLOW_IMPORT_MS);
});

// The account page keeps what is spent creating work rather than what a bridge
// holds: the defaults a new task starts with, read from the creation device's
// own catalog.
describe("the account page's creation defaults", () => {
  it("paints its cached device catalog while models.list has no answer", async () => {
    vi.resetModules();
    document.body.innerHTML = bodyHtml;
    globalThis.fetch = vi.fn(async () => { throw new Error("no network in tests"); });
    const { App } = await import("../src/app.js");
    const { adoptBridgeSelection, adoptDeviceSession } = await import("../src/core/deviceContexts.js");
    const { mountAppSettingsCategory } = await import("./appSettingsMount.js");
    const { DEVICES_ADDRESS, writeCached } = await import("../src/core/localCache.js");
    const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
    App.devices = [{ id: "dev-1", name: "Laptop", status: "online", fingerprint: "dev-1-fingerprint" }];
    await writeCached(DEVICES_ADDRESS, App.devices);
    await writeCached(deviceModelsAddress("dev-1"), CATALOG);
    App.selectedDeviceId = "dev-1";
    bridge.call = vi.fn(() => new Promise(() => {}));
    adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null); // landed and greeted

    await mountAppSettingsCategory(App, "new-work");
    await vi.waitFor(() => expect([...document.querySelector("#defprovider").options].map((option) => option.value)).toEqual(["claude_adk", "codex"]));
    await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("models.list"));
  }, 30000);

  it("offers the agent defaults two agents, not every default harness", async () => {
    vi.resetModules();
    document.body.innerHTML = bodyHtml;
    // The devices panel talks HTTP, not the bridge. Nothing here is about it,
    // and a real request from jsdom hangs until the test's own deadline.
    globalThis.fetch = vi.fn(async () => {
      throw new Error("no network in tests");
    });
    const { App } = await import("../src/app.js");
    const { adoptBridgeSelection, adoptDeviceSession } = await import("../src/core/deviceContexts.js");
    const { mountAppSettingsCategory } = await import("./appSettingsMount.js");
    bridge.call = vi.fn(async (method) => (method === "models.list" ? CATALOG : {}));
    const { DEVICES_ADDRESS, writeCached } = await import("../src/core/localCache.js");
    App.devices = [{ id: "dev-1", name: "Laptop", status: "online", fingerprint: "dev-1-fingerprint" }];
    await writeCached(DEVICES_ADDRESS, App.devices);
    App.selectedDeviceId = "dev-1";
    adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null); // landed and greeted

    await mountAppSettingsCategory(App, "new-work");
    await vi.waitFor(() => expect([...document.getElementById("defprovider").options].map((option) => option.value)).toEqual(["claude_adk", "codex"]));

    const defaults = document.getElementById("defprovider");
    expect([...defaults.options].map((option) => option.value)).toEqual(["claude_adk", "codex"]);
    expect([...defaults.options].map((option) => option.textContent)).toEqual(["Claude Code", "Codex"]);
    // Nothing a bridge owns is on this page any more, and what is left says
    // whose defaults they are.
    expect(document.getElementById("defaultharness")).toBeNull();
    expect(document.getElementById("agentmode-claude")).toBeNull();
    expect(document.querySelector("#root").textContent).toContain("Browser agent defaults");
  }, 30000);
});
