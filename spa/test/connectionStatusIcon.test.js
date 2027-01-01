// @vitest-environment jsdom
// The connection icon at the foot of the conversation rail: a ring that says
// how many machines are connected, and turns yellow while one of them is being
// reconnected to.
//
// It replaces the toasts that used to stack in the corner, so it says the same
// things they did — and one they did not: it shows from the first attempt,
// where they waited for one to have failed first.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const channel = vi.hoisted(() => ({ current: "dev" }));
vi.mock("../src/config.js", async (original) => ({
  ...await original(),
  get BUILD_CHANNEL() { return channel.current; },
  voiceProofBrowser: () => false,
}));

const sync = vi.hoisted(() => ({ active: false, listener: null, unsubscribe: vi.fn() }));
vi.mock("../src/core/cacheSync.js", () => ({
  subscribeConnectionSync: (listener) => {
    sync.listener = listener;
    listener(sync.active);
    return () => { sync.listener = null; sync.unsubscribe(); };
  },
}));

const recovery = vi.hoisted(() => ({ states: [], listener: null }));
const contexts = vi.hoisted(() => ({ live: [], listener: null, paths: new Map(), restoring: new Set() }));

vi.mock("../src/connection.js", () => ({
  chooseDeviceTransport: async () => null,
  deviceRecoverySnapshot: () => recovery.states,
  onDeviceRecoveryChanged: (listener) => {
    recovery.listener = listener;
    return () => { recovery.listener = null; };
  },
  forgetHomeFollow: () => {}, forgetRendezvousSockets: () => {}, forgetSecurityStops: () => {},
  connectDevice: async () => null, deviceWentAway: () => {},
  openDeviceSessions: () => ({ first: Promise.resolve(null), settled: Promise.resolve([]) }),
  syncDeviceRecoveryPresence: () => {},
  // The wake listeners the gate arms and disarms (#60).
  watchForWake: () => {},
  stopWatchingForWake: () => {}, syncHome: () => {},
  openDeviceSettingsSession: async () => ({}), retireDevice: () => {},
  securityStopText: () => "", chooseCreationDevice: () => {},
}));

vi.mock("../src/core/deviceContexts.js", () => ({
  openedContext: (deviceId) => ({ session: contexts.sessions.get(deviceId) }),
  liveContexts: () => contexts.live.map((deviceId) => ({
    deviceId,
    session: contexts.sessions.get(deviceId),
    // The peer link is what measured the path this machine is carrying on.
    peerLink: contexts.paths.has(deviceId) || contexts.restoring.has(deviceId)
      ? { transportPath: () => contexts.paths.get(deviceId) || null, restoring: () => contexts.restoring.has(deviceId) }
      : null,
  })),
  onDeviceStateChanged: (listener) => {
    contexts.listener = listener;
    return () => { contexts.listener = null; };
  },
  resetDeviceContexts: () => {},
}));

const { App } = await import("../src/app.js");
const { rememberBridgeUpdateStatus } = await import("../src/core/bridgeUpdates.js");
const { mountConnectionStatus, unmountConnectionStatus } = await import("../src/connectionStatus.js");

const host = () => document.getElementById("connection-status");
/** The ring itself: the button the state is drawn on and the menu hangs off. */
const icon = () => host().querySelector(".connection-status");
const menu = () => host().querySelector(".connection-menu");
const rows = () => [...menu().querySelectorAll(".mi")].map((row) => ({
  name: row.querySelector(".mt").textContent,
  status: row.querySelector(".md").textContent,
}));
const centre = () => host().querySelector(".connection-centre");
const announcement = () => document.getElementById("connection-announcement");

/** The supervisor says something new, and the icon hears it. */
const recoveryMoved = (states) => {
  recovery.states = states;
  recovery.listener();
};

beforeEach(() => {
  channel.current = "dev";
  sync.active = false;
  sync.unsubscribe.mockClear();
  vi.useFakeTimers();
  // Fake timers cannot drive fake IndexedDB's transaction callbacks. This
  // icon suite exercises the cache-unavailable fallback; cache wiring has its
  // own real-timer IndexedDB test.
  globalThis.indexedDB = undefined;
  document.body.innerHTML = `<div id="connection-status" hidden></div>
    <div id="connection-announcement" aria-live="polite"></div>`;
  App.devices = [{ id: "a", name: "Studio" }, { id: "b", name: "Laptop" }];
  contexts.live = ["a", "b"];
  contexts.paths = new Map();
  contexts.sessions = new Map();
  contexts.restoring = new Set();
  recovery.states = [];
});

afterEach(() => {
  unmountConnectionStatus();
  vi.useRealTimers();
});

describe("every machine connected", () => {
  it("is a green ring with the number of machines in it", () => {
    mountConnectionStatus();

    expect(icon().dataset.state).toBe("connected");
    expect(icon().classList.contains("is-connected")).toBe(true);
    expect(centre().textContent).toBe("2");
    expect(host().hidden).toBe(false);
    expect(icon().getAttribute("aria-label")).toBe("Connected to 2 devices");
    expect(icon().getAttribute("title")).toBe("Connected to 2 devices");
  });

  it("counts only the machines holding a session", () => {
    contexts.live = ["a"];
    mountConnectionStatus();

    expect(centre().textContent).toBe("1");
    expect(icon().getAttribute("aria-label")).toBe("Connected to 1 device");
  });

  it("stands for an account with no machines, whose menu still opens App settings", () => {
    App.devices = [];
    contexts.live = [];
    mountConnectionStatus();

    expect(host().hidden).toBe(false);
    expect(centre().textContent).toBe("0");
  });
});

describe("a machine being reconnected to", () => {
  it("turns the ring yellow and radiates from the first attempt, before any has failed", () => {
    mountConnectionStatus();
    recoveryMoved([{ deviceId: "a", status: "attempting", failedAttempts: 0, nextAttemptAt: null }]);

    expect(icon().dataset.state).toBe("attempting");
    expect(icon().classList.contains("is-attempting")).toBe(true);
    expect(icon().classList.contains("is-connected")).toBe(false);
    expect(icon().querySelector(".connection-radiate")).not.toBeNull();
    expect(centre().textContent).toBe("");
    expect(icon().getAttribute("aria-label")).toBe("Reconnecting to Studio");
  });

  it("counts the seconds down to the next attempt, a second at a time", () => {
    mountConnectionStatus();
    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 3000 }]);

    expect(icon().dataset.state).toBe("waiting");
    expect(icon().classList.contains("is-waiting")).toBe(true);
    expect(centre().textContent).toBe("3");
    expect(icon().getAttribute("aria-label")).toBe("Reconnecting to Studio in 3 seconds");

    vi.advanceTimersByTime(1000);
    expect(centre().textContent).toBe("2");
    vi.advanceTimersByTime(2000);
    expect(centre().textContent).toBe("0");
  });

  it("goes back to the count when the machine comes back", () => {
    mountConnectionStatus();
    recoveryMoved([{ deviceId: "a", status: "attempting", failedAttempts: 1, nextAttemptAt: null }]);
    recoveryMoved([]);

    expect(icon().dataset.state).toBe("connected");
    expect(centre().textContent).toBe("2");
  });

  it("stops counting once nothing is waiting", () => {
    mountConnectionStatus();
    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 3000 }]);
    recoveryMoved([]);

    expect(vi.getTimerCount()).toBe(0);
  });

  // #123: before this, a machine stuck restarting its path against a bridge
  // that had restarted showed a green ring for as long as it stayed stuck.
  it("radiates while a connected machine's path is being restored in place", () => {
    mountConnectionStatus();
    contexts.restoring = new Set(["a"]);
    contexts.listener();

    expect(icon().dataset.state).toBe("attempting");
    expect(icon().getAttribute("aria-label")).toBe("Reconnecting to Studio");

    contexts.restoring = new Set();
    contexts.listener();
    expect(icon().dataset.state).toBe("connected");
    expect(centre().textContent).toBe("2");
  });

  it("hears the device list move as well as the supervisor", () => {
    mountConnectionStatus();
    contexts.live = ["a"];
    contexts.listener();

    expect(centre().textContent).toBe("1");
  });
});

describe("what the icon animates between", () => {
  it("keeps its parts across a state change, so the states transition rather than redraw", () => {
    mountConnectionStatus();
    const ring = centre();
    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 2000 }]);

    // The same elements: a repaint that rebuilt them would restart every
    // transition from nothing and the ring would jump between states.
    expect(centre()).toBe(ring);
  });

  it("retains the Dev bubble and description through reconnects and remounts", () => {
    mountConnectionStatus();
    const button = icon();
    const badge = button.querySelector(".connection-build-channel");
    expect(badge?.textContent).toBe("D");
    expect(button.getAttribute("aria-description")).toBe("Dev build");
    recoveryMoved([{ deviceId: "a", status: "attempting", failedAttempts: 0, nextAttemptAt: null }]);
    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 2000 }]);
    vi.advanceTimersByTime(1000);
    recoveryMoved([]);
    expect(icon()).toBe(button);
    expect(icon().querySelector(".connection-build-channel")).toBe(badge);
    expect(centre().textContent).toBe("2");
    contexts.live = [];
    contexts.listener();
    expect(centre().textContent).toBe("0");
    expect(rows().map((row) => row.status)).toEqual(["Offline", "Offline"]);
    expect(icon()).toBe(button);
    expect(icon().querySelector(".connection-build-channel")).toBe(badge);
    expect(icon().getAttribute("aria-description")).toBe("Dev build");
    unmountConnectionStatus();
    mountConnectionStatus();
    expect(icon().querySelectorAll(".connection-build-channel")).toHaveLength(1);
    expect(icon().getAttribute("aria-description")).toBe("Dev build");
  });

  it.each([undefined, "prod"])("keeps %s connection chrome free of Dev identity", (buildChannel) => {
    channel.current = buildChannel;
    mountConnectionStatus();
    expect(icon().querySelector(".connection-build-channel")).toBeNull();
    expect(icon().hasAttribute("aria-description")).toBe(false);
    expect(icon().getAttribute("aria-label")).toBe("Connected to 2 devices");
    expect(centre().textContent).toBe("2");
  });

  it("says which state it came from, so the change can be animated", () => {
    mountConnectionStatus();
    expect(icon().dataset.from).toBe("");

    recoveryMoved([{ deviceId: "a", status: "attempting", failedAttempts: 0, nextAttemptAt: null }]);
    expect(icon().dataset.from).toBe("connected");

    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 2000 }]);
    expect(icon().dataset.from).toBe("attempting");
  });

  it("writes nothing on a tick that says nothing, so a transition is never cut short", () => {
    mountConnectionStatus();
    const written = icon().dataset.state;
    icon().dataset.state = "watch";
    contexts.listener();

    expect(icon().dataset.state).toBe("watch");
    expect(written).toBe("connected");
  });
});

describe("a bridge update waiting on a device", () => {
  const mark = () => icon().querySelectorAll(":scope > .bridge-update-dot");
  const update = (over = {}) => rememberBridgeUpdateStatus("a", { running_version: "0.2.0", update_available: true, development_build: false, ...over });
  beforeEach(() => { App.devices = [{ id: "a", name: "Studio", status: "online" }, { id: "b", name: "Laptop", status: "online" }]; });
  afterEach(() => rememberBridgeUpdateStatus("a", null));

  it("marks the button and says so after the connection's own words", async () => {
    mountConnectionStatus();
    expect(mark()).toHaveLength(0);
    await update();

    expect(mark()).toHaveLength(1);
    expect(mark()[0].getAttribute("aria-hidden")).toBe("true");
    expect(icon().getAttribute("aria-label")).toBe("Connected to 2 devices; bridge update available");
    expect(icon().getAttribute("title")).toBe("Connected to 2 devices; bridge update available");
    expect(icon().dataset.state).toBe("connected");
    expect(centre().textContent).toBe("2");
    expect(announcement().textContent).toBe("Connected to 2 devices");
    expect(icon().querySelector(".connection-build-channel")).not.toBeNull();

    await update({ update_available: false });
    expect(mark()).toHaveLength(0);
    expect(icon().getAttribute("aria-label")).toBe("Connected to 2 devices");
  });

  it("keeps one mark through a reconnect and its countdown", async () => {
    await update();
    mountConnectionStatus();
    const [dot] = mark();
    recoveryMoved([{ deviceId: "b", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 3000 }]);
    vi.advanceTimersByTime(1000);

    expect([...mark()]).toEqual([dot]);
    expect(icon().getAttribute("aria-label")).toBe("Reconnecting to Laptop in 2 seconds; bridge update available");
    expect(centre().textContent).toBe("2");
  });
});

describe("what a screen reader is told", () => {
  it("announces each state once, and not every second of a countdown", () => {
    mountConnectionStatus();
    recoveryMoved([{ deviceId: "a", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 3000 }]);
    expect(announcement().textContent).toBe("Reconnecting to Studio in 3 seconds");

    announcement().textContent = "heard";
    vi.advanceTimersByTime(2000);
    expect(announcement().textContent).toBe("heard");

    recoveryMoved([]);
    expect(announcement().textContent).toBe("Connected to 2 devices");
  });
});

// The ring answers "are my machines there" at a glance; the menu behind it
// answers "which ones, and what is happening to them". It is the only place
// that says a machine is simply off.
describe("the menu behind the ring", () => {
  beforeEach(() => vi.useRealTimers());
  const press = async (open = true) => {
    icon().click();
    await vi.waitFor(() => expect(menu().hidden).toBe(!open));
  };

  it("is shut until the ring is pressed, and says so", () => {
    mountConnectionStatus();

    expect(menu().hidden).toBe(true);
    expect(icon().getAttribute("aria-controls")).toBe(menu().id);
    expect(icon().getAttribute("aria-expanded")).toBe("false");
    expect(menu().getAttribute("role")).toBe("group");
  });

  it("opens on a press and shuts on the next one", async () => {
    mountConnectionStatus();

    await press();
    expect(menu().hidden).toBe(false);
    expect(icon().getAttribute("aria-expanded")).toBe("true");
    expect(host().classList.contains("is-open")).toBe(true);

    await press(false);
    expect(menu().hidden).toBe(true);
    expect(icon().getAttribute("aria-expanded")).toBe("false");
  });

  it("lists every machine the account has, with what is true of each", async () => {
    contexts.live = ["a"];
    recovery.states = [{ deviceId: "b", status: "attempting", failedAttempts: 0, nextAttemptAt: null }];
    mountConnectionStatus();
    await press();

    expect(rows()).toEqual([
      { name: "Studio", status: "Transport unknown" },
      { name: "Laptop", status: "Reconnecting" },
    ]);
  });

  // The one state the ring cannot show: a machine the account lists that holds
  // no session and has nothing being done about it.
  it("says Offline for a machine nobody is reconnecting to", async () => {
    contexts.live = ["a"];
    mountConnectionStatus();
    await press();

    expect(rows()).toEqual([
      { name: "Studio", status: "Transport unknown" },
      { name: "Laptop", status: "Offline" },
    ]);
  });

  // Both are connected and neither is a fault, but a reader who is on a relay
  // path is on a different connection from one who is not, and this is the
  // only place that says which.
  it("says which way each connected machine is carrying", async () => {
    contexts.paths = new Map([["a", "direct"], ["b", "turn"]]);
    mountConnectionStatus();
    await press();

    expect(rows()).toEqual([
      { name: "Studio", status: "WebRTC" },
      { name: "Laptop", status: "TURN" },
    ]);
  });

  it("names the active Direct HTTPS host in the ring even when the listing says WebRTC", async () => {
    contexts.sessions = new Map([
      ["a", { transport: "http", transportSource: "direct", transportHostname: "studio.example" }],
    ]);
    mountConnectionStatus();
    await press();
    expect(rows()[0].status).toBe("studio.example");
  });

  it("keeps the active Tailscale domain available until the device switches to WebRTC", async () => {
    const hostname = "studio.tail123.ts.net";
    for (const [id, source] of [["a", "personal"], ["b", "manual"]]) {
      contexts.sessions.set(id, { transport: "http", transportSource: source, transportHostname: hostname });
    }
    mountConnectionStatus();
    await press();
    expect(rows().map((row) => row.status)).toEqual(["Tailscale", "Tailscale"]);
    const row = menu().querySelector('[data-device="a"]');
    expect(row.querySelector(".md").title).toBe(hostname);
    const link = row.querySelector(".mt");
    const description = () => link.getAttribute("aria-describedby").split(" ")
      .map((id) => document.getElementById(id).textContent).join(" ");
    expect(description()).toContain(hostname);
    contexts.sessions.delete("a");
    contexts.paths.set("a", "direct");
    contexts.listener();
    expect(rows()[0].status).toBe("WebRTC");
    expect(description()).not.toContain(hostname);
    expect(row.innerHTML).not.toContain(hostname);
  });

  it("uses the active HTTP source and keeps terminal fallback below the transport", async () => {
    App.devices[0].transport = { source: "personal" };
    App.devices[1].transport = { source: "hosted" };
    contexts.sessions = new Map([
      ["a", { transport: "http", transportSource: "hosted", terminalTransport: "wss" }],
      ["b", { transport: "http", transportSource: "manual", transportHostname: "foobar.com", terminalTransport: "webrtc" }],
    ]);
    mountConnectionStatus();
    await press();
    expect(rows().map((row) => row.status)).toEqual(["Tunnel", "foobar.com"]);
    expect(menu().querySelector('[data-device="b"]').textContent).toContain("Terminal over WebRTC");

    contexts.sessions.set("b", { transport: "http", transportSource: "hosted" });
    contexts.listener();
    expect(rows()[1].status).toBe("Tunnel");
    expect(menu().textContent).not.toContain("foobar.com");
    contexts.sessions.delete("b");
    contexts.paths.set("b", "turn");
    contexts.listener();
    expect(rows()[1].status).toBe("TURN");
    contexts.paths.set("b", "direct");
    contexts.listener();
    expect(rows()[1].status).toBe("WebRTC");
    expect(menu().hidden).toBe(false);
  });

  it("says the plain word for a machine whose path nothing has measured yet", async () => {
    contexts.paths = new Map([["a", "direct"]]);
    mountConnectionStatus();
    await press();

    expect(rows()[1]).toEqual({ name: "Laptop", status: "Transport unknown" });
  });

  it("counts a waiting machine down on the same clock the ring uses", async () => {
    contexts.live = ["a"];
    mountConnectionStatus();
    await press();
    vi.useFakeTimers();
    recoveryMoved([{ deviceId: "b", status: "waiting", failedAttempts: 1, nextAttemptAt: Date.now() + 3000 }]);
    expect(rows()[1].status).toBe("Reconnecting in 3 s");

    vi.advanceTimersByTime(1000);
    expect(rows()[1].status).toBe("Reconnecting in 2 s");

    vi.advanceTimersByTime(2000);
    expect(rows()[1].status).toBe("Reconnecting");
    expect(menu().hidden, "the menu stays open while its rows move").toBe(false);
  });

  it("shuts on Escape and hands the focus back to the ring", async () => {
    mountConnectionStatus();
    await press();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    await vi.waitFor(() => expect(menu().hidden).toBe(true));
    expect(document.activeElement).toBe(icon());
  });

  it("shuts on a press outside it, and leaves the focus where that press put it", async () => {
    document.body.insertAdjacentHTML("beforeend", '<button id="elsewhere">elsewhere</button>');
    mountConnectionStatus();
    await press();

    const elsewhere = document.getElementById("elsewhere");
    elsewhere.dispatchEvent(new Event("pointerdown", { bubbles: true }));

    await vi.waitFor(() => expect(menu().hidden).toBe(true));
    expect(document.activeElement).not.toBe(icon());
  });

  it("stays open when the press lands inside it", async () => {
    mountConnectionStatus();
    await press();

    menu().querySelector(".mi").dispatchEvent(new Event("pointerdown", { bubbles: true }));

    expect(menu().hidden).toBe(false);
  });

  it("stays open, with no rows, when the account has no machines left to list", async () => {
    mountConnectionStatus();
    await press();

    App.devices = [];
    contexts.live = [];
    contexts.listener();

    expect(rows()).toEqual([]);
    expect(menu().hidden).toBe(false);
    expect(menu().textContent).toContain("No paired devices");
  });
});

// Where the menu stands, read off the sheet: jsdom lays nothing out, so the
// rules themselves are the assertion. What they have to guarantee is that a
// menu opening from a corner can only run inwards from it.
describe("where the menu opens", () => {
  // jsdom gives import.meta.url an http origin, so the sheet is read from the
  // package root, as the other jsdom suites do.
  const sheet = readFileSync(resolve("src/styles.css"), "utf8");
  const ruleFor = (selector) => {
    const start = sheet.indexOf(`${selector} {`);
    if (start < 0) return "";
    const body = start + selector.length + 2;
    const end = sheet.indexOf("}", body);
    return end < 0 ? "" : sheet.slice(body, end).replace(/\s+/g, " ");
  };

  // The ring rides the status tools at the foot of the page (styles/layout.css):
  // a part of that row, so it has no place of its own to keep in step with the
  // console, and it is the press, so nothing may swallow it.
  const layoutSheet = readFileSync(resolve("src/styles/layout.css"), "utf8");
  const layoutRule = (selector) => {
    const [, declarations] = `\n${layoutSheet}`.split(`\n${selector} {`);
    return declarations?.slice(0, declarations.indexOf("}")).replace(/\s+/g, " ") ?? "";
  };

  it("takes its place from the status tools, and is pressable", () => {
    const iconRule = ruleFor("#connection-status");
    expect(iconRule).toContain("flex:none");
    expect(iconRule).not.toMatch(/position:|bottom:|right:/);
    expect(iconRule).not.toContain("pointer-events:none");
    expect(sheet.match(/#connection-status \{/g)).toHaveLength(1);
  });

  it("stands at the console bar's right-hand end at every width, with its menu above it", () => {
    const tools = layoutRule("#status-tools");
    expect(tools).toContain("position:absolute");
    expect(tools).toContain("right:8px");
    expect(tools).toContain("bottom:0");
    expect(tools).toContain("height:var(--console-bar)");
    expect(tools).toContain("z-index:38");
    expect(ruleFor(".connection-menu")).toContain("z-index:39");
    // The bar rises with a half console and stands under the toolbar with a
    // full one; the tools go with it.
    expect(layoutSheet).toContain(
      '#view:has(#console-region[data-size="half"]) #status-tools {\n  bottom:calc(var(--console-half) - var(--console-bar)); }');
    expect(layoutSheet).toContain(
      '#view:has(#console-region[data-size="full"]) #status-tools { top:var(--toolbar-h); bottom:auto; }');
  });
});


describe("post-connect cache sync", () => {
  it("rotates the existing ring without changing its connection details", () => {
    mountConnectionStatus();
    const button = icon();
    const count = centre();
    const badge = button.querySelector(".connection-build-channel");
    const label = button.getAttribute("aria-label");
    sync.listener(true);

    expect(icon()).toBe(button);
    expect(button.classList.contains("connection-status--syncing")).toBe(true);
    expect(button.dataset.state).toBe("connected");
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(centre()).toBe(count);
    expect(count.textContent).toBe("2");
    expect(button.querySelector(".connection-build-channel")).toBe(badge);
    sync.listener(false);
    expect(button.classList.contains("connection-status--syncing")).toBe(false);
  });

  it("reads active sync on mount and releases the subscription on unmount", () => {
    sync.active = true;
    mountConnectionStatus();
    expect(icon().classList.contains("connection-status--syncing")).toBe(true);
    mountConnectionStatus();
    expect(sync.unsubscribe).toHaveBeenCalledTimes(1);
    expect(icon().classList.contains("connection-status--syncing")).toBe(true);
    unmountConnectionStatus();
    expect(sync.unsubscribe).toHaveBeenCalledTimes(2);
    expect(sync.listener).toBeNull();
  });

  it("animates only the dashed ring and stops it for reduced motion", () => {
    const sheet = readFileSync(resolve("src/styles.css"), "utf8");
    expect(sheet).toMatch(/\.connection-status--syncing::before\s*\{[^}]*animation:connection-sync-spin [^;]*linear infinite/);
    expect(sheet).toMatch(/@keyframes connection-sync-spin\s*\{\s*to\s*\{\s*transform:rotate\(360deg\)/);
    expect(sheet).not.toMatch(/\.connection-status--syncing\s*\{[^}]*animation:/);
    const reduced = sheet.slice(sheet.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.connection-status--syncing::before\s*\{[^}]*animation:none/);
  });
});


describe("sync rotation during recovery", () => {
  it.each(["attempting", "waiting"])("stops an active ring on %s and guards later sync notifications", (state) => {
    sync.active = true;
    mountConnectionStatus();
    const button = icon();
    recoveryMoved([{ deviceId: "a", status: state, nextAttemptAt: Date.now() + 5000 }]);
    expect(icon()).toBe(button);
    expect(host().hidden).toBe(false);
    expect(button.classList.contains("connection-status--syncing")).toBe(false);
    sync.listener(true);
    expect(button.classList.contains("connection-status--syncing")).toBe(false);
    recoveryMoved([]);
    expect(button.classList.contains("connection-status--syncing")).toBe(true);
    sync.listener(false);
    expect(button.classList.contains("connection-status--syncing")).toBe(false);
  });

  it("guards active sync on mount while a still-answering peer restores", () => {
    sync.active = true;
    contexts.restoring.add("a");
    mountConnectionStatus();
    expect(icon().dataset.state).toBe("attempting");
    expect(icon().classList.contains("connection-status--syncing")).toBe(false);
  });
});
