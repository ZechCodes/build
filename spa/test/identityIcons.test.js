/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
let serial = 0;
const url = vi.fn(() => "blob:test-" + ++serial);
URL.createObjectURL = url;
URL.revokeObjectURL = vi.fn();

const { iconChoice, iconImageUrl, loadIcons, refreshIcons, iconsSupported, saveIcon, watchIcons } =
  await import("../src/core/identityIcons.js");
const { readCached, writeCached } = await import("../src/core/localCache.js");
const { identityBadgeHtml, projectBadgeIdentity } = await import("../src/core/environmentIdentity.js");
const { agentIconHtml } = await import("../src/core/harnessIcon.js");
const { startIconSync } = await import("../src/core/iconSync.js");
const { dispatchChangeEvent, greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
const { alertsGreeting, bridgeAnswering, deferred } = await import("./alertsFixture.js");
let deviceId, address, stop;
const emoji = { project_id: "p", kind: "emoji", emoji: "👩🏾‍💻", revision: "a" };
const image = { project_id: "p", kind: "image", revision: "b" };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/69e+RQAAAABJRU5ErkJggg==";
const badge = (id = "p") => projectBadgeIdentity({ deviceId, id, name: "Build", environment_id: "shared" });
const project = (id) => identityBadgeHtml(badge(id));
const agent = (agentId, isProjectAgent = false) => agentIconHtml({ agentId, provider: "claude", projectBadge: badge(), isProjectAgent });
const record = async () => (await readCached(address))?.value;
const refresh = (icons, read = () => ({ png_base64: png })) =>
  refreshIcons(deviceId, async (method, params) => method === "icon.list" ? { icons } : read(params));
beforeEach(() => {
  deviceId = "dev-icon-" + ++serial;
  address = { deviceId, entityId: "", kind: "identity-icons" };
  stop = startIconSync();
});
afterEach(() => { stop(); resetChangeEvents(); document.body.replaceChildren(); });

it("reads the offline copy before paint and scopes it to a project, even with a shared environment", async () => {
  await writeCached(address, { supported: true, icons: [emoji] });
  await loadIcons([deviceId]);
  expect(project()).toContain(emoji.emoji);
  expect(project("q")).not.toContain(emoji.emoji);
  expect(iconChoice("other", "p").kind).toBe("default");
  expect(agent("bot", true)).toContain(emoji.emoji);
  expect(agent("helper")).toContain('data-harness-icon="claude"');
  document.body.innerHTML = project() + "Build";
  expect(document.body.textContent).toBe("Build");
  expect(document.body.firstChild.getAttribute("aria-hidden")).toBe("true");
});

it("renders live choices and refreshes already mounted faces without touching the surrounding content", async () => {
  await loadIcons([deviceId]);
  document.body.innerHTML = project() + agent("helper") + agent("bot", true);
  const rows = [
    { project_id: "p", agent_id: "helper", kind: "project", revision: "c" },
    { project_id: "p", agent_id: "bot", kind: "harness", revision: "d" },
  ];
  await refresh([...rows, emoji]);
  await vi.waitFor(() => expect(document.body.innerHTML.split(emoji.emoji)).toHaveLength(3));
  expect(agent("bot", true)).toContain('data-harness-icon="claude"');
  expect(agentIconHtml({ agentId: "bot", isProjectAgent: true, projectBadge: badge(), provider: "pi" }))
    .toContain('data-harness-icon="pi"');
  await refresh([...rows, { ...emoji, emoji: "🦊", revision: "next" }]);
  await vi.waitFor(() => expect(document.body.innerHTML.split("🦊")).toHaveLength(3));
  expect(document.body.innerHTML).not.toContain(emoji.emoji);
});

it("reuses revisioned images, drops replaced bytes and rejects stale image results", async () => {
  const read = vi.fn(() => ({ png_base64: png }));
  await refresh([image], read);
  await vi.waitFor(() => expect(iconImageUrl(deviceId, "p")).toMatch(/^blob:/));
  const first = iconImageUrl(deviceId, "p");
  expect(project()).toContain(first);
  expect(read).toHaveBeenCalledWith({ project_id: "p", revision: "b" });
  await refresh([image], read);
  expect(read).toHaveBeenCalledTimes(1);
  const late = deferred();
  const asked = vi.fn(() => late.promise);
  const pending = refresh([{ ...image, revision: "later" }], asked);
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  await refresh([emoji]);
  late.resolve({ png_base64: png });
  await pending;
  await vi.waitFor(() => expect(project()).toContain(emoji.emoji));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(first);
  expect((await record()).icons).toEqual([emoji]);
});

it("falls back to the owner's own default on an unavailable or corrupt image", async () => {
  await refresh([emoji, { ...image, agent_id: "helper" }, { ...image, agent_id: "bot" }],
    () => ({ png_base64: "invalid" }));
  await vi.waitFor(() => expect(agent("bot", true)).toContain(emoji.emoji));
  expect(agent("helper")).toContain('data-harness-icon="claude"');
  await refresh([image], () => { throw new Error("not available"); });
  await vi.waitFor(() => expect(project()).toContain('data-glyph="BU"'));
});

it("syncs on greeting, save, external change and downgrade", async () => {
  let icons = [];
  const hello = alertsGreeting({ events: ["icons.changed"] });
  hello.api_version = "3.95.0";
  hello.capabilities = [...hello.capabilities, "icons.v1", "icon.set", "icon.read", "icon.list"];
  const call = bridgeAnswering({
    "session.hello": () => hello, "icon.list": () => ({ icons }),
    "icon.set": () => { icons = [emoji]; return { icon: emoji }; },
  });
  const changed = vi.fn();
  const unwatch = watchIcons(deviceId, changed);
  await greetBridge(call, { deviceId });
  await vi.waitFor(() => expect(iconsSupported(deviceId)).toBe(true));
  await saveIcon(deviceId, "p", "", { kind: "emoji", emoji: emoji.emoji });
  expect(call).toHaveBeenCalledWith("icon.set", { project_id: "p", kind: "emoji", emoji: emoji.emoji });
  await vi.waitFor(() => expect(project()).toContain(emoji.emoji));
  expect(changed).toHaveBeenCalled();
  unwatch();
  icons = [];
  dispatchChangeEvent({ type: "icons.changed" }, deviceId);
  await vi.waitFor(() => expect(project()).not.toContain(emoji.emoji));
  await greetBridge(bridgeAnswering({ "session.hello": () => alertsGreeting({ capabilities: [] }) }), { deviceId });
  await vi.waitFor(() => expect(iconsSupported(deviceId)).toBe(false));
  await expect(saveIcon(deviceId, "p", "", { kind: "default" })).rejects.toThrow();
});

it("treats labels as text and never accepts an external image URL", async () => {
  await loadIcons([deviceId]);
  await refresh([{ ...emoji, emoji: '"><img src="https://example.invalid">' }]);
  await vi.waitFor(() => expect(iconsSupported(deviceId)).toBe(true));
  document.body.innerHTML = project();
  expect(document.querySelector("img, script")).toBeNull();
  await refresh([{ ...image, src: "https://example.invalid" }], () => ({ png_base64: "" }));
  expect(iconImageUrl(deviceId, "p")).toBe("");
});

it("keeps a later save when an older list finishes last", async () => {
  const late = deferred();
  const fetch = vi.fn(() => late.promise);
  const pending = refreshIcons(deviceId, fetch);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await refresh([emoji]);
  late.resolve({ icons: [] });
  await pending;
  await vi.waitFor(() => expect(project()).toContain(emoji.emoji));
});

it("uses the same agent override on the strip, search, menu, chat senders and task authors", async () => {
  const { inboxRowHtml, inboxRowPresentation } = await import("../src/core/inboxRowView.js");
  const { bubbleHtml } = await import("../src/core/agentRail.js");
  const { agentMenuEntries } = await import("../src/core/agentMenuView.js");
  const { entryHtml } = await import("../src/core/globalSearchRows.js");
  const { taskAvatarHtml } = await import("../src/core/taskAvatar.js");
  const { threadHtml } = await import("../src/core/thread.js");
  const row = { ...emoji, agent_id: "helper" };
  await refresh([row]);
  await vi.waitFor(() => expect(agent("helper")).toContain(emoji.emoji));
  const place = { projectBadge: badge(), projectId: "p", deviceId };
  const target = { ...place, provider: "pi", agentId: "helper", name: "Reviewer", key: "helper",
    standing: { state: "idle" }, route: { name: "inbox" } };
  const renders = [
    inboxRowHtml(inboxRowPresentation({ ...target, kind: "chat" }, { group: "idle" })),
    bubbleHtml({ type: "agent", id: "helper", pattern: 1, icon: target }),
    entryHtml({ type: "row", row: { kind: "agent", target, name: target.name } }),
    agentMenuEntries({ projectAgents: [target], active: [], finished: [], hiddenMatches: 0 },
      { project: { name: "Build" }, listed: true })[0].html,
    taskAvatarHtml({ kind: "agent", agent_id: "helper" }, { ...place, agentProviders: { helper: "pi" } }),
    threadHtml({ id: "c", items: [{ type: "message", data: { sequence: 1, id: "m", body: "Review", role: "user",
      from_agent: { id: "helper", name: "Reviewer", owner: { kind: "project", id: "p", name: "Build" } } } }] },
    { place, agentModels: { helper: { provider: "pi" } } }),
  ];
  for (const html of renders) expect(html).toContain(emoji.emoji);
});

it("does not rewrite an unchanged directory or accept image bytes from a list", async () => {
  const read = vi.fn(() => ({ png_base64: png }));
  await refresh([{ ...image, bytes: [42] }], read);
  expect(read).toHaveBeenCalledOnce();
  const before = await readCached(address);
  await refresh([image], read);
  expect((await readCached(address)).write).toBe(before.write);
  expect(read).toHaveBeenCalledOnce();
});

it("does not apply a delayed save over a newer icon even if the next list fails", async () => {
  const late = deferred();
  const set = vi.fn(() => late.promise);
  let online = true;
  const hello = alertsGreeting({ events: ["icons.changed"] });
  hello.api_version = "3.95.0";
  hello.capabilities = [...hello.capabilities, "icons.v1", "icon.set", "icon.read", "icon.list"];
  const call = bridgeAnswering({
    "session.hello": () => hello, "icon.set": set,
    "icon.list": () => { if (!online) throw new Error("offline"); return { icons: [] }; },
  });
  await greetBridge(call, { deviceId });
  await vi.waitFor(() => expect(iconsSupported(deviceId)).toBe(true));
  const pending = saveIcon(deviceId, "p", "", { kind: "image", png_base64: png });
  await vi.waitFor(() => expect(set).toHaveBeenCalled());
  await refresh([emoji]);
  online = false;
  late.resolve({ icon: image });
  await pending;
  expect((await record()).icons).toEqual([emoji]);
});

it("reverts to the owner default when a cached image fails to decode", async () => {
  await refresh([image]);
  await vi.waitFor(() => expect(iconImageUrl(deviceId, "p")).toMatch(/^blob:/));
  document.body.innerHTML = project() + agent("bot", true);
  const img = document.body.querySelector("img");
  img.dispatchEvent(new Event("error"));
  expect(document.querySelectorAll(".identity-badge")).toHaveLength(2);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(img.src);
});

it("inherits an icon with an owner id even before the project name arrives", async () => {
  await refresh([emoji]);
  await vi.waitFor(() => expect(project()).toContain(emoji.emoji));
  expect(agentIconHtml({ agentId: "bot", isProjectAgent: true, deviceId, projectId: "p" })).toContain(emoji.emoji);
});

it("uses the project choice under the title on a page's own conversation rail", async () => {
  const { chatHeaderHtml } = await import("../src/core/chatHeader.js");
  await refresh([emoji]);
  await vi.waitFor(() => expect(project()).toContain(emoji.emoji));
  document.body.innerHTML = chatHeaderHtml({ name: "Worker", provider: "pi",
    scope: { kind: "project", label: "Build", href: "#/project/p" }, project: badge() });
  expect(document.querySelector(".chat-head-scope .identity-emoji")?.dataset.glyph).toBe(emoji.emoji);
});

it("resolves a project author through the live roster when the harness has changed", async () => {
  const { taskAvatarHtml } = await import("../src/core/taskAvatar.js");
  const agentId = "project-bot";
  await refresh([{ project_id: "p", agent_id: agentId, revision: "r", kind: "harness" }]);
  await vi.waitFor(() => expect(iconChoice(deviceId, "p", agentId).kind).toBe("harness"));
  const context = { projectBadge: badge(), agentGroups: [{ kind: "project", pinnedAgentId: agentId }],
    agentModels: { [agentId]: { provider: "pi" } }, identities: { [agentId]: { provider: "codex" } } };
  for (const actor of [{ kind: "project_agent" }, { kind: "project_agent", agent_id: agentId, identity: { provider: "codex" } }]) {
    expect(taskAvatarHtml(actor, context)).toContain('data-harness-icon="pi"');
  }
});

it("keeps the same icon on prior messages in both directions after renaming or clearing", async () => {
  const { threadHtml } = await import("../src/core/thread.js");
  const other = { id: "agent-9", name: "Old", topic: "Retry path", owner: { kind: "workspace", id: "ws", name: "Wire" } };
  const place = { deviceId, projectId: "p", projectBadge: badge() };
  await refresh([{ ...emoji, agent_id: other.id }]);
  await vi.waitFor(() => expect(agent(other.id)).toContain(emoji.emoji));
  for (const name of ["Scout", undefined]) {
    const agentModels = { [other.id]: { id: other.id, name } };
    const messages = [{ role: "user", from_agent: other }, { role: "agent", sent_to: other }];
    const items = messages.map((data, i) => ({ type: "message", data: { id: "m" + i, sequence: i + 1, body: "Hi", ...data } }));
    document.body.innerHTML = threadHtml({ id: "thread", items }, { place, agentModels });
    for (const selector of [".from-agent", ".thread-sent"]) {
      const row = document.querySelector(selector);
      expect(row.textContent).toContain(name || other.topic);
      expect(row.querySelector(".identity-emoji")?.dataset.glyph).toBe(emoji.emoji);
    }
  }
});
