// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.example/app/"}
import { IDBFactory, IDBDatabase, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const device = {
  id: "studio", approved: true, fingerprint: "pin", transport_public_key_b64: "key", pairing_generation: "a".repeat(64),
  transport: { source: "hosted", origin: "https://tunnel.example", assignment_revision: 1, rtc_allowed: true },
  http_endpoints: [{ option_id: "legacy", origin: "https://home.example", termination: "direct", enabled: true, endpoint_epoch: "first" }],
};
let connections, store, address, App;
const read = () => connections.connectionOptionsFor(device.id);

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  ({ App } = await import("../src/appState.js"));
  connections = await import("../src/core/httpConnections.js");
  store = await import("../src/core/localUiStore.js");
  const { uiAddress } = await import("../src/core/localUiState.js");
  const accountId = crypto.randomUUID();
  document.head.innerHTML = `<meta name="build-account-id" content="${accountId}">`;
  address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
  App.deviceTransportPolicy = { accountId, policyAware: true };
  App.devices = [device];
});

afterEach(() => {
  connections.resetHttpConnections();
  document.head.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function refuseReads() {
  const original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (stores, mode, ...rest) {
    if (this.name === "build-ui" && mode === "readonly") throw new DOMException("Storage disabled", "SecurityError");
    return original.call(this, stores, mode, ...rest);
  });
}

it("waits for the initial read then permits only WebRTC without IndexedDB", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const restoring = connections.restoreHttpConnections();
  expect(read().selection.kind).toBe("blocked");
  await restoring;
  expect(read()).toMatchObject({ selectedId: "automatic", encryptedOnly: true, selection: { kind: "webrtc" } });
  expect(connections.canTryHttp(device.id)).toBe(false);
  await expect(connections.selectConnectionOption(device.id, { id: "automatic" })).rejects.toMatchObject({ code: "busy" });
  expect(read().encryptedOnly).toBe(true);
});

it("never uses a ready tunnel or Direct address when the saved choice becomes unreadable at startup", async () => {
  await connections.restoreHttpConnections();
  await connections.selectConnectionOption(device.id, { id: "automatic", encryptedOnly: true });
  connections.resetHttpConnections();
  refuseReads();
  await connections.restoreHttpConnections();
  expect(connections.canTryHttp(device.id)).toBe(false);
  App.devices = [{ ...device, transport: { ...device.transport, rtc_allowed: false } }];
  expect(read().selection).toMatchObject({ kind: "blocked", reason: "no_encrypted_connection" });
});

it("withholds routes during a change read and notifies dialers of the encrypted fallback on stand-down", async () => {
  await connections.restoreHttpConnections();
  await connections.selectConnectionOption(device.id, { id: "automatic" });
  expect(connections.canTryHttp(device.id)).toBe(true);
  const changed = vi.fn(() => read().selection.kind);
  const stop = connections.onConnectionChoicesChanged(changed);
  const pending = Promise.withResolvers();
  const original = store.readUiRecord;
  vi.spyOn(store, "readUiRecord").mockImplementationOnce(async (...args) => {
    await pending.promise;
    return original(...args);
  });
  try {
    await store.writeUiRecord(address, []);
    expect(read().selection.kind).toBe("blocked");
    expect(changed).not.toHaveBeenCalled();
    // Relay presence must not tear down the current HTTPS session while
    // this notice might still turn out to concern a different device.
    expect(connections.usesHttp(device.id)).toBe(true);
    const offline = [{ ...device, status: "offline" }];
    expect(connections.httpRecoveryCandidates(offline)[0].status).toBe("online");
    refuseReads();
    pending.resolve();
    await vi.waitFor(() => expect(changed).toHaveReturnedWith("webrtc"));
    expect(connections.usesHttp(device.id)).toBe(false);
    expect(connections.httpRecoveryCandidates(offline)[0].status).toBe("offline");
    expect(read().encryptedOnly).toBe(true);
    expect(connections.canTryHttp(device.id)).toBe(false);
  } finally { pending.resolve(); stop(); }
});

it("waits through an exhausted retry round for a recoverable change read", async () => {
  await connections.restoreHttpConnections();
  const row = (await store.readUiRecord(address)).value[0];
  store.setUiStoreRecoveryTiming({ reopenDelaysMs: [0], restMs: 10 });
  const transaction = IDBDatabase.prototype.transaction;
  let interrupted = false;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (stores, mode, ...rest) {
    if (!interrupted && this.name === "build-ui" && mode === "readonly") {
      interrupted = true;
      throw new DOMException("Connection dropped", "UnknownError");
    }
    return transaction.call(this, stores, mode, ...rest);
  });
  const changed = vi.fn(() => read().selectedId);
  const stop = connections.onConnectionChoicesChanged(changed);
  try {
    await store.writeUiRecord(address, [{ ...row, writer: "other", choice: { id: "webrtc" } }]);
    expect(read().selection.kind).toBe("blocked");
    await vi.waitFor(() => expect(read().selectedId).toBe("webrtc"));
    expect(interrupted).toBe(true);
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveReturnedWith("webrtc");
  } finally { stop(); }
});
