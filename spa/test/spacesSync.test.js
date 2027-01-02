import { beforeEach, afterEach, it, vi, expect } from "vitest";
import { pushSpaceState, saveSpace, deleteSpace, readSpaces, openSpace, setProjectSpace, supportsSpaces } from "../src/core/spaces.js";
import { startSpaceSync, syncSpaces } from "../src/core/spacesSync.js";

const harness = vi.hoisted(() => ({ adapters: new Map(), account: "a0e04220-933b-4c69-8074-c3a7ae757994" }));
vi.mock("../src/core/accountIdentity.js", () => ({ authenticatedAccountId: () => harness.account }));
vi.mock("../src/core/deviceContexts.js", () => ({ liveContexts: () => [...harness.adapters.keys()].map(deviceId => ({ deviceId })) }));
vi.mock("../src/core/taskFeed.js", () => ({ refreshFeed: async () => [], subscribeFeed: (fn, options) => { harness.feed = options?.allSpaces && fn; return () => {}; } }));
vi.mock("../src/appState.js", () => ({ App: { accountEpoch: 1, devices: [{ id: "a" }, { id: "b" }] } }));
vi.mock("../src/core/changeEvents.js", () => ({
  bridgeAdapter: id => harness.adapters.get(id), onBridgeGreeted: fn => { harness.greet = fn; return () => {}; },
}));
const project = { project_id: "proj-1" };
let remote, stop;
function bridge(id, row) {
  let key = null;
  const call = vi.fn(async (method, params) => {
    if (method === "project.list") return { projects: [row] };
    if (method === "project.set_space") {
      if (!params.if_space_id || row.space_id === params.if_space_id) row.space_id = params.space_id;
      return row;
    }
    if (method === "space.key_install") key ||= params.key;
    return { key, account_id: harness.account };
  });
  harness.adapters.set(id, { capabilities: { spaces: { v1: true } }, call });
  return call;
}
function memory() {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), data };
}
beforeEach(() => {
  harness.account = crypto.randomUUID();
  harness.adapters.clear();
  remote = { revision: 0, ciphertext: null };
  vi.stubGlobal("localStorage", memory());
  vi.stubGlobal("sessionStorage", memory());
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("removeEventListener", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (_, options) => {
    if (options.method === "PUT") {
      const body = JSON.parse(options.body);
      if (body.revision !== remote.revision) return new Response("", { status: 409 });
      remote = { revision: body.revision + 1, ciphertext: body.ciphertext };
    }
    if (options.method === "GET" && options.headers["X-Build-Spaces-Revision"] === String(remote.revision)) {
      return Response.json({ revision: remote.revision, unchanged: true });
    }
    return Response.json(remote);
  }));
  stop = startSpaceSync();
});
afterEach(() => { stop(); vi.unstubAllGlobals(); });

it("keeps names off the server, syncs a second bridge and repairs deleted assignments on return", async () => {
  const first = bridge("a", project);
  await syncSpaces();
  expect(supportsSpaces("a")).toBe(true);
  const saved = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  expect(JSON.stringify(remote)).not.toContain("Private");
  expect([...localStorage.data.values()].join()).not.toContain(first.mock.calls.find(([m]) => m === "space.key_install")[1].key);
  await setProjectSpace("a", "proj-1", saved.id);
  const offline = { project_id: "proj-2", space_id: saved.id };
  const second = bridge("b", offline);
  await harness.greet("b");
  expect(second).toHaveBeenCalledWith("space.key_install", expect.objectContaining({ key: expect.any(String) }));
  const returning = harness.adapters.get("b");
  harness.adapters.delete("b");
  openSpace(saved.id);
  await deleteSpace(saved.id, 1);
  expect(project.space_id).toBe("default");
  expect(readSpaces().openId).toBe("default");
  first.mockClear();
  second.mockClear();
  fetch.mockClear();
  await syncSpaces();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].headers["X-Build-Spaces-Revision"]).toBe("2");
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  expect(offline.space_id).toBe(saved.id);
  harness.adapters.set("b", returning);
  await harness.greet("b");
  expect(second).toHaveBeenCalledWith("project.set_space", { project_id: "proj-2", space_id: "default", if_space_id: saved.id });
});

it("rejects stale dialogs, tampering and rollback without losing the last good cache", async () => {
  bridge("a", project);
  const row = await saveSpace({ name: "One", icon: { kind: "default" } }, 0);
  const old = remote;
  await saveSpace({ ...row, name: "Two" }, 1);
  await expect(deleteSpace(row.id, 1)).rejects.toThrow();
  remote = { ...remote, ciphertext: old.ciphertext };
  await harness.greet("a");
  expect(readSpaces().locked).toBe(true);
  remote = old;
  await syncSpaces();
  expect(readSpaces().spaces[1].name).toBe("Two");
  await expect(deleteSpace("default", 2)).rejects.toThrow();
  expect(remote).toBe(old);
});

it("suppresses legacy wording on cold boot and until every deletion has been reconciled", async () => {
  expect(pushSpaceState().defaultOnly).toBe(false);
  bridge("a", { project_id: "proj-1" });
  await syncSpaces();
  expect(pushSpaceState().defaultOnly).toBe(true);
  const row = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  expect(pushSpaceState().defaultOnly).toBe(false);
  await deleteSpace(row.id, 1);
  expect(pushSpaceState().defaultOnly).toBe(false);
  bridge("b", { project_id: "proj-2", space_id: row.id });
  await harness.greet("b");
  expect(pushSpaceState().defaultOnly).toBe(true);
  harness.feed({ projects: [{ space_id: crypto.randomUUID() }] });
  expect(pushSpaceState().defaultOnly).toBe(false);
});

it("keeps a readable cache offline and refuses a key from another account", async () => {
  bridge("a", project);
  const row = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  harness.adapters.clear();
  await syncSpaces();
  expect(readSpaces()).toMatchObject({ revision: 1, locked: false });
  const foreign = bridge("new", project);
  foreign.mockResolvedValue({ account_id: "someone-else", key: null });
  await expect(saveSpace({ ...row, name: "Edited" }, 1)).rejects.toThrow();
  expect(foreign.mock.calls.every(([m]) => m === "space.key_get")).toBe(true);
  expect(remote.revision).toBe(1);
  expect(readSpaces().spaces[1].name).toBe("Private");
});

it("never stages a key before the server confirms absence and reuses the key after a failed PUT", async () => {
  const call = bridge("a", project);
  const installs = () => call.mock.calls.filter(([method]) => method === "space.key_install");
  const first = () => saveSpace({ name: "First", icon: { kind: "default" } }, 0);
  await syncSpaces();
  const serve = fetch.getMockImplementation();
  fetch.mockRejectedValue(new Error("offline"));
  await expect(first()).rejects.toThrow();
  expect(installs()).toHaveLength(0);
  fetch.mockImplementation((url, options) => {
    if (options.method === "PUT") throw new Error("lost first save");
    return serve(url, options);
  });
  await expect(first()).rejects.toThrow();
  expect(installs()).toHaveLength(1);
  expect(remote.revision).toBe(0);
  fetch.mockImplementation(serve);
  await first();
  expect(installs()).toHaveLength(1);
  expect(remote.revision).toBe(1);
  expect(readSpaces().locked).toBe(false);
});

it.each([true, false])("unlocks from the winning bridge in either order (winner first %s)", async winnerFirst => {
  bridge("a", project);
  await saveSpace({ name: "First", icon: { kind: "default" } }, 0);
  const winner = harness.adapters.get("a");
  harness.adapters.delete("a");
  const losingCall = bridge("b", project);
  losingCall.mockResolvedValue({ key: btoa("0".repeat(32)), account_id: harness.account });
  await harness.greet("b");
  expect(readSpaces().locked).toBe(true);
  const loser = harness.adapters.get("b");
  harness.adapters = new Map(winnerFirst ? [["a", winner], ["b", loser]] : [["b", loser], ["a", winner]]);
  await syncSpaces();
  expect(readSpaces().locked).toBe(false);
  await saveSpace({ ...readSpaces().spaces[1], name: "Second" }, 1);
  expect(readSpaces().spaces[1].name).toBe("Second");
  expect(losingCall.mock.calls.every(([m]) => m === "space.key_get")).toBe(true);
});

it("keeps an authenticated cache trusted while the winning bridge is away", async () => {
  bridge("a", project);
  await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  const existing = localStorage.getItem("build.spaces.v1:" + harness.account);
  harness.adapters.clear();
  bridge("b", project);
  await harness.greet("b");
  await syncSpaces();
  await expect(saveSpace({ name: "No key", icon: { kind: "default" } }, 1)).rejects.toThrow();
  expect(readSpaces().locked).toBe(false);
  expect(pushSpaceState().locked).toBe(false);
  expect(localStorage.getItem("build.spaces.v1:" + harness.account)).toBe(existing);
});

it("a concurrent move on one project does not prevent the remaining cleanup", async () => {
  const call = bridge("a", project);
  const row = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  const previous = call.getMockImplementation();
  call.mockImplementation((method, params) => {
    if (method === "project.list") return { projects: ["moved", "waiting"].map(project_id => ({ project_id, space_id: row.id })) };
    if (method === "project.set_space" && params.project_id === "moved") throw new Error("Changed elsewhere");
    return previous(method, params);
  });
  await deleteSpace(row.id, 1);
  expect(call).toHaveBeenCalledWith("project.set_space", { project_id: "waiting", if_space_id: row.id, space_id: "default" });
});

it("uses one small revision probe and no bridge calls on an idle tick", async () => {
  const call = bridge("a", project);
  await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  call.mockClear();
  fetch.mockClear();
  await syncSpaces();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].headers["X-Build-Spaces-Revision"]).toBe("1");
  expect(call).not.toHaveBeenCalled();
});

it("restores Default wording after deletion with a bridge that predates spaces", async () => {
  const first = bridge("a", project);
  const old = bridge("b", { project_id: "proj-2" });
  harness.adapters.get("b").capabilities.spaces.v1 = false;
  const row = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  await deleteSpace(row.id, 1);
  expect(pushSpaceState().defaultOnly).toBe(true);
  first.mockClear();
  await syncSpaces();
  expect(first).not.toHaveBeenCalled();
  expect(old).not.toHaveBeenCalled();
});

it("retries a failed live repair only while that bridge can answer", async () => {
  const first = bridge("a", project);
  const offline = { project_id: "proj-2" };
  const second = bridge("b", offline);
  const row = await saveSpace({ name: "Private", icon: { kind: "default" } }, 0);
  offline.space_id = row.id;
  const previous = second.getMockImplementation();
  second.mockImplementation((method, params) => {
    if (method === "project.list") throw new Error("busy");
    return previous(method, params);
  });
  await deleteSpace(row.id, 1);
  expect(pushSpaceState().defaultOnly).toBe(false);
  second.mockClear();
  await syncSpaces();
  expect(second).toHaveBeenCalledWith("project.list", {});
  const returning = harness.adapters.get("b");
  harness.adapters.delete("b");
  first.mockClear();
  await syncSpaces();
  expect(first).not.toHaveBeenCalled();
  second.mockImplementation(previous);
  harness.adapters.set("b", returning);
  await harness.greet("b");
  expect(offline.space_id).toBe("default");
  expect(pushSpaceState().defaultOnly).toBe(true);
  second.mockClear();
  await syncSpaces();
  expect(second).not.toHaveBeenCalled();
});
