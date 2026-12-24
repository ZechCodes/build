// The contract's alerts, and one device whose bridge answers with them.
import { vi } from "vitest";
import list from "../../fixtures/api/v1/alerts.list.json";
import { rememberAlertSupport } from "../src/core/alertCache.js";
import { keepsAlerts, loadAlerts } from "../src/core/alertStore.js";
import greetingFixture from "../../fixtures/api/v1/session.hello.json";

export const listed = (id) => structuredClone(list.result.alerts.concat((list.examples || []).flatMap(({ result }) => result?.alerts || []))
  .find((alert) => alert.id === id));

let revision = 1000;
export const alertOf = (fields = {}) => ({
  id: `al-${++revision}`, revision, kind: "ask", state: "open",
  source: { kind: "agent", entity_id: "run-1", agent_id: "agent-1", message_id: "message-1" },
  place: { project_id: "proj-1", workspace_id: "ws-1", agent_id: "agent-1" },
  title: "Agent one", raised_by: { kind: "agent", agent_id: "agent-1" }, text: "Which one?",
  holder: { kind: "user" }, created_at: "2026-12-23T09:00:00Z", ...fields,
});

export const alertsGreeting = (extra = {}) => ({
  ...greetingFixture.result, api_version: "3.64.0",
  capabilities: [...(greetingFixture.result.capabilities || []), "alerts.v1"],
  events: [...(greetingFixture.result.events || []), "alerts.changed"], ...extra,
});

export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

/** A bridge call that answers `answers[method](params)`. */
export const bridgeAnswering = (answers) => vi.fn(async (method, params) => {
  if (!answers[method]) return {};
  return answers[method](params);
});

/** Cache whether `deviceId` keeps alerts and levels, as its greeting would. */
export async function cacheAlertSupport(deviceId, supported = true) {
  await rememberAlertSupport(deviceId, { alerts: { v1: supported } });
  await loadAlerts([deviceId]);
  await vi.waitFor(() => { if (keepsAlerts(deviceId) !== supported) throw new Error("not read back yet"); });
}
