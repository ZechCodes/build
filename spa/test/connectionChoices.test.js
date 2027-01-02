// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.example/app/"}
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import {
  connectionOptionsFor, deviceTransportFor, forgetHttpConnection, httpEndpointFor,
  resetHttpConnections, restoreHttpConnections, selectConnectionOption, selectHttpConnection,
} from "../src/core/httpConnections.js";
import { DEVICES_ADDRESS, mergeCachedTogether, wipeCache } from "../src/core/localCache.js";
import { wipeUiRecords, writeUiRecord } from "../src/core/localUiStore.js";
import { uiAddress } from "../src/core/localUiState.js";

const id = "studio";
const origin = "https://bridge.example";
const device = { id, approved: true, transport_public_key_b64: "key", fingerprint: "pin" };
const hosted = { ...device, transport: { origin, source: "hosted", rtc_allowed: false, assignment_revision: 1 } };
const personal = { ...device, transport: { origin, source: "personal", rtc_allowed: true } };
let accountId;
function signIn() {
  accountId = crypto.randomUUID();
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  App.deviceTransportPolicy = { accountId, policyAware: true };
  App.accountEpoch++;
}
const read = () => connectionOptionsFor(id);
const offer = (key) => read().options.find((item) => item.id === key);
const reload = async () => { resetHttpConnections(); await restoreHttpConnections(); };

beforeEach(() => { signIn(); App.devices = []; });
afterEach(async () => {
  resetHttpConnections();
  await wipeCache();
  App.devices = [];
  App.deviceTransportPolicy = null;
  document.head.replaceChildren();
  vi.unstubAllGlobals();
});

it("carries the last hosted route through the update without treating the notice as consent", async () => {
  await mergeCachedTogether([DEVICES_ADDRESS, { ...DEVICES_ADDRESS, kind: "device-transport-policy" }],
    () => [[hosted], { ...App.deviceTransportPolicy, tunnelAccess: true, promotionRevision: 5 }]);
  await writeUiRecord(uiAddress({ entityId: accountId, view: "account", kind: "hosted-https-notice", sub: "5" }), true);
  await restoreHttpConnections();
  App.devices = [hosted];
  expect(read()).toMatchObject({ selectedId: "hosted", needsConsent: true, selection: { kind: "http", origin } });
  await reload();
  expect(read().needsConsent).toBe(true);
  await selectConnectionOption(id, offer("hosted"));
  await reload();
  expect(read()).toMatchObject({ selectedId: "hosted", needsConsent: false });
  App.devices = [{ ...hosted, transport: { ...hosted.transport, assignment_revision: 2 } }];
  expect(read()).toMatchObject({ selectedId: "hosted", selection: { kind: "blocked" } });
});

it("uses a new assignment without pinning it, including after reload and sign-out", async () => {
  await restoreHttpConnections();
  App.devices = [personal];
  expect(read()).toMatchObject({ selectedId: "automatic", selection: { kind: "webrtc" } });
  App.devices = [hosted];
  await reload();
  expect(deviceTransportFor(id).source).toBe("hosted");
  await selectConnectionOption(id, offer("hosted"));
  await selectConnectionOption(id, { id: "automatic" });
  resetHttpConnections();
  await wipeUiRecords();
  await restoreHttpConnections();
  expect(read()).toMatchObject({ selectedId: "automatic", selection: { source: "hosted" } });
});

it("persists explicit WebRTC, rejects stale picks and isolates the pairing and account", async () => {
  App.devices = [personal];
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("webrtc"));
  const previous = offer("personal");
  App.devices = [hosted];
  await reload();
  expect(read()).toMatchObject({ selectedId: "webrtc", selection: { kind: "blocked" } });
  await expect(selectConnectionOption(id, previous)).rejects.toMatchObject({ code: "binding_mismatch" });
  await selectConnectionOption(id, offer("hosted"));
  App.devices = [{ ...hosted, transport_public_key_b64: "different" }];
  expect(deviceTransportFor(id).source).toBe("hosted");
  App.devices = [hosted];
  await forgetHttpConnection(id);
  expect(deviceTransportFor(id).source).toBe("hosted");
  signIn();
  App.devices = [];
  await restoreHttpConnections();
  App.devices = [hosted];
  expect(read().selectedId).toBe("automatic");
});

it("binds Add by URL to the current personal registration and refuses unlisted or mismatched devices", async () => {
  App.devices = [personal];
  await restoreHttpConnections();
  const identity = { deviceId: id, origin, fingerprint: "pin", familyId: "family", endpointEpoch: "epoch" };
  await expect(selectHttpConnection({ ...identity, origin: "https://elsewhere.example" })).rejects.toThrow();
  await expect(selectHttpConnection({ ...identity, fingerprint: "different" })).rejects.toThrow();
  await selectHttpConnection(identity);
  await reload();
  expect(read()).toMatchObject({ selectedId: "personal", needsConsent: false, selection: { kind: "http", wssOnly: true } });
  App.devices = [{ ...personal, approved: false }];
  expect(deviceTransportFor(id).kind).toBe("blocked");
  App.devices = [];
  expect(deviceTransportFor(id).kind).toBe("blocked");
});

it("notifies runtime owners only when a different tab changes the saved choice", async () => {
  const { onConnectionChoicesChanged } = await import("../src/core/httpConnections.js");
  const { readUiRecord } = await import("../src/core/localUiStore.js");
  App.devices = [personal];
  await restoreHttpConnections();
  const changed = vi.fn();
  const stop = onConnectionChoicesChanged(changed);
  try {
    await selectConnectionOption(id, offer("personal"));
    expect(changed).not.toHaveBeenCalled();
    const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
    const [row] = (await readUiRecord(address)).value;
    await writeUiRecord(address, [{ ...row, writer: "another-tab", choice: { id: "automatic" } }]);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(id));
    expect(read()).toMatchObject({ selectedId: "automatic", selection: { kind: "webrtc" } });
  } finally { stop(); }
});

it("can reselect a saved address after leaving HTTPS on a legacy issuer", async () => {
  App.deviceTransportPolicy.policyAware = false;
  App.devices = [device];
  await restoreHttpConnections();
  await selectHttpConnection({ deviceId: id, origin, fingerprint: "pin" });
  await selectConnectionOption(id, { id: "automatic" });
  await selectConnectionOption(id, offer("manual"));
  const { httpPreferenceFor } = await import("../src/core/httpConnections.js");
  expect(httpPreferenceFor(id)).toMatchObject({ origin, selected: "http" });
  await reload();
  expect(read()).toMatchObject({ selectedId: "manual", needsConsent: false });
  await selectConnectionOption(id, { id: "automatic" }, { removeAddress: true });
  expect(read()).toMatchObject({ selectedId: "automatic", selection: { kind: "webrtc" } });
  expect(offer("manual")).toBeUndefined();
});

it("excludes the last winning tunnel from restricted Automatic across restart and recovery", async () => {
  const { chooseAutomaticRoute, rememberAutomaticRoute, canTryHttp } = await import("../src/core/httpConnections.js");
  const paired = { ...hosted, pairing_generation: "a".repeat(64), transport: { ...hosted.transport, build_webrtc: true } };
  App.devices = [paired];
  await restoreHttpConnections();
  const plan = deviceTransportFor(id);
  const tunnel = plan.automaticRoutes.find(row => row.source === "hosted");
  chooseAutomaticRoute(id, plan, tunnel);
  await rememberAutomaticRoute(id, tunnel);
  expect(deviceTransportFor(id).source).toBe("hosted");
  await selectConnectionOption(id, { id: "automatic", encryptedOnly: true });
  expect(deviceTransportFor(id).kind).toBe("webrtc");
  await reload();
  expect(read()).toMatchObject({ encryptedOnly: true, selectedId: "automatic", selection: { kind: "webrtc" } });
  expect(canTryHttp(id)).toBe(false);
  expect(() => chooseAutomaticRoute(id, plan, tunnel)).toThrow();
  App.devices = [{ ...paired, transport: { ...paired.transport, build_webrtc: false, assignment_revision: 2 } }];
  expect(deviceTransportFor(id)).toMatchObject({ kind: "blocked", reason: "no_encrypted_connection" });
  await selectConnectionOption(id, { id: "automatic" });
  await reload();
  expect(deviceTransportFor(id).source).toBe("hosted");
});

it("will not retry an old selection after a switch, even through native discovery", async () => {
  App.devices = [hosted];
  await restoreHttpConnections();
  const stale = deviceTransportFor(id);
  await selectConnectionOption(id, { id: "automatic", encryptedOnly: true });
  const discoverSaved = vi.fn();
  window.buildBridgeHttp = { discoverSaved };
  try {
    await expect(httpEndpointFor(id, () => true, stale)).rejects.toMatchObject({ code: "scope_ended" });
    expect(discoverSaved).not.toHaveBeenCalled();
  } finally { delete window.buildBridgeHttp; }
});

it("forgets a pin on a complete newer device list even without a session", async () => {
  const { refreshDevices } = await import("../src/devices.js");
  App.devices = [personal];
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("personal"));
  const listing = (devices) => new Response(JSON.stringify({ devices, transport_policy: { tunnel_access: false } }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(listing([])).mockResolvedValueOnce(listing([personal])));
  await refreshDevices();
  await refreshDevices();
  expect(read().selectedId).toBe("automatic");
});

it("refuses a disclosure opened for the same device under a different account", async () => {
  App.devices = [personal];
  await restoreHttpConnections();
  const stale = offer("personal");
  signIn();
  await restoreHttpConnections();
  await expect(selectConnectionOption(id, stale)).rejects.toMatchObject({ code: "binding_mismatch" });
  expect(read().selectedId).toBe("automatic");
});

it("requires another Add by URL disclosure when the same address has been reassigned", async () => {
  const { captureHttpDisclosure } = await import("../src/core/httpConnections.js");
  App.devices = [hosted];
  await restoreHttpConnections();
  const identity = { deviceId: id, origin, fingerprint: "pin" };
  expect(captureHttpDisclosure(identity)).toContain("Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.");
  App.devices = [{ ...hosted, transport: { ...hosted.transport, assignment_revision: 2 } }];
  await expect(selectHttpConnection(identity)).rejects.toMatchObject({ code: "binding_mismatch" });
  expect(read().selection.kind).toBe("blocked");
});

it("loads a legacy address saved in another tab before reacting to its choice", async () => {
  const { onConnectionChoicesChanged } = await import("../src/core/httpConnections.js");
  const { choiceForOption, connectionOptions } = await import("../src/core/deviceTransportSelection.js");
  const { pairingOf } = await import("../src/core/connectionChoices.js");
  App.deviceTransportPolicy.policyAware = false;
  App.devices = [device];
  await restoreHttpConnections();
  const preference = { deviceId: id, origin, selected: "http", fingerprint: "pin" };
  const next = choiceForOption(connectionOptions(device, preference, false, null).selectedOption);
  const changed = vi.fn(() => deviceTransportFor(id).kind);
  const stop = onConnectionChoicesChanged(changed);
  const address = (kind) => uiAddress({ entityId: accountId, view: "account", kind });
  try {
    await writeUiRecord(address("http-connections"), { accountId, connections: [preference] });
    await writeUiRecord(address("connection-choices"), [{ deviceId: id, pairing: pairingOf(device), choice: next, writer: "other" }]);
    await vi.waitFor(() => expect(changed).toHaveReturnedWith("http"));
    expect(deviceTransportFor(id)).toMatchObject({ kind: "http", origin, wssOnly: true });
  } finally { stop(); }
});

it("does not publish a changed legacy choice if saving the desktop address fails", async () => {
  App.deviceTransportPolicy.policyAware = false;
  App.devices = [device];
  await restoreHttpConnections();
  await selectHttpConnection({ deviceId: id, origin, fingerprint: "pin" });
  await selectConnectionOption(id, { id: "automatic" });
  window.buildBridgeHttp = { settingsWrite: async () => ({ ok: false, error: { code: "busy" } }) };
  try {
    await expect(selectConnectionOption(id, offer("manual"))).rejects.toMatchObject({ code: "busy" });
    expect(read().selectedId).toBe("automatic");
  } finally { delete window.buildBridgeHttp; }
});

it("retires the old route on a remote change even if desktop address settings are unavailable", async () => {
  const { readUiRecord } = await import("../src/core/localUiStore.js");
  App.devices = [personal];
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("personal"));
  const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
  const [row] = (await readUiRecord(address)).value;
  window.buildBridgeHttp = { settingsRead: async () => ({ ok: false, error: { code: "busy" } }) };
  try {
    await writeUiRecord(address, [{ ...row, writer: "another-tab", choice: { id: "automatic" } }]);
    await vi.waitFor(() => expect(read().selectedId).toBe("automatic"));
  } finally { delete window.buildBridgeHttp; }
});

it("acknowledges only the pending disclosure without changing the connection or notifying dialers", async () => {
  const { keepConnection, onConnectionChoicesChanged } = await import("../src/core/httpConnections.js");
  const { readUiRecord } = await import("../src/core/localUiStore.js");
  App.devices = [hosted];
  await restoreHttpConnections();
  const original = deviceTransportFor(id);
  const option = offer("hosted");
  const changed = vi.fn();
  const stop = onConnectionChoicesChanged(changed);
  try {
    await keepConnection(id, option);
    expect(read().needsConsent).toBe(false);
    expect(deviceTransportFor(id)).toEqual(original);
    expect(changed).not.toHaveBeenCalled();
    await reload();
    expect(read().needsConsent).toBe(false);
    const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
    const [row] = (await readUiRecord(address)).value;
    await writeUiRecord(address, [{ ...row, choice: { ...row.choice, consentPending: true } }]);
    await vi.waitFor(() => expect(read().needsConsent).toBe(true));
    await writeUiRecord(address, [row]);
    await vi.waitFor(() => expect(read().needsConsent).toBe(false));
    expect(changed).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("refuses Keep after reassignment at the same address or a switch to Automatic", async () => {
  const { keepConnection } = await import("../src/core/httpConnections.js");
  App.devices = [hosted];
  await restoreHttpConnections();
  const stale = offer("hosted");
  App.devices = [{ ...hosted, transport: { ...hosted.transport, assignment_revision: 2 } }];
  await expect(keepConnection(id, stale)).rejects.toMatchObject({ code: "binding_mismatch" });
  await expect(keepConnection(id, offer("hosted"))).rejects.toMatchObject({ code: "binding_mismatch" });
  expect(read().selection.kind).toBe("blocked");
  App.devices = [hosted];
  await selectConnectionOption(id, { id: "automatic" });
  await expect(keepConnection(id, stale)).rejects.toMatchObject({ code: "binding_mismatch" });
  expect(read().selectedId).toBe("automatic");
});

it("returns to Automatic once when the issuer first reports a pairing generation", async () => {
  App.devices = [personal];
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("personal"));
  await reload();
  expect(read().selectedId).toBe("personal");
  App.devices = [{ ...personal, pairing_generation: "a".repeat(64) }];
  expect(read().selectedId).toBe("automatic");
  await selectConnectionOption(id, offer("personal"));
  await reload();
  expect(read().selectedId).toBe("personal");
});

it("retires choices and rendered picks when the same device and keys are paired again", async () => {
  App.devices = [{ ...personal, pairing_generation: "a".repeat(64) }];
  await restoreHttpConnections();
  const previous = offer("personal");
  await selectConnectionOption(id, previous);
  App.devices = [{ ...personal, pairing_generation: "b".repeat(64) }];
  await reload();
  expect(read().selectedId).toBe("automatic");
  await expect(selectConnectionOption(id, previous)).rejects.toMatchObject({ code: "binding_mismatch" });
});

it("preserves the live WebRTC dial when Automatic gains its first Direct address", async () => {
  const { rememberAutomaticRoute } = await import("../src/core/httpConnections.js");
  const paired = { ...personal, pairing_generation: "a".repeat(64) };
  App.devices = [paired];
  await restoreHttpConnections();
  const rtc = deviceTransportFor(id);
  expect(rtc.kind).toBe("webrtc");
  await rememberAutomaticRoute(id, rtc);
  const direct = { option_id: crypto.randomUUID(), origin: "https://home.example", termination: "direct",
    endpoint_epoch: "first", enabled: true };
  App.devices = [{ ...paired, http_endpoints: [direct] }];
  const selection = deviceTransportFor(id);
  expect(selection.automaticKey ?? selection.key).toBe(rtc.automaticKey ?? rtc.key);
  expect(selection.kind).toBe("webrtc");
  expect(selection.automaticRoutes.map(route => route.kind)).toEqual(["http", "webrtc"]);
  App.devices[0].transport = { ...paired.transport, rtc_allowed: false };
  expect(deviceTransportFor(id).source).toBe("direct");
});

it("distinguishes a WebRTC pin from Automatic after the first Direct address wins a retry", async () => {
  const { chooseAutomaticRoute, rememberAutomaticRoute } = await import("../src/core/httpConnections.js");
  const paired = { ...personal, pairing_generation: "a".repeat(64) };
  App.devices = [paired];
  await restoreHttpConnections();
  await rememberAutomaticRoute(id, deviceTransportFor(id));
  App.devices = [{ ...paired, http_endpoints: [
    { option_id: crypto.randomUUID(), origin: "https://home.example", termination: "direct", endpoint_epoch: "first", enabled: true },
  ] }];
  const plan = deviceTransportFor(id);
  chooseAutomaticRoute(id, plan, plan.automaticRoutes.find(route => route.kind === "http"));
  const winner = deviceTransportFor(id);
  expect(winner.source).toBe("direct");
  await selectConnectionOption(id, offer("webrtc"));
  expect(deviceTransportFor(id).key).not.toBe(winner.automaticKey);
});

it("keeps the live WebRTC winner but restores Direct first on the next dial without overriding pins", async () => {
  const { chooseAutomaticRoute, rememberAutomaticRoute } = await import("../src/core/httpConnections.js");
  const named = {
    ...personal, pairing_generation: "a".repeat(64), http_endpoints: [
      { option_id: crypto.randomUUID(), origin: "https://home.example", termination: "direct", endpoint_epoch: "first", enabled: true },
    ],
  };
  App.devices = [named];
  await restoreHttpConnections();
  const initial = deviceTransportFor(id);
  expect(initial.source).toBe("direct");
  const rtc = initial.automaticRoutes[1];
  chooseAutomaticRoute(id, initial, rtc);
  expect(deviceTransportFor(id)).toMatchObject({ key: "webrtc", automaticKey: initial.automaticKey });
  await rememberAutomaticRoute(id, rtc);
  await reload();
  expect(deviceTransportFor(id).source).toBe("direct");
  await selectConnectionOption(id, offer("direct-" + named.http_endpoints[0].option_id));
  expect(deviceTransportFor(id).automaticRoutes).toBeUndefined();
  await selectConnectionOption(id, { id: "automatic" });
  expect(deviceTransportFor(id).source).toBe("direct");
  App.devices = [{ ...named, pairing_generation: "b".repeat(64) }];
  expect(deviceTransportFor(id).source).toBe("direct");
  App.devices = [named];
  signIn();
  await reload();
  expect(deviceTransportFor(id).source).toBe("direct");
});

it("keeps a winning Direct path through sibling renewal and discards an ineligible last winner", async () => {
  const { chooseAutomaticRoute, rememberAutomaticRoute } = await import("../src/core/httpConnections.js");
  const home = {
    option_id: crypto.randomUUID(), origin: "https://home.example", termination: "direct", endpoint_epoch: "first", enabled: true,
  };
  const office = { ...home, origin: "https://office.example", option_id: crypto.randomUUID() };
  const listing = (one, two) => [{ ...personal, pairing_generation: "a".repeat(64), http_endpoints: [one, two] }];
  App.devices = listing(home, office);
  await restoreHttpConnections();
  const initial = deviceTransportFor(id);
  const second = initial.automaticRoutes.find((route) => route.origin === office.origin);
  chooseAutomaticRoute(id, initial, second);
  await rememberAutomaticRoute(id, second);
  App.devices = listing({ ...home, endpoint_epoch: "next" }, office);
  expect(deviceTransportFor(id)).toMatchObject({ automaticKey: initial.automaticKey, origin: office.origin });
  await reload();
  expect(deviceTransportFor(id).origin).toBe(office.origin);
  App.devices = listing(home, { ...office, termination: "unknown" });
  expect(deviceTransportFor(id).origin).toBe(home.origin);
  expect(() => chooseAutomaticRoute(id, initial, second)).toThrow();
});

it("shows why IPv6 literals cannot open in Chromium, while native desktop can reach the same address", async () => {
  const optionId = "d4ef42f0-c841-4986-9a25-c1cc6dab35e7";
  const row = { origin: "https://[2001:db8::1]", option_id: optionId, endpoint_epoch: "epoch", termination: "direct", enabled: true };
  App.devices = [{ ...hosted, http_endpoints: [row], pairing_generation: "a".repeat(64) }];
  vi.stubGlobal("navigator", { userAgent: "Chromium/124" });
  await restoreHttpConnections();
  const key = "direct-" + optionId;
  expect(offer(key)).toMatchObject({ state: "disabled", reason: expect.stringMatching(/domain.*IPv6/) });
  window.buildBridgeHttp = {};
  try { expect(offer(key).state).toBe("ready"); }
  finally { delete window.buildBridgeHttp; }
});

it("holds one selected Direct address in the native client, across table order and reload", async () => {
  const optionId = "d4ef42f0-c841-4986-9a25-c1cc6dab35e7";
  const sibling = "c52e1119-d11f-4779-8f27-28b71badf8fd";
  const row = { origin, option_id: optionId, endpoint_epoch: "epoch", termination: "direct", enabled: true };
  const other = { ...row, option_id: sibling, origin: "https://public.example" };
  const pairingGeneration = "a".repeat(64);
  const project = (http_endpoints) => {
    App.devices = [{ ...device, transport: { source: "webrtc", rtc_allowed: true }, http_endpoints, pairing_generation: pairingGeneration }];
  };
  project([other, row]);
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("direct-" + optionId));
  project([row, other]);
  await reload();
  const selected = deviceTransportFor(id);
  expect(selected).toMatchObject({ origin, source: "direct", optionId, endpointEpoch: "epoch" });
  const close = vi.fn();
  const discoverSaved = vi.fn(async () => ({ ok: true, value: {
    deviceId: id, origin, fingerprint: "pin", endpointEpoch: "epoch", handle: "handle", optionId: sibling, familyId: "family",
  } }));
  window.buildBridgeHttp = { discoverSaved, close };
  try {
    await expect(httpEndpointFor(id, () => true)).rejects.toMatchObject({ code: "wrong_bridge" });
    expect(discoverSaved).toHaveBeenCalledWith(origin, { deviceId: id, fingerprint: "pin", optionId, endpointEpoch: "epoch", pairingGeneration });
    expect(close).toHaveBeenCalledWith("handle");
  } finally { delete window.buildBridgeHttp; }
});

it("keeps HTTP out of the dial plan while the saved restriction is loading", async () => {
  App.devices = [hosted];
  await restoreHttpConnections();
  await selectConnectionOption(id, { id: "automatic", encryptedOnly: true });
  resetHttpConnections();
  const restoring = restoreHttpConnections();
  expect(deviceTransportFor(id).kind).toBe("blocked");
  await restoring;
  expect(read().encryptedOnly).toBe(true);
});

it.each(["local", "remote"])("retires a tunnel that won a retry under the original WebRTC-only key (%s switch)", async (tab) => {
  const { rememberAutomaticRoute, chooseAutomaticRoute } = await import("../src/core/httpConnections.js");
  const { pairingOf } = await import("../src/core/connectionChoices.js");
  const paired = { ...personal, pairing_generation: "a".repeat(64) };
  App.devices = [paired];
  await restoreHttpConnections();
  const initial = deviceTransportFor(id);
  await rememberAutomaticRoute(id, initial);
  App.devices = [{ ...paired, transport: { ...hosted.transport, build_webrtc: true } }];
  const plan = deviceTransportFor(id);
  expect(plan.automaticKey).toBe(initial.automaticKey);
  chooseAutomaticRoute(id, plan, plan.automaticRoutes.find(route => route.source === "hosted"));
  const active = deviceTransportFor(id);
  expect(active.source).toBe("hosted");
  if (tab === "local") {
    await selectConnectionOption(id, { id: "automatic", encryptedOnly: true });
  } else {
    const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
    await writeUiRecord(address, [{ deviceId: id, pairing: pairingOf(paired), writer: "other", choice: { id: "automatic-e2ee" } }]);
    await vi.waitFor(() => expect(read().encryptedOnly).toBe(true));
  }
  expect(deviceTransportFor(id).kind).toBe("webrtc");
  expect(deviceTransportFor(id).automaticKey).not.toBe(active.automaticKey);
});

it("stops a default tunnel on a failed settings reread, then restores the saved restriction", async () => {
  const store = await import("../src/core/localUiStore.js");
  const { pairingOf } = await import("../src/core/connectionChoices.js");
  const { onConnectionChoicesChanged } = await import("../src/core/httpConnections.js");
  await restoreHttpConnections();
  App.devices = [hosted];
  expect(deviceTransportFor(id).source).toBe("hosted");
  const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
  const changed = vi.fn(() => deviceTransportFor(id).kind);
  const stop = onConnectionChoicesChanged(changed);
  const spy = vi.spyOn(store, "readUiRecord").mockRejectedValueOnce(new Error("store unavailable"));
  try {
    await writeUiRecord(address, [{ deviceId: id, pairing: pairingOf(hosted), writer: "other", choice: { id: "automatic-e2ee" } }]);
    await vi.waitFor(() => expect(changed).toHaveReturnedWith("blocked"));
    await restoreHttpConnections();
    expect(read()).toMatchObject({ encryptedOnly: true, selection: { kind: "blocked" } });
  } finally { spy.mockRestore(); stop(); }
});

it("retries a failed first settings read without overriding a saved pin", async () => {
  const store = await import("../src/core/localUiStore.js");
  App.devices = [personal];
  await restoreHttpConnections();
  await selectConnectionOption(id, offer("personal"));
  resetHttpConnections();
  const original = store.readUiRecord;
  const spy = vi.spyOn(store, "readUiRecord");
  spy.mockImplementation((address, options) => options?.strict ? Promise.reject(new Error("unavailable")) : original(address, options));
  try {
    await expect(restoreHttpConnections()).rejects.toThrow("unavailable");
    expect(deviceTransportFor(id).kind).toBe("blocked");
  } finally { spy.mockRestore(); }
  await restoreHttpConnections();
  expect(read().selectedId).toBe("personal");
});

it("keeps the restricted dial key separate when another tab switches off, a tunnel wins, then it switches on again", async () => {
  const { rememberAutomaticRoute, chooseAutomaticRoute } = await import("../src/core/httpConnections.js");
  const { pairingOf } = await import("../src/core/connectionChoices.js");
  const paired = { ...hosted, transport: { ...hosted.transport, build_webrtc: true }, pairing_generation: "a".repeat(64) };
  const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
  const switchInOtherTab = async (enabled) => {
    const choice = { id: enabled ? "automatic-e2ee" : "automatic" };
    await writeUiRecord(address, [{ deviceId: id, pairing: pairingOf(paired), writer: "other", choice }]);
    await vi.waitFor(() => expect(read().encryptedOnly).toBe(enabled));
  };
  App.devices = [paired];
  await restoreHttpConnections();
  await switchInOtherTab(true);
  await rememberAutomaticRoute(id, deviceTransportFor(id));
  await switchInOtherTab(false);
  const plan = deviceTransportFor(id);
  chooseAutomaticRoute(id, plan, plan.automaticRoutes.find(route => route.source === "hosted"));
  const active = deviceTransportFor(id);
  expect(active.source).toBe("hosted");
  await switchInOtherTab(true);
  expect(deviceTransportFor(id).automaticKey).not.toBe(active.automaticKey);
});

it.each([undefined, "a".repeat(64)])("preserves live WebRTC but starts the next dial with a new tunnel (generation %s)", async (generation) => {
  const { rememberAutomaticRoute, chooseAutomaticRoute } = await import("../src/core/httpConnections.js");
  const paired = { ...personal, pairing_generation: generation };
  App.devices = [paired];
  await restoreHttpConnections();
  const live = deviceTransportFor(id);
  await rememberAutomaticRoute(id, live);
  App.devices = [{ ...paired, transport: { ...hosted.transport, build_webrtc: true } }];
  const plan = deviceTransportFor(id);
  expect(plan).toMatchObject({ kind: "webrtc", automaticKey: live.automaticKey });
  expect(plan.automaticRoutes.map(route => route.key)).toEqual([expect.any(String), "webrtc"]);
  expect(plan.automaticRoutes[0].source).toBe("hosted");
  chooseAutomaticRoute(id, plan, plan.automaticRoutes[1]);
  expect(deviceTransportFor(id).kind).toBe("webrtc");
  expect(deviceTransportFor(id).automaticRoutes[0].source).toBe("hosted");
  await reload();
  expect(deviceTransportFor(id).source).toBe("hosted");
  await selectConnectionOption(id, offer("webrtc"));
  expect(deviceTransportFor(id).automaticRoutes).toBeUndefined();
});

it("keeps a live WebRTC fallback when the last tunnel disappears", async () => {
  const { chooseAutomaticRoute } = await import("../src/core/httpConnections.js");
  const paired = { ...personal, pairing_generation: "a".repeat(64) };
  App.devices = [{ ...paired, transport: { ...hosted.transport, build_webrtc: true } }];
  await restoreHttpConnections();
  const plan = deviceTransportFor(id);
  chooseAutomaticRoute(id, plan, plan.automaticRoutes.find(route => route.kind === "webrtc"));
  App.devices = [paired];
  expect(deviceTransportFor(id)).toMatchObject({ kind: "webrtc", automaticKey: plan.automaticKey });
  expect(deviceTransportFor(id).automaticRoutes).toBeUndefined();
});

it("saves a pick across an identical presence refresh but rejects a changed policy during the write", async () => {
  App.devices = [personal];
  await restoreHttpConnections();
  const pick = selectConnectionOption(id, offer("webrtc"));
  App.devices = [structuredClone(personal)];
  await pick;
  expect(read().selectedId).toBe("webrtc");
  const changed = selectConnectionOption(id, offer("personal"));
  App.devices = [{ ...personal, transport: { ...personal.transport, origin: "https://other.example" } }];
  await expect(changed).rejects.toMatchObject({ code: "binding_mismatch" });
  expect(read().selectedId).toBe("webrtc");
});
