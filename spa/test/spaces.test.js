import { describe, expect, it, vi } from "vitest";
import { capabilitiesOf } from "../src/core/bridgeApi/v1/index.js";
import { decryptSpaces, encryptSpaces, resolveKey } from "../src/core/spacesCrypto.js";

const account = crypto.randomUUID();
const home = { id: "default", name: "Default", icon: { kind: "default" }, order: 0 };
const doc = { version: 1, spaces: [home], deletedIds: [] };
const key = btoa("1".repeat(32));
const other = btoa("2".repeat(32));

describe("spaces", () => {
  it("only enables assignment with the full method, event and HTTP set", () => {
    const greeting = { api_version: "3.96.0", capabilities: ["spaces.v1", "space.key_get", "space.key_install", "project.set_space"], events: ["project.space_changed"] };
    expect(capabilitiesOf(greeting).spaces.v1).toBe(true);
    expect(capabilitiesOf(greeting, "3.95.0").spaces.v1).toBe(false);
    expect(capabilitiesOf(greeting, undefined, { spaceRoutes: false }).spaces.v1).toBe(false);
    expect(capabilitiesOf({ ...greeting, events: [] }).spaces.v1).toBe(false);
    greeting.capabilities.pop();
    expect(capabilitiesOf(greeting).spaces.v1).toBe(false);
  });

  it("binds ciphertext to account and revision with a new IV for each attempt", async () => {
    const ciphertext = await encryptSpaces(account, 2, key, doc);
    expect(await encryptSpaces(account, 2, key, doc)).not.toBe(ciphertext);
    expect(await decryptSpaces(account, 2, key, ciphertext)).toEqual(doc);
    await expect(decryptSpaces(account, 1, key, ciphertext)).rejects.toThrow();
    await expect(decryptSpaces("other", 2, key, ciphertext)).rejects.toThrow();
    await expect(decryptSpaces(account, 2, other, ciphertext)).rejects.toThrow();
  });

  it("propagates only the authenticated winner, never overwrites divergent keys", async () => {
    const record = { revision: 1, ciphertext: await encryptSpaces(account, 1, key, doc) };
    const install = vi.fn(async proposed => proposed);
    const wrong = { key: other, install: vi.fn() };
    const empty = { key: null, install };
    await expect(resolveKey(account, record, [wrong, empty])).rejects.toThrow();
    expect(install).not.toHaveBeenCalled();
    const result = await resolveKey(account, record, [wrong, empty, { key }]);
    expect(result.doc).toEqual(doc);
    expect(result.key).toBe(key);
    expect(install).toHaveBeenCalledWith(key);
    expect(wrong.install).not.toHaveBeenCalled();
  });

  it("accepts the bridge winner of simultaneous initialization", async () => {
    const bridge = { key: null, install: async () => key };
    const result = await resolveKey(account, { revision: 0, ciphertext: null }, [bridge]);
    expect(result.key).toBe(key);
  });
});

it("paints the warmed account in the window's own space and never folds an unknown id into Default", async () => {
  const id = crypto.randomUUID();
  const memory = () => {
    const data = new Map();
    return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  };
  vi.stubGlobal("localStorage", memory());
  vi.stubGlobal("sessionStorage", memory());
  vi.stubGlobal("document", { querySelector: () => ({ content: account }) });
  try {
    localStorage.setItem("build.spaces.v1:" + account, JSON.stringify({ ...doc, revision: 2 }));
    sessionStorage.setItem("build.spaces.open:" + account, id);
    const spaces = await import("../src/core/spaces.js");
    expect(spaces.readSpaces()).toMatchObject({ revision: 2, openId: id });
    expect(spaces.projectSpaceId({ space_id: id })).toBe(id);
    expect(spaces.projectSpaceId({})).toBe("default");
    spaces.openSpace("default");
    localStorage.setItem("build.spaces.open:" + account, id);
    expect(spaces.readSpaces().openId).toBe("default");
    expect(sessionStorage.getItem("build.spaces.open:" + account)).toBe("default");
  } finally { vi.unstubAllGlobals(); }
});
