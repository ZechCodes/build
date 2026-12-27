import { beforeEach, expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { cachedFeedView } from "../src/core/cachedRows.js";
import { cacheCreatedProjectConversation, createdProjectRoute } from "../src/core/createdProjectConversation.js";
import { inboxConversations } from "../src/core/inboxConversations.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { rememberProjectAgentsSupport } from "../src/core/projectAgentsCache.js";

const deviceId = "laptop";
const project = { project_id: "spring", name: "Spring release" };
const agent = { id: "coordinator", project_role: "coordinator", conversation_id: "chat", provider: "codex_app_server",
  watched: true, level: "messages", state: "live", unread_count: 0 };
const conversation = { project_id: "spring", entity_id: "owner", run_id: "owner", pinned_agent_id: agent.id, agents: [agent] };
const address = (kind, entityId = "") => ({ deviceId, entityId, kind });

beforeEach(async () => {
  globalThis.indexedDB ||= new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  await wipeCache();
});

it("hydrates the silent coordinator into the Inbox on a fresh cache read without a workspace", async () => {
  await rememberProjectAgentsSupport(deviceId, { agents: { projectWorkers: true } });
  await cacheCreatedProjectConversation(deviceId, project, conversation);

  const feed = await cachedFeedView(deviceId);
  expect(feed.projects).toEqual([expect.objectContaining({ id: "spring", entity_id: "owner", name: "Spring release" })]);
  expect(feed.workspaces).toEqual([]);
  const route = { name: "project", projectId: "spring", deviceId, agent: agent.id };
  expect(createdProjectRoute(deviceId, project, conversation)).toEqual(route);
  expect(inboxConversations(feed)).toEqual([expect.objectContaining({
    agentId: agent.id, entityId: "owner", route, projectAgent: true, watched: true, unreadCount: 0, lastMessageMs: null,
  })]);
  expect(await readCached({ ...address("thread", "owner"), sub: "chat" })).toBeUndefined();
});

it("keeps newer roster and project state when the creation result is opened again", async () => {
  await rememberProjectAgentsSupport(deviceId, { agents: { projectWorkers: true } });
  await cacheCreatedProjectConversation(deviceId, project, conversation);
  const renamed = { ...agent, name: "Release coordinator", level: "muted" };
  const current = { ...conversation, agents: [renamed] };
  await writeCached(address("project-agents", "owner"), current);
  await writeCached(address("row", "owner"), { ...current, kind: "project", deviceId, projectKey: "laptop/spring" });
  const listed = (await readCached(address("projects"))).value;
  await writeCached(address("projects"), [{ ...listed[0], name: "Renamed project" }]);

  await cacheCreatedProjectConversation(deviceId, project, conversation);
  expect((await readCached(address("projects"))).value[0].name).toBe("Renamed project");
  expect((await readCached(address("project-agents", "owner"))).value).toEqual(current);
  expect((await readCached(address("row", "owner"))).value.agents).toEqual([renamed]);
});

it("ignores a conversation from a different project and leaves the ordinary project route for legacy replies", async () => {
  const other = { ...conversation, project_id: "winter" };
  await cacheCreatedProjectConversation(deviceId, project, other);
  expect((await readCached(address("projects"))).value).toEqual([expect.objectContaining(project)]);
  expect(await readCached(address("row", "owner"))).toBeUndefined();
  expect(createdProjectRoute(deviceId, project, other)).toEqual({ name: "project", projectId: "spring", deviceId });
  expect(createdProjectRoute(deviceId, project)).toEqual({ name: "project", projectId: "spring", deviceId });
});
