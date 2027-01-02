// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { writeCached } from "../src/core/localCache.js";
import { watchSecretEditAudiences } from "../src/core/secretEditAudiences.js";

it("names the project agent in the audience picker without changing the recipient", async () => {
  const deviceId = "audience";
  const agent = { id: "project-pin", thread_id: "first", project_role: "coordinator" };
  const project = { project_id: "p", entity_id: "owner", name: "Build", agents: [agent] };
  await writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
  const row = { source: { kind: "project", project_id: "p" } };
  const choices = await new Promise(resolve => {
    const stop = watchSecretEditAudiences(deviceId, row, {}, rows => { stop(); resolve(rows); });
  });
  expect(choices.find(item => item.grant.scope === "agent")).toMatchObject({
    label: "Agent · Build Builder (Build)", grant: { agent_id: agent.id, owner_id: "owner" },
  });
});

it("omits agents and projects from other spaces in a shared environment", async () => {
  const deviceId = "shared";
  const project = { project_id: "p", entity_id: "owner", name: "Build", environment_id: "shared" };
  const hidden = { ...project, project_id: "p2", entity_id: "owner2", name: "Falcon", space_id: "private",
    agents: [{ id: "pilot", thread_id: "thread", name: "Falcon pilot" }] };
  await writeCached({ deviceId, entityId: "", kind: "projects" }, [project, hidden]);
  const row = { source: { kind: "environment", environment_id: "shared" } };
  const choices = await new Promise(resolve => {
    const stop = watchSecretEditAudiences(deviceId, row, {}, rows => { stop(); resolve(rows); });
  });
  expect(choices.map(item => item.label)).toContain("Project · Build");
  expect(JSON.stringify(choices)).not.toContain("Falcon");
});
